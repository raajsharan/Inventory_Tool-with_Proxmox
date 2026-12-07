const fs          = require('fs');
const path        = require('path');
const db          = require('../config/db');
const { encrypt, decrypt, decryptSafe } = require('../utils/crypto');
const {
  sshVerify, sshRunCommand, sshUploadAndRun, winrmVerify, isWindows,
  NESSUS_LINUX_CONFIG, NESSUS_WINDOWS_CONFIG,
  buildLinuxCmdFor, parseLinuxService,
  parseWindowsService, SEP,
} = require('../utils/sshVerify');
const { winrmServiceAction } = require('../utils/winInstall');
const { installWindowsWithFallback } = require('../utils/windowsInstallFallback');
const ansible = require('../utils/ansibleRunner');
const { installWindowsViaAnsible } = require('../utils/ansibleWindowsInstall');
const { verifyWindowsAgentViaAnsible } = require('../utils/ansibleWindowsVerify');
const { ping } = require('../utils/ping');
const ApiError = require('../utils/ApiError');
const audit = require('../services/auditService');
const installerStore = require('../services/installerStoreService');

const NESSUS_CFG_OVERRIDE = {
  linuxConfig:   NESSUS_LINUX_CONFIG,
  windowsConfig: NESSUS_WINDOWS_CONFIG,
};

const SOURCE_TABLE = {
  'MSL Assets':       'assets',
  'Beijing Assets':   'beijing_assets',
  'Ext. Assets':      'ext_assets',
  'Physical Servers': 'physical_esxi_servers',
};

// physical_esxi_servers has no tenable_installed column at all (dropped in
// schema.sql — bare-metal/ESXi rows from that table are hardcoded to "not
// installed" in get() below), so it's excluded here.
const TENABLE_COLUMN_TABLES = new Set(['assets', 'beijing_assets', 'ext_assets']);

// Same Windows/Linux-minus-overrides classification get()'s SQL builds
// inline below — pulled out as one string so cleanupNonApplicable()'s plain
// UPDATEs (not wrapped in that query) can't drift out of sync with it.
const NOT_APPLICABLE_SQL = `(
  os_type ILIKE '%centos%'
  OR os_type ILIKE '%proxmox%'
  OR os_type ILIKE '%vcenter%'  OR os_type ILIKE '%vmware%' OR os_type ILIKE '%esxi%'
  OR os_type ILIKE '%appliance%'
  OR os_type ILIKE '%cisco%'
  OR os_type ILIKE '%mac%'
  OR REPLACE(REPLACE(os_type, '-', ''), ' ', '') ILIKE '%eveng%'
  OR NOT (
    os_type ILIKE '%windows%'
    OR os_type ILIKE '%linux%'        OR os_type ILIKE '%ubuntu%'
    OR os_type ILIKE '%centos%'       OR os_type ILIKE '%rhel%'
    OR os_type ILIKE '%red hat%'      OR os_type ILIKE '%redhat%'
    OR os_type ILIKE '%debian%'       OR os_type ILIKE '%suse%'
    OR os_type ILIKE '%fedora%'       OR os_type ILIKE '%rocky%'
    OR os_type ILIKE '%alma%'         OR os_type ILIKE '%oracle linux%'
    OR os_type ILIKE '%amazon linux%'
  )
)`;

function appendLog(logFilePath, ip, level, message) {
  if (!logFilePath) return;
  try {
    const tag  = level === 'SUCCESS' ? '[SUCCESS]' : `[${level || 'INFO'}]`;
    fs.appendFileSync(logFilePath, `${tag} ${ip}: ${message}\n`, 'utf8');
  } catch {}
}

// ── shared: resolve credentials ───────────────────────────────────────────────
// Also surfaces id/table/current tenable_installed so verify() below can
// self-heal that field against a live check without a second round-trip.
async function resolveVm(ip_address, source, override_username, override_password) {
  const table = SOURCE_TABLE[source];
  if (!table) throw new ApiError(400, 'Unknown source: ' + source);
  const hasTenableCol = TENABLE_COLUMN_TABLES.has(table);

  const { rows } = await db.query(
    `SELECT id, asset_username, asset_password_encrypted, os_type${hasTenableCol ? ', tenable_installed' : ''}
       FROM ${table}
      WHERE ip_address::text = $1 AND deleted_at IS NULL
      LIMIT 1`,
    [ip_address],
  );
  if (!rows.length) throw new ApiError(404, 'VM not found in ' + source);

  const row    = rows[0];
  const osType = row.os_type || '';
  let username = override_username || row.asset_username || null;
  let password = override_password || null;
  if (!password && row.asset_password_encrypted) {
    try { password = decrypt(row.asset_password_encrypted); } catch {}
  }
  return {
    id: row.id, table, hasTenableCol,
    tenableInstalled: hasTenableCol ? !!row.tenable_installed : null,
    username, password, osType,
  };
}

const fileCheck = (p) => { if (!p) return null; try { return fs.existsSync(p); } catch { return false; } };

// ── shared: is the Nessus Agent present on this host? ─────────────────────────
// Windows goes over WinRM, the same transport the install uses. Most Windows
// hosts don't run an SSH server, so the previous SSH-only check reported
// "Unreachable" for perfectly healthy, pingable machines — and silently
// defeated skip_if_installed, which can only skip a host it can confirm.
// Software Status and Test Deploy already verify this way; Nessus was the one
// left behind.
async function nessusAgentCheck({ ip_address, port = 22, winrm_port, username, password, osType }) {
  const overSsh = () => sshVerify({
    host: ip_address, port, username, password, osType, cfgOverride: NESSUS_CFG_OVERRIDE,
  });
  if (!isWindows(osType)) return overSsh();

  // Ansible first: pwsh's WSMan client can't speak NTLM to a host
  // authenticated with a local admin account (MI_RESULT_FAILED, even with
  // PSWSMan and gss-ntlmssp installed), while pywinrm does its own NTLM and
  // reaches the same hosts fine. winrmVerify stays as a fallback for
  // deployments where the pwsh path does work.
  const viaAnsible = await verifyWindowsAgentViaAnsible({
    ip_address, username, password,
    serviceName: NESSUS_WINDOWS_CONFIG.serviceName,
    binaryPath: NESSUS_WINDOWS_CONFIG.binaryPath,
  });
  if (viaAnsible.connected) return viaAnsible;

  let winrmPort = winrm_port;
  if (!winrmPort) {
    const { rows } = await db.query(`SELECT windows_winrm_port FROM nessus_install_config WHERE id = 1`);
    winrmPort = rows[0]?.windows_winrm_port || 5985;
  }
  const result = await winrmVerify({
    host: ip_address, username, password, port: winrmPort, cfg: NESSUS_WINDOWS_CONFIG,
  });
  // A handful of Windows hosts run OpenSSH instead of WinRM — only fall back
  // to SSH if WinRM specifically failed to connect, not if it connected and
  // just found the service/binary missing. If SSH can't connect either, the
  // WinRM error is the more useful one to report.
  if (result.connected) return result;
  const sshResult = await overSsh();
  return sshResult.connected ? sshResult : result;
}

// ── GET /nessus-status ────────────────────────────────────────────────────────
async function get(req, res, next) {
  try {
    // Population and applicability must mirror weeklyNessusApplicabilityQ in
    // dashboardController.js exactly (same scope filters per source, same
    // Windows/Linux-minus-overrides classification) — otherwise this page's
    // Total/Installed/Compliance disagree with the Weekly Report's "Nessus
    // Applicable" figures for what's supposed to be the same population.
    // Previously this only excluded ESXi/VMware/Appliance/Proxmox/EVE-NG and
    // skipped the Decom%/ext-scope/Beijing-VM-only filters entirely, so it
    // counted CentOS/Cisco/Mac boxes (which can never get an agent) as
    // "Not Installed" and dragged compliance down relative to the Weekly
    // Report, which buckets those as Not Applicable and excludes them from
    // the denominator.
    const sql = `
      WITH all_vms AS (
        SELECT COALESCE(NULLIF(TRIM(location), ''), 'Unknown') AS location,
               vm_name, os_hostname, ip_address::text AS ip_address,
               server_status,
               COALESCE(tenable_installed, false) AS nessus_installed,
               COALESCE(os_type, '') AS os_type,
               'MSL Assets' AS source,
               asset_username
          FROM assets
         WHERE deleted_at IS NULL AND decommissioned_at IS NULL
           AND COALESCE(server_status,'') NOT ILIKE 'Decom%'
        UNION ALL
        SELECT COALESCE(NULLIF(TRIM(location), ''), 'Unknown'),
               vm_name, os_hostname, ip_address::text, server_status,
               COALESCE(tenable_installed, false), COALESCE(os_type, ''), 'Beijing Assets',
               asset_username
          FROM beijing_assets
         WHERE deleted_at IS NULL AND decommissioned_at IS NULL
           AND COALESCE(server_status,'') NOT ILIKE 'Decom%'
           AND LOWER(TRIM(COALESCE(asset_type, ''))) = 'vm'
        UNION ALL
        SELECT COALESCE(NULLIF(TRIM(location), ''), 'Unknown'),
               vm_name, os_hostname, ip_address::text, server_status,
               COALESCE(tenable_installed, false), COALESCE(os_type, ''), 'Ext. Assets',
               asset_username
          FROM ext_assets
         WHERE deleted_at IS NULL AND decommissioned_at IS NULL
           AND (server_status IS NULL OR (
                 server_status NOT ILIKE 'Decom%'
             AND server_status NOT ILIKE 'Not Applic%'
             AND REPLACE(REPLACE(server_status, '-', ' '), '_', ' ') NOT ILIKE 'Not in Scope%'
             AND REPLACE(REPLACE(server_status, '-', ' '), '_', ' ') NOT ILIKE 'Out of Scope%'
           ))
        UNION ALL
        SELECT COALESCE(NULLIF(TRIM(location), ''), 'Unknown'),
               vm_name, os_hostname, ip_address::text, server_status,
               false, COALESCE(os_type, ''), 'Physical Servers',
               asset_username
          FROM physical_esxi_servers
         WHERE deleted_at IS NULL AND decommissioned_at IS NULL
           AND COALESCE(server_status,'') NOT ILIKE 'Decom%'
      ),
      classified AS (
        SELECT *,
          (os_type ILIKE '%windows%') AS is_windows,
          (
            os_type ILIKE '%linux%'        OR os_type ILIKE '%ubuntu%'
            OR os_type ILIKE '%centos%'    OR os_type ILIKE '%rhel%'
            OR os_type ILIKE '%red hat%'   OR os_type ILIKE '%redhat%'
            OR os_type ILIKE '%debian%'    OR os_type ILIKE '%suse%'
            OR os_type ILIKE '%fedora%'    OR os_type ILIKE '%rocky%'
            OR os_type ILIKE '%alma%'      OR os_type ILIKE '%oracle linux%'
            OR os_type ILIKE '%amazon linux%'
          ) AS is_linux,
          -- Hypervisors / appliances / CentOS / Cisco / Mac cannot take an
          -- agent install — not eligible, even when os_type also happens to
          -- contain a Linux-sounding substring (e.g. a VCSA appliance).
          (
            os_type ILIKE '%centos%'
            OR os_type ILIKE '%proxmox%'
            OR os_type ILIKE '%vcenter%'  OR os_type ILIKE '%vmware%' OR os_type ILIKE '%esxi%'
            OR os_type ILIKE '%appliance%'
            OR os_type ILIKE '%cisco%'
            OR os_type ILIKE '%mac%'
            OR REPLACE(REPLACE(os_type, '-', ''), ' ', '') ILIKE '%eveng%'
          ) AS is_not_applicable_override
        FROM all_vms
      )
      SELECT location,
        COUNT(*)::int                                                              AS total,
        SUM(CASE WHEN nessus_installed     THEN 1 ELSE 0 END)::int               AS installed,
        SUM(CASE WHEN NOT nessus_installed THEN 1 ELSE 0 END)::int               AS not_installed,
        ROUND(SUM(CASE WHEN nessus_installed THEN 1 ELSE 0 END)*100.0/NULLIF(COUNT(*),0),1) AS compliance_pct,
        JSON_AGG(JSON_BUILD_OBJECT(
          'vm_name',vm_name,'os_hostname',os_hostname,'ip_address',ip_address,
          'server_status',server_status,'nessus_installed',nessus_installed,
          'os_type',os_type,'source',source,'asset_username',asset_username
        ) ORDER BY nessus_installed, vm_name) AS vms
      FROM classified
      WHERE (is_windows OR is_linux) AND NOT is_not_applicable_override
      GROUP BY location ORDER BY location
    `;
    const { rows } = await db.query(sql);
    const overall  = rows.reduce(
      (a, r) => { a.total += r.total; a.installed += r.installed; a.not_installed += r.not_installed; return a; },
      { total: 0, installed: 0, not_installed: 0 },
    );
    overall.compliance_pct = overall.total
      ? Math.round((overall.installed / overall.total) * 1000) / 10 : 0;
    res.json({ locations: rows, overall });
  } catch (e) { next(e); }
}

// ── POST /nessus-status/verify ────────────────────────────────────────────────
async function verify(req, res, next) {
  try {
    const { ip_address, source, port = 22, winrm_port } = req.body;
    if (!ip_address || !source) throw new ApiError(400, 'ip_address and source are required');

    // Credentials always come from the asset record — no manual overrides.
    const [vm, pingResult] = await Promise.all([
      resolveVm(ip_address, source),
      ping(ip_address),
    ]);
    const { username, password, osType } = vm;

    if (!username) return res.json({ needs_credentials: true, has_username: false, has_password: false, os_type: osType, ping: pingResult });
    if (!password) return res.json({ needs_credentials: true, has_username: true, prefill_username: username, has_password: false, os_type: osType, ping: pingResult });

    const result = await nessusAgentCheck({ ip_address, port, winrm_port, username, password, osType });
    result.ping  = pingResult;
    result.meta  = { credentials_source: 'stored', os_type: osType };

    // Self-heal: a live check that actually reached the host and read its
    // service status is strictly more trustworthy than whatever's stored,
    // so sync tenable_installed to match — running -> Yes, anything else
    // (stopped/inactive/exited/failed/paused/not_found/unknown) -> No. This
    // is deliberately stricter than result.installed above (which also
    // counts "service stopped but binary file still present" as
    // installed) — a stopped agent isn't actually protecting the host or
    // reporting to Tenable, so for the stored compliance flag, only
    // "running" counts. An unreachable host, or one where the diagnostic
    // command couldn't run at all (restricted_shell: service is null),
    // gives no usable evidence either way, so the stored value is left
    // alone in both cases.
    if (vm.hasTenableCol && result.connected && result.service
        && typeof result.service.status === 'string') {
      const isRunning = result.service.status === 'running';
      if (isRunning !== vm.tenableInstalled) {
        await db.query(
          `UPDATE ${vm.table} SET tenable_installed = $1, updated_at = NOW() WHERE id = $2`,
          [isRunning, vm.id],
        );
        await audit.log({
          user: req.user, action: 'UPDATE', entityType: vm.table, entityId: vm.id,
          details: {
            reason: 'nessus_live_check_correction', field: 'tenable_installed',
            ip_address, service_status: result.service.status,
            from: vm.tenableInstalled, to: isRunning,
          },
          ipAddress: req.ip,
        });
        result.corrected = { field: 'tenable_installed', from: vm.tenableInstalled, to: isRunning };
      }
    }

    res.json(result);
  } catch (e) { next(e); }
}

// ── POST /nessus-status/service-action ────────────────────────────────────────
// Start or restart the Nessus Agent service when Live Check shows it isn't
// running. Windows targets go over WinRM (same transport as install — most
// Windows boxes don't run an SSH server, so sshRunCommand/sshVerify would
// just fail with ECONNREFUSED). Linux targets go over SSH, reusing the same
// systemctl-status parsing as sshVerify() so the returned status matches
// what Live Check would show.
async function serviceAction(req, res, next) {
  try {
    const { ip_address, source, port = 22, winrm_port, action } = req.body;
    if (!ip_address || !source) throw new ApiError(400, 'ip_address and source are required');
    if (!['start', 'restart'].includes(action)) throw new ApiError(400, "action must be 'start' or 'restart'");

    const { username, password, osType } = await resolveVm(ip_address, source);
    if (!username) return res.json({ needs_credentials: true, has_username: false, has_password: false, os_type: osType });
    if (!password) return res.json({ needs_credentials: true, has_username: true, prefill_username: username, has_password: false, os_type: osType });

    const win = isWindows(osType);
    let result;

    if (win) {
      result = await winrmServiceAction({
        host: ip_address, port: winrm_port || 5985, username, password,
        serviceName: NESSUS_WINDOWS_CONFIG.serviceName, action,
      });
      result.service = { status: parseWindowsService(result.output || ''), name: NESSUS_WINDOWS_CONFIG.serviceName };
    } else {
      const svcName = NESSUS_LINUX_CONFIG.serviceName;
      const cmd = `sudo systemctl ${action} ${svcName}; ${buildLinuxCmdFor(NESSUS_LINUX_CONFIG)}`;
      const r   = await sshRunCommand({ host: ip_address, port, username, password, command: cmd, timeout: 30000 });
      const sepIdx = r.output.indexOf(SEP);
      const svcRaw = sepIdx >= 0 ? r.output.slice(0, sepIdx).trim() : r.output;
      result = { ...r, service: { status: parseLinuxService(svcRaw), name: svcName } };
    }

    res.json({ ...result, action, platform: win ? 'windows' : 'linux' });
  } catch (e) { next(e); }
}

// ── GET /nessus-status/install-config ────────────────────────────────────────
async function getInstallConfig(req, res, next) {
  try {
    const { rows } = await db.query(
      `SELECT linux_install_method, linux_file_path, linux_cmd,
              windows_method, windows_file_path, windows_cmd,
              windows_psexec_path, windows_winrm_port, windows_smb_port,
              skip_if_installed, log_file_path,
              nessus_server, nessus_port, nessus_key, nessus_groups, updated_at
         FROM nessus_install_config WHERE id = 1`,
    );
    const row = rows[0] || {};
    const isAdmin = ['admin', 'superadmin'].includes(req.user?.role);
    // nessus_key is stored encrypted at rest (AES-256-GCM); decrypt before
    // applying the existing admin-only masking below.
    const plainNessusKey = decryptSafe(row.nessus_key);
    // The linking key can be used to enroll rogue agents into the Tenable
    // subscription — never expose it in cleartext to non-admin roles.
    row.nessus_key            = isAdmin ? (plainNessusKey || '') : (plainNessusKey ? '••••••••' : '');
    row.linux_file_exists     = fileCheck(row.linux_file_path);
    row.windows_file_exists   = fileCheck(row.windows_file_path);
    row.windows_psexec_exists = fileCheck(row.windows_psexec_path);
    row.log_file_exists       = fileCheck(row.log_file_path);
    res.json(row);
  } catch (e) { next(e); }
}

// ── PUT /nessus-status/install-config ────────────────────────────────────────
async function saveInstallConfig(req, res, next) {
  try {
    const {
      linux_install_method, linux_file_path, linux_cmd,
      windows_method, windows_file_path, windows_cmd,
      windows_psexec_path, windows_winrm_port, windows_smb_port,
      skip_if_installed, log_file_path,
      nessus_server, nessus_port, nessus_key, nessus_groups,
    } = req.body;

    const { rows } = await db.query(
      `INSERT INTO nessus_install_config
         (id, linux_install_method, linux_file_path, linux_cmd,
          windows_method, windows_file_path, windows_cmd,
          windows_psexec_path, windows_winrm_port, windows_smb_port,
          skip_if_installed, log_file_path,
          nessus_server, nessus_port, nessus_key, nessus_groups,
          updated_by, updated_at)
       VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, NOW())
       ON CONFLICT (id) DO UPDATE
         SET linux_install_method  = EXCLUDED.linux_install_method,
             linux_file_path       = EXCLUDED.linux_file_path,
             linux_cmd             = EXCLUDED.linux_cmd,
             windows_method        = EXCLUDED.windows_method,
             windows_file_path     = EXCLUDED.windows_file_path,
             windows_cmd           = EXCLUDED.windows_cmd,
             windows_psexec_path   = EXCLUDED.windows_psexec_path,
             windows_winrm_port    = EXCLUDED.windows_winrm_port,
             windows_smb_port      = EXCLUDED.windows_smb_port,
             skip_if_installed     = EXCLUDED.skip_if_installed,
             log_file_path         = EXCLUDED.log_file_path,
             nessus_server         = EXCLUDED.nessus_server,
             nessus_port           = EXCLUDED.nessus_port,
             nessus_key            = EXCLUDED.nessus_key,
             nessus_groups         = EXCLUDED.nessus_groups,
             updated_by            = EXCLUDED.updated_by,
             updated_at            = NOW()
       RETURNING linux_install_method, linux_file_path, linux_cmd,
                 windows_method, windows_file_path, windows_cmd,
                 windows_psexec_path, windows_winrm_port, windows_smb_port,
                 skip_if_installed, log_file_path,
                 nessus_server, nessus_port, nessus_key, nessus_groups, updated_at`,
      [
        linux_install_method || 'file', linux_file_path || null, linux_cmd || null,
        windows_method || 'auto', windows_file_path || null, windows_cmd || null,
        windows_psexec_path || null, windows_winrm_port || 5985, windows_smb_port || 445,
        skip_if_installed === true || skip_if_installed === 'true',
        log_file_path || null,
        nessus_server || null, nessus_port || 8834,
        nessus_key ? encrypt(nessus_key) : null, // stored encrypted at rest (AES-256-GCM)
        nessus_groups || null,
        req.user.id,
      ],
    );
    const row = rows[0];
    // RETURNING gives back the encrypted value just written; the caller
    // already knows the plaintext they submitted, so echo that instead.
    row.nessus_key            = nessus_key || null;
    row.linux_file_exists     = fileCheck(row.linux_file_path);
    row.windows_file_exists   = fileCheck(row.windows_file_path);
    row.windows_psexec_exists = fileCheck(row.windows_psexec_path);
    row.log_file_exists       = fileCheck(row.log_file_path);
    res.json(row);
  } catch (e) { next(e); }
}

// ── POST /nessus-status/install-config/upload ───────────────────────────────
//    multipart: file + kind (nessus_linux_installer | nessus_windows_installer).
//    Stores the package on this server and points the matching path in the (single,
//    global) Nessus install config at it, so the next install uses the new version.
//    Only that one column is written and only path fields come back — the row also
//    holds the encrypted linking key, which must not travel in this response.
async function uploadInstallerFile(req, res, next) {
  const tmpPath = req.file && req.file.path;
  let stored = null;
  try {
    if (!req.file) throw new ApiError(400, 'No file received (send it as the multipart field "file").');
    const kind = String(req.body.kind || '');
    const spec = installerStore.KINDS[kind];
    if (!spec || spec.product !== 'nessus') throw new ApiError(400, `kind must be one of: ${installerStore.kindsFor('nessus').join(', ')}`);
    const col = spec.column; // from the KINDS whitelist, never from user input

    const prev = await db.query(`SELECT ${col} AS p FROM nessus_install_config WHERE id = 1`);
    const previousPath = prev.rows[0] ? prev.rows[0].p : null;

    stored = await installerStore.storeUpload({
      tmpPath, originalName: req.file.originalname, kind, location: '', previousPath,
    });

    const { rows: [row] } = await db.query(
      `INSERT INTO nessus_install_config (id, ${col}, updated_by, updated_at)
       VALUES (1, $1, $2, NOW())
       ON CONFLICT (id) DO UPDATE
         SET ${col} = EXCLUDED.${col}, updated_by = EXCLUDED.updated_by, updated_at = NOW()
       RETURNING linux_file_path, windows_file_path, updated_at`,
      [stored.path, req.user.id],
    );

    await audit.log({
      user: req.user, action: 'UPDATE', entityType: 'nessus_install_config', entityId: 'default',
      details: {
        reason: 'installer_uploaded', kind, field: col,
        file: stored.filename, size: stored.size, sha256: stored.sha256,
        from: previousPath || null, to: stored.path,
      },
      ipAddress: req.ip,
    });

    res.json({
      linux_file_path: row.linux_file_path, windows_file_path: row.windows_file_path,
      linux_file_exists: fileCheck(row.linux_file_path), windows_file_exists: fileCheck(row.windows_file_path),
      updated_at: row.updated_at,
      uploaded: {
        kind, field: col, path: stored.path, filename: stored.filename,
        size: stored.size, sha256: stored.sha256, version: stored.version,
      },
    });
  } catch (e) {
    // The config never pointed at it, so don't leave an orphan behind.
    if (stored) await installerStore.removeStored(stored);
    next(e);
  } finally {
    if (tmpPath) fs.unlink(tmpPath, () => {});
  }
}

// ── Windows install via Ansible ───────────────────────────────────────────────
// Windows targets only — Linux Nessus installs stay on the SSH curl/file paths
// in install() below and never come through here. Every value the playbook
// needs comes from nessus_install_config, so nothing about the Tenable link is
// hardcoded: the MSI is windows_file_path on this server, pushed to the target
// by win_copy over the same WinRM connection Ansible already uses.
async function installNessusWindowsViaAnsible({ ip_address, username, password, cfgRow, osType, logFile }) {
  const fail = (error) => ({
    connected: false, error, output: '', exitCode: null,
    platform: 'windows', os_type: osType, method: 'ansible',
  });

  if (!cfgRow.windows_file_path) return fail('No Windows installer path is configured for Nessus.');
  const key = decryptSafe(cfgRow.nessus_key);
  if (!cfgRow.nessus_server || !key) {
    return fail('The Nessus Manager host and linking key must both be set before an Ansible install.');
  }

  // Admins type either "host" or "host:port" into nessus_server — only append
  // the configured port when they haven't already included one, otherwise the
  // agent gets handed "host:443:8834".
  const server = cfgRow.nessus_server.includes(':')
    ? cfgRow.nessus_server
    : `${cfgRow.nessus_server}:${cfgRow.nessus_port || 8834}`;

  return installWindowsViaAnsible({
    ip_address, username, password, osType,
    playbookPath: ansible.NESSUS_WINDOWS_PLAYBOOK,
    playbookName: 'nessus_agent_windows.yml',
    vars: {
      nessus_source: cfgRow.windows_file_path,
      nessus_group: cfgRow.nessus_groups || '',
      nessus_server: server,
      nessus_key: key,
    },
    // Deliberately not the real command line — that carries the linking key.
    command: 'msiexec /i <installer> NESSUS_GROUPS/NESSUS_SERVER/NESSUS_KEY /qn /norestart',
    appendLog, logFile, agentLabel: 'Nessus Agent',
  });
}

// ── POST /nessus-status/install ───────────────────────────────────────────────
async function install(req, res, next) {
  try {

    // A successful install (or an "already installed" skip) is authoritative
    // enough to flip the inventory flag now, instead of waiting for the next
    // Live Check to self-heal it.
    const reply = async (r) => {
      try {
        const ok = r && !r.hostname_rejected && !r.unsupported_os
          && ((r.skipped && /already installed/i.test(r.reason || '')) || (r.connected && r.exitCode === 0));
        if (ok && vm.hasTenableCol && !vm.tenableInstalled) {
          await db.query(`UPDATE ${vm.table} SET tenable_installed = true, updated_at = NOW() WHERE id = $1`, [vm.id]);
          await audit.log({
            user: req.user, action: 'UPDATE', entityType: vm.table, entityId: vm.id,
            details: { reason: 'nessus_agent_install_success', field: 'tenable_installed', ip_address, from: false, to: true },
            ipAddress: req.ip,
          });
          r.corrected = { field: 'tenable_installed', from: false, to: true };
        }
      } catch { /* never fail the install response over the flag sync */ }
      return res.json(r);
    };
    const {
      ip_address, source, port = 22,
      windows_method_override,
    } = req.body;
    if (!ip_address || !source) throw new ApiError(400, 'ip_address and source are required');

    // Credentials always come from the asset record — no manual overrides.
    const vm = await resolveVm(ip_address, source);
    const { username, password, osType } = vm;
    if (!username) return res.json({ needs_credentials: true, has_username: false, has_password: false, os_type: osType });
    if (!password) return res.json({ needs_credentials: true, has_username: true, prefill_username: username, has_password: false, os_type: osType });

    const { rows: cfg } = await db.query(
      `SELECT linux_install_method, linux_file_path, linux_cmd,
              windows_method, windows_file_path, windows_cmd,
              windows_psexec_path, windows_winrm_port, windows_smb_port,
              skip_if_installed, log_file_path,
              nessus_server, nessus_port, nessus_key, nessus_groups
         FROM nessus_install_config WHERE id = 1`,
    );
    const cfgRow    = cfg[0] || {};
    const win       = isWindows(osType);
    const remoteDir = win ? 'C:/Windows/Temp' : '/tmp';
    const logFile   = cfgRow.log_file_path || null;

    if (cfgRow.skip_if_installed) {
      appendLog(logFile, ip_address, 'INFO', 'Checking whether Nessus Agent is already installed...');
      try {
        const vr = await nessusAgentCheck({
          ip_address, port, winrm_port: cfgRow.windows_winrm_port, username, password, osType,
        });
        if (vr.connected && vr.installed) {
          appendLog(logFile, ip_address, 'INFO', 'Nessus Agent already installed. Skipping deployment.');
          return reply({ skipped: true, reason: 'Nessus Agent already installed', platform: win ? 'windows' : 'linux', os_type: osType });
        }
      } catch {}
    }

    if (win) {
      const filePath = cfgRow.windows_file_path;
      if (filePath && !fs.existsSync(filePath)) throw new ApiError(422, `Installer not found: ${filePath}`);

      // Ansible is Nessus-specific, so the ordering lives here rather than in
      // windowsInstallFallback.js's AUTO_ORDER — that chain is shared with
      // Software Status (ME Agent), which doesn't use Ansible at all.
      const selectedMethod = windows_method_override || cfgRow.windows_method || 'auto';
      if (selectedMethod === 'ansible' || selectedMethod === 'auto') {
        const r = await installNessusWindowsViaAnsible({ ip_address, username, password, cfgRow, osType, logFile });
        if (selectedMethod === 'ansible') return reply(r);
        if (r.connected && r.exitCode === 0) return reply({ ...r, succeeded_method: 'ansible' });
        appendLog(logFile, ip_address, 'INFO',
          `Auto mode: Ansible did not succeed (${r.error || `exit ${r.exitCode}`}) — falling back to WinRM → WMI → PsExec → SSH`);
      }

      const result = await installWindowsWithFallback({
        ip_address, port, username, password, cfgRow, remoteDir, osType,
        windows_method_override, appendLog, logFile, agentLabel: 'Nessus Agent',
      });
      return reply(result);
    }

    // Linux
    const linuxMethod = cfgRow.linux_install_method || 'file';
    const cmd         = cfgRow.linux_cmd || '';
    let result;

    // CentOS isn't a supported OS for the Nessus Agent — Tenable's own
    // installer only discovers this after downloading and running the full
    // curl script, failing with a generic "Unknown or unsupported OS" (exit
    // 1). Check the live OS via hostnamectl first (falling back to
    // /etc/os-release on minimal images that lack it) so we can stop before
    // running the install instead of after.
    appendLog(logFile, ip_address, 'INFO', 'Checking OS via hostnamectl before install...');
    const osCheck = await sshRunCommand({
      host: ip_address, port, username, password,
      command: 'hostnamectl 2>/dev/null || cat /etc/os-release 2>/dev/null',
      timeout: 15000,
    });
    if (osCheck.connected && /centos/i.test(osCheck.output || '')) {
      appendLog(logFile, ip_address, 'ERROR', 'CentOS detected — Nessus Agent is not supported on CentOS. Install skipped.');
      return reply({
        connected: true, error: null, output: osCheck.output, exitCode: 1,
        skipped: true, unsupported_os: true,
        reason: 'CentOS is not a supported OS for Nessus Agent — install skipped',
        platform: 'linux', os_type: osType, command: cmd,
      });
    }

    if (linuxMethod === 'curl') {
      if (!cmd.trim()) throw new ApiError(422, 'No curl command configured for Nessus Linux install.');
      appendLog(logFile, ip_address, 'INFO', 'Linux curl install — checking curl availability...');

      // Auto-install curl if missing, then run the configured command. If the
      // install fails with curl's SSL error 60 ("unable to get local issuer
      // certificate" — a stale/missing CA bundle, common on minimal RHEL/
      // CentOS-family images), refresh the ca-certificates package and retry
      // once instead of surfacing the raw curl failure.
      const CURL_LOG = '/tmp/.nessus_curl_install.log';
      // Strip a trailing semicolon from the configured command before splicing it
      // into `{ ${curlCmd}; }` below — otherwise a command that already ends in
      // ';' (as Tenable's own copy-paste install commands do) produces `;;`,
      // which bash parses as the case-statement terminator token and rejects
      // with a syntax error outside of a case block.
      let curlCmd = cmd.trim().replace(/;+\s*$/, '');
      // Tenable's cloud install command ends in `| bash`, which runs bash —
      // and the dpkg/rpm install it performs internally — as whatever user
      // SSH logged in as. Most asset accounts aren't root, so curl fetches
      // the script fine but it then dies with "requested operation requires
      // superuser privilege" the moment it shells out to dpkg/rpm. Elevate
      // just the piped bash (not the curl fetch itself), unless the
      // configured command already handles privilege escalation on its own.
      if (!/\bsudo\b/i.test(curlCmd)) {
        curlCmd = curlCmd.replace(/\|(\s*)bash\b/i, '|$1sudo bash');
      }
      const fullScript = [
        'if ! which curl >/dev/null 2>&1; then',
        '  echo "[NESSUS] curl not found, installing...";',
        '  if command -v apt-get >/dev/null 2>&1; then',
        '    sudo apt-get install -y curl;',
        '  elif command -v yum >/dev/null 2>&1; then',
        '    sudo yum install -y curl;',
        '  elif command -v dnf >/dev/null 2>&1; then',
        '    sudo dnf install -y curl;',
        '  else',
        '    echo "[ERROR] No package manager found to install curl"; exit 1;',
        '  fi;',
        '  echo "[NESSUS] curl installed successfully";',
        'fi;',
        'echo "[NESSUS] Running Nessus Agent curl install...";',
        `{ ${curlCmd}; } > ${CURL_LOG} 2>&1;`,
        'NESSUS_INSTALL_EXIT=$?;',
        `cat ${CURL_LOG};`,
        `if [ $NESSUS_INSTALL_EXIT -ne 0 ] && grep -Eqi "unable to get local issuer certificate|SSL certificate problem" ${CURL_LOG}; then`,
        '  echo "[NESSUS] SSL certificate issue detected — refreshing ca-certificates and retrying...";',
        '  if command -v dnf >/dev/null 2>&1; then',
        '    sudo dnf reinstall -y ca-certificates; sudo dnf update -y ca-certificates;',
        '  elif command -v yum >/dev/null 2>&1; then',
        '    sudo yum reinstall -y ca-certificates; sudo yum update -y ca-certificates;',
        '  elif command -v apt-get >/dev/null 2>&1; then',
        '    sudo apt-get install --reinstall -y ca-certificates;',
        '  fi;',
        '  sudo update-ca-trust extract 2>/dev/null || sudo update-ca-certificates 2>/dev/null;',
        '  echo "[NESSUS] Retrying Nessus Agent curl install...";',
        `  { ${curlCmd}; } > ${CURL_LOG} 2>&1;`,
        '  NESSUS_INSTALL_EXIT=$?;',
        `  cat ${CURL_LOG};`,
        'fi;',
        `rm -f ${CURL_LOG};`,
        'exit $NESSUS_INSTALL_EXIT;',
      ].join('\n');

      result = await sshRunCommand({ host: ip_address, port, username, password, command: fullScript });
      result.install_method = 'curl';
    } else {
      const binPath = cfgRow.linux_file_path;
      if (binPath && !fs.existsSync(binPath)) throw new ApiError(422, `Nessus installer not found: ${binPath}`);
      if (!binPath && !cmd.trim())            throw new ApiError(422, 'No Linux installer configured for Nessus.');

      if (binPath) {
        result = await sshUploadAndRun({
          host: ip_address, port, username, password, remoteDir,
          files: [{ localPath: binPath, placeholder: 'installer' }],
          command: cmd || 'chmod +x {installer} && sudo {installer} -- -y',
        });
      } else {
        result = await sshRunCommand({ host: ip_address, port, username, password, command: cmd });
      }
      result.install_method = 'file';
    }
    if (result.exitCode === 0) {
      appendLog(logFile, ip_address, 'SUCCESS', 'Nessus Agent Linux deployment completed');
    } else {
      appendLog(logFile, ip_address, 'ERROR', `Linux deployment failed (exit ${result.exitCode}): ${result.error || ''}`);
    }
    result.platform = 'linux';
    result.os_type  = osType;
    result.command  = cmd;
    reply(result);
  } catch (e) { next(e); }
}

// ── GET /nessus-status/install-log ────────────────────────────────────────────
async function getInstallLog(req, res, next) {
  try {
    const { rows } = await db.query(`SELECT log_file_path FROM nessus_install_config WHERE id = 1`);
    const logFilePath = rows[0]?.log_file_path;
    if (!logFilePath) return res.json({ lines: [], log_file_path: null });
    if (!fs.existsSync(logFilePath)) return res.json({ lines: [], log_file_path: logFilePath, missing: true });
    const content = fs.readFileSync(logFilePath, 'utf8');
    res.json({ lines: content.split('\n').filter(Boolean), log_file_path: logFilePath });
  } catch (e) { next(e); }
}

// ── DELETE /nessus-status/install-log ────────────────────────────────────────
async function clearInstallLog(req, res, next) {
  try {
    const { rows } = await db.query(`SELECT log_file_path FROM nessus_install_config WHERE id = 1`);
    const logFilePath = rows[0]?.log_file_path;
    if (!logFilePath) throw new ApiError(400, 'No log file configured');
    if (fs.existsSync(logFilePath)) fs.writeFileSync(logFilePath, '', 'utf8');
    res.json({ cleared: true });
  } catch (e) { next(e); }
}

// ── POST /nessus-status/cleanup-non-applicable ────────────────────────────────
// A record whose os_type was later corrected to something Nessus-not-
// applicable (an appliance, ESXi/vCenter, EVE-NG, CentOS, Cisco, Mac — see
// NOT_APPLICABLE_SQL above) can still carry a stale tenable_installed=true
// from before that correction. It can never actually run the agent, so
// that's just wrong data sitting in the compliance figures — reset it.
// physical_esxi_servers has no tenable_installed column, so it's never
// touched here (nothing to correct).
async function cleanupNonApplicable(req, res, next) {
  try {
    const corrected = [];
    for (const table of TENABLE_COLUMN_TABLES) {
      const { rows } = await db.query(
        `UPDATE ${table}
            SET tenable_installed = false, updated_at = NOW()
          WHERE tenable_installed = true
            AND deleted_at IS NULL AND decommissioned_at IS NULL
            AND ${NOT_APPLICABLE_SQL}
        RETURNING id, vm_name, ip_address, os_type`,
      );
      for (const r of rows) corrected.push({ table, ...r });
    }
    for (const r of corrected) {
      await audit.log({
        user: req.user, action: 'UPDATE', entityType: r.table, entityId: r.id,
        details: {
          reason: 'nessus_non_applicable_cleanup', field: 'tenable_installed',
          from: true, to: false, os_type: r.os_type, ip_address: r.ip_address,
        },
        ipAddress: req.ip,
      });
    }
    res.json({ corrected_count: corrected.length, corrected });
  } catch (e) { next(e); }
}

// ── Async install jobs ────────────────────────────────────────────────────────
// Same pattern as softwareStatusController.installAsync: a Nessus install can
// outlast a gateway's HTTP timeout, so it runs in the background and the UI
// polls /install-status/:id. In-memory only; the install log is the durable record.
const installJobs = new Map();
const JOB_TTL_MS = 60 * 60 * 1000;

async function installAsync(req, res, next) {
  try {
    const cutoff = Date.now() - JOB_TTL_MS;
    for (const [id, j] of installJobs) if (j.finishedAt && j.finishedAt < cutoff) installJobs.delete(id);

    const { ip_address, source } = req.body || {};
    if (!ip_address || !source) throw new ApiError(400, 'ip_address and source are required');

    for (const [id, j] of installJobs) {
      if (!j.finishedAt && j.ip_address === ip_address && j.source === source) {
        return res.status(202).json({ job_id: id, already_running: true });
      }
    }

    const jobId = require('crypto').randomUUID();
    const job = { ip_address, source, userId: req.user?.id, startedAt: Date.now(), finishedAt: null, result: null };
    installJobs.set(jobId, job);

    const fail = (e) => ({ connected: false, error: e?.message || 'Install failed', output: '', exitCode: null });
    const finish = (result) => { job.result = result; job.finishedAt = Date.now(); };
    const capture = { json: finish, status() { return capture; } };
    install(req, capture, (e) => finish(fail(e))).catch((e) => finish(fail(e)));

    res.status(202).json({ job_id: jobId });
  } catch (e) { next(e); }
}

function installStatus(req, res) {
  const job = installJobs.get(req.params.id);
  if (!job || job.userId !== req.user?.id) throw new ApiError(404, 'Install job not found (it may have expired)');
  if (!job.finishedAt) return res.json({ state: 'running', elapsed_ms: Date.now() - job.startedAt });
  res.json({ state: 'done', result: job.result });
}

module.exports = {
  get, verify, serviceAction, getInstallConfig, saveInstallConfig, install, getInstallLog, clearInstallLog,
  cleanupNonApplicable, installAsync, installStatus, uploadInstallerFile,
};
