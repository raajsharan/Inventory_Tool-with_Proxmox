const fs          = require('fs');
const path        = require('path');
const db          = require('../config/db');
const { decrypt } = require('../utils/crypto');
const {
  sshVerify, sshRunCommand, sshUploadAndRun, winrmVerify, isWindows,
} = require('../utils/sshVerify');
const { ping } = require('../utils/ping');
const { installWindowsWithFallback, mergeAnsibleAttempt } = require('../utils/windowsInstallFallback');
const ansible = require('../utils/ansibleRunner');
const { installWindowsViaAnsible } = require('../utils/ansibleWindowsInstall');
const { verifyWindowsAgentViaAnsible } = require('../utils/ansibleWindowsVerify');
const { WINDOWS_CONFIG } = require('../utils/sshVerify');
const ApiError    = require('../utils/ApiError');
const crypto      = require('crypto');
const audit       = require('../services/auditService');
const installerStore = require('../services/installerStoreService');
const { addConsentFlag, DEFAULT_LINUX_INSTALL_CMD } = require('../utils/linuxInstallCmd');
const {
  buildClockProbe, splitClockProbe, stripAnsi, isTotpRejection, totpHint, normalizeOtp,
} = require('../utils/uninstallDiagnostics');

function appendLog(logFilePath, ip, level, message) {
  if (!logFilePath) return;
  try {
    const tag  = level === 'SUCCESS' ? '[SUCCESS]' : `[${level || 'INFO'}]`;
    const line = `${tag} ${ip}: ${message}\n`;
    fs.appendFileSync(logFilePath, line, 'utf8');
  } catch {}
}

// Many Linux agent installers (ManageEngine's UEMS_LinuxAgent.bin included)
// unpack themselves with `tar` internally and fail with an unhelpful
// "tar: command not found" deep in their own output on minimal/hardened
// distros that don't ship it by default. Best-effort: check for tar first
// and try to install it via whichever package manager is present before
// running the real installer, so the common case self-heals instead of
// wasting a full upload+run cycle on a doomed attempt. Never throws —
// if this fails (no sudo, no package manager, offline mirror, etc.) the
// real install still proceeds and surfaces its own error as before.
async function ensureTarInstalled({ host, port, username, password }) {
  const probe = [
    'if command -v tar >/dev/null 2>&1; then echo TAR_ALREADY_PRESENT; exit 0; fi',
    'if command -v apt-get >/dev/null 2>&1; then sudo -n apt-get install -y tar; exit $?; fi',
    'if command -v dnf >/dev/null 2>&1; then sudo -n dnf install -y tar; exit $?; fi',
    'if command -v yum >/dev/null 2>&1; then sudo -n yum install -y tar; exit $?; fi',
    'if command -v zypper >/dev/null 2>&1; then sudo -n zypper install -y tar; exit $?; fi',
    'if command -v apk >/dev/null 2>&1; then sudo -n apk add tar; exit $?; fi',
    'echo NO_SUPPORTED_PACKAGE_MANAGER_FOUND; exit 1',
  ].join('\n');
  try {
    return await sshRunCommand({ host, port, username, password, command: probe, timeout: 60000 });
  } catch (e) {
    return { connected: false, exitCode: null, error: e.message, output: '' };
  }
}

// ManageEngine's own uninstaller (fixed path — same on every Linux VM it's
// installed on) prompts interactively for an uninstall OTP rather than
// taking one as a CLI argument, so it's piped into stdin via `echo` rather
// than passed as an argument. {otp} is substituted at run time, same
// convention as {installer} in the install command below.
const DEFAULT_LINUX_UNINSTALL_CMD = 'echo "{otp}" | sudo /usr/local/manageengine/uems_agent/RemoveUEMSAgent.sh';

// Windows counterpart. {target} is the agent's MSI product code (or its
// registered uninstall string); {otp} is the one-time password from the
// Endpoint Central console. ManageEngine doesn't document a silent OTP switch,
// so override this with ME_WIN_UNINSTALL_CMD if your agent version expects a
// different property/argument.
//
// {target} MUST stay double-quoted: the playbook runs this through PowerShell,
// which parses a bare {GUID} as a script block and passes it on with the braces
// stripped — msiexec then rejects the line and prints its usage help (exit 0),
// so the uninstall silently does nothing.
const WINDOWS_UNINSTALL_TEMPLATE = process.env.ME_WIN_UNINSTALL_CMD
  || 'msiexec.exe /x "{target}" /qn /norestart OTP={otp}';

// Used when the agent has no MSI product code and is removed through an
// uninstaller executable instead (override with ME_WIN_UNINSTALL_EXE_CMD).
const WINDOWS_UNINSTALL_EXE_TEMPLATE = process.env.ME_WIN_UNINSTALL_EXE_CMD
  || '& {target} /silent';  // must not start with "{": Ansible would try to parse it as a dict

const SOURCE_TABLE = {
  'MSL Assets':      'assets',
  'Beijing Assets':  'beijing_assets',
  'Ext. Assets':     'ext_assets',
  'Physical Servers':'physical_esxi_servers',
};

// physical_esxi_servers has no manage_engine_installed column at all
// (dropped in schema.sql — bare-metal/ESXi rows from that table are
// hardcoded to "not installed" in get() above), so it's excluded here.
const ME_COLUMN_TABLES = new Set(['assets', 'beijing_assets', 'ext_assets']);

// ── shared: resolve credentials for a VM ─────────────────────────────────────
// Also surfaces id/table/current manage_engine_installed so verify() below
// can self-heal that field against a live check without a second round-trip.
async function resolveVm(ip_address, source, override_username, override_password) {
  const table = SOURCE_TABLE[source];
  if (!table) throw new ApiError(400, 'Unknown source: ' + source);
  const hasMeCol = ME_COLUMN_TABLES.has(table);

  const { rows } = await db.query(
    `SELECT id, asset_username, asset_password_encrypted, os_type, location${hasMeCol ? ', manage_engine_installed' : ''}
       FROM ${table}
      WHERE ip_address::text = $1
        AND deleted_at IS NULL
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
    id: row.id, table, hasMeCol,
    meInstalled: hasMeCol ? !!row.manage_engine_installed : null,
    username, password, osType, location: (row.location || '').trim(),
  };
}

// Merge a location override row over the global config — NULL/empty override
// fields inherit the global value.
function mergeLocationConfig(globalCfg, locCfg) {
  if (!locCfg) return { ...globalCfg, config_source: 'default' };
  const merged = { ...globalCfg };
  for (const [k, v] of Object.entries(locCfg)) {
    if (k === 'location' || k === 'updated_by' || k === 'updated_at') continue;
    if (v !== null && v !== undefined && v !== '') merged[k] = v;
  }
  merged.config_source = `location:${locCfg.location}`;
  return merged;
}

async function getLocationConfigRow(location) {
  if (!location) return null;
  const { rows } = await db.query(
    `SELECT * FROM software_install_location_config WHERE location = $1`,
    [location],
  );
  return rows[0] || null;
}

// ── GET /software-status ─────────────────────────────────────────────────────
async function get(req, res, next) {
  try {
    const sql = `
      WITH all_vms AS (
        SELECT COALESCE(NULLIF(TRIM(location), ''), 'Unknown') AS location,
               vm_name, os_hostname, ip_address::text AS ip_address,
               server_status,
               COALESCE(manage_engine_installed, false) AS me_installed,
               COALESCE(os_type, '') AS os_type,
               'MSL Assets' AS source,
               asset_username
          FROM assets
         WHERE deleted_at IS NULL AND decommissioned_at IS NULL
        UNION ALL
        SELECT COALESCE(NULLIF(TRIM(location), ''), 'Unknown'),
               vm_name, os_hostname, ip_address::text, server_status,
               COALESCE(manage_engine_installed, false), COALESCE(os_type, ''), 'Beijing Assets',
               asset_username
          FROM beijing_assets
         WHERE deleted_at IS NULL AND decommissioned_at IS NULL
        UNION ALL
        SELECT COALESCE(NULLIF(TRIM(location), ''), 'Unknown'),
               vm_name, os_hostname, ip_address::text, server_status,
               COALESCE(manage_engine_installed, false), COALESCE(os_type, ''), 'Ext. Assets',
               asset_username
          FROM ext_assets
         WHERE deleted_at IS NULL AND decommissioned_at IS NULL
        UNION ALL
        SELECT COALESCE(NULLIF(TRIM(location), ''), 'Unknown'),
               vm_name, os_hostname, ip_address::text, server_status,
               false, COALESCE(os_type, ''), 'Physical Servers',
               asset_username
          FROM physical_esxi_servers
         WHERE deleted_at IS NULL AND decommissioned_at IS NULL
      )
      SELECT location,
        COUNT(*)::int                                                   AS total,
        SUM(CASE WHEN me_installed     THEN 1 ELSE 0 END)::int         AS installed,
        SUM(CASE WHEN NOT me_installed THEN 1 ELSE 0 END)::int         AS not_installed,
        ROUND(SUM(CASE WHEN me_installed THEN 1 ELSE 0 END)*100.0/NULLIF(COUNT(*),0),1) AS compliance_pct,
        JSON_AGG(JSON_BUILD_OBJECT(
          'vm_name',vm_name,'os_hostname',os_hostname,'ip_address',ip_address,
          'server_status',server_status,'me_installed',me_installed,'os_type',os_type,'source',source,
          'asset_username',asset_username
        ) ORDER BY me_installed, vm_name) AS vms
      FROM all_vms
      -- Hypervisors / appliances cannot take an agent install — not eligible.
      WHERE os_type NOT ILIKE '%esxi%'
        AND os_type NOT ILIKE '%vmware%'
        AND os_type NOT ILIKE '%appliance%'
        AND os_type NOT ILIKE '%proxmox%'
        AND REPLACE(REPLACE(os_type, '-', ''), ' ', '') NOT ILIKE '%eveng%'
      GROUP BY location ORDER BY location
    `;
    const { rows } = await db.query(sql);
    const overall = rows.reduce(
      (a, r) => { a.total += r.total; a.installed += r.installed; a.not_installed += r.not_installed; return a; },
      { total: 0, installed: 0, not_installed: 0 },
    );
    overall.compliance_pct = overall.total
      ? Math.round((overall.installed / overall.total) * 1000) / 10 : 0;
    res.json({ locations: rows, overall });
  } catch (e) { next(e); }
}

// ── shared: is the ME Agent present on this Windows host? ────────────────────
// Ansible first: pwsh's WSMan client can't speak NTLM to a host authenticated
// with a local admin account (MI_RESULT_FAILED, even with PSWSMan and
// gss-ntlmssp installed), while pywinrm does its own NTLM and reaches the same
// hosts fine — which is why installs already worked against hosts Live Check
// could not. winrmVerify stays as a fallback for deployments where the pwsh
// path does work, then SSH for the rare Windows host running OpenSSH instead.
async function meAgentCheckWindows({ ip_address, port = 22, username, password, osType, location }) {
  const viaAnsible = await verifyWindowsAgentViaAnsible({
    ip_address, username, password,
    serviceNames: WINDOWS_CONFIG.serviceNames,
    binaryPaths: WINDOWS_CONFIG.binaryPaths,
  });
  if (viaAnsible.connected) return viaAnsible;

  const { rows: cfg } = await db.query(`SELECT windows_winrm_port FROM software_install_config WHERE id = 1`);
  const locCfg = await getLocationConfigRow(location);
  const result = await winrmVerify({
    host: ip_address, username, password,
    port: locCfg?.windows_winrm_port || cfg[0]?.windows_winrm_port || 5985,
  });
  // Only fall back to SSH if WinRM specifically failed to connect, not if it
  // connected and just found the service/binary missing.
  if (result.connected) return result;
  const sshResult = await sshVerify({ host: ip_address, port, username, password, osType });
  return sshResult.connected ? sshResult : result;
}

// ── POST /software-status/verify ─────────────────────────────────────────────
//    Credentials always come from the asset record — no manual overrides.
async function verify(req, res, next) {
  try {
    const { ip_address, source, port = 22 } = req.body;
    if (!ip_address || !source) throw new ApiError(400, 'ip_address and source are required');

    const [vm, pingResult] = await Promise.all([
      resolveVm(ip_address, source),
      ping(ip_address),
    ]);
    const { username, password, osType, location } = vm;

    if (!username) return res.json({ needs_credentials: true, has_username: false, has_password: false, os_type: osType, ping: pingResult });
    if (!password) return res.json({ needs_credentials: true, has_username: true, prefill_username: username, has_password: false, os_type: osType, ping: pingResult });

    const result = isWindows(osType)
      ? await meAgentCheckWindows({ ip_address, port, username, password, osType, location })
      : await sshVerify({ host: ip_address, port, username, password, osType });

    result.ping = pingResult;
    result.meta = { credentials_source: 'stored', os_type: osType };

    // Self-heal: a live check that actually reached the host and read its
    // service status is strictly more trustworthy than whatever's stored,
    // so sync manage_engine_installed to match — running -> Yes, anything
    // else (stopped/inactive/exited/failed/paused/not_found/unknown) -> No.
    // Unreachable hosts, or ones where the diagnostic command couldn't run
    // at all (restricted_shell: service is null), give no usable evidence
    // either way, so the stored value is left alone in both cases.
    if (vm.hasMeCol && result.connected && result.service
        && typeof result.service.status === 'string') {
      const isRunning = result.service.status === 'running';
      if (isRunning !== vm.meInstalled) {
        await db.query(
          `UPDATE ${vm.table} SET manage_engine_installed = $1, updated_at = NOW() WHERE id = $2`,
          [isRunning, vm.id],
        );
        await audit.log({
          user: req.user, action: 'UPDATE', entityType: vm.table, entityId: vm.id,
          details: {
            reason: 'me_agent_live_check_correction', field: 'manage_engine_installed',
            ip_address, service_status: result.service.status,
            from: vm.meInstalled, to: isRunning,
          },
          ipAddress: req.ip,
        });
        result.corrected = { field: 'manage_engine_installed', from: vm.meInstalled, to: isRunning };
      }
    }

    res.json(result);
  } catch (e) { next(e); }
}

const fileCheck = (p) => { if (!p) return null; try { return fs.existsSync(p); } catch { return false; } };

function attachFileChecks(row) {
  row.linux_file_exists        = fileCheck(row.linux_file_path);
  row.linux_serverinfo_exists  = fileCheck(row.linux_serverinfo_path);
  row.windows_file_exists      = fileCheck(row.windows_file_path);
  row.windows_psexec_exists    = fileCheck(row.windows_psexec_path);
  if ('log_file_path' in row) row.log_file_exists = fileCheck(row.log_file_path);
  return row;
}

// ── GET /software-status/install-config ──────────────────────────────────────
//    ?location=X            → that location's override row (empty if none)
//    ?location=X&merged=true → the effective config (override merged over default)
async function getInstallConfig(req, res, next) {
  try {
    const location = (req.query.location || '').trim();
    const merged   = String(req.query.merged || '') === 'true';
    if (location && !merged) {
      const locRow = await getLocationConfigRow(location);
      return res.json(attachFileChecks(locRow ? { ...locRow } : { location, exists: false }));
    }
    const { rows } = await db.query(
      `SELECT linux_file_path, linux_serverinfo_path, linux_cmd, linux_uninstall_cmd,
              windows_method, windows_file_path, windows_cmd,
              windows_psexec_path, windows_winrm_port, windows_smb_port,
              skip_if_installed, log_file_path, updated_at
         FROM software_install_config WHERE id = 1`,
    );
    const globalCfg = rows[0] || {};
    if (location && merged) {
      const locRow = await getLocationConfigRow(location);
      return res.json(attachFileChecks(mergeLocationConfig(globalCfg, locRow)));
    }
    res.json(attachFileChecks(globalCfg));
  } catch (e) { next(e); }
}

// ── GET /software-status/install-config/locations ────────────────────────────
//    All distinct asset locations + which ones have a custom ME config.
async function getInstallConfigLocations(req, res, next) {
  try {
    const [locs, overrides] = await Promise.all([
      db.query(`
        SELECT DISTINCT TRIM(location) AS location FROM (
          SELECT location FROM assets                WHERE deleted_at IS NULL AND decommissioned_at IS NULL
          UNION ALL SELECT location FROM beijing_assets        WHERE deleted_at IS NULL AND decommissioned_at IS NULL
          UNION ALL SELECT location FROM ext_assets            WHERE deleted_at IS NULL AND decommissioned_at IS NULL
          UNION ALL SELECT location FROM physical_esxi_servers WHERE deleted_at IS NULL AND decommissioned_at IS NULL
        ) _l WHERE NULLIF(TRIM(location), '') IS NOT NULL
        ORDER BY 1`),
      db.query(`SELECT location, updated_at FROM software_install_location_config ORDER BY location`),
    ]);
    const overrideSet = new Set(overrides.rows.map(r => r.location));
    // Include override rows whose location no longer has assets, so they stay manageable.
    const all = new Set([...locs.rows.map(r => r.location), ...overrideSet]);
    res.json({
      locations: [...all].sort().map(l => ({ location: l, has_override: overrideSet.has(l) })),
    });
  } catch (e) { next(e); }
}

// ── DELETE /software-status/install-config?location=X ────────────────────────
async function deleteLocationConfig(req, res, next) {
  try {
    const location = (req.query.location || req.body?.location || '').trim();
    if (!location) throw new ApiError(400, 'location is required');
    await db.query(`DELETE FROM software_install_location_config WHERE location = $1`, [location]);
    res.json({ deleted: true, location });
  } catch (e) { next(e); }
}

// ── POST /software-status/install-config/upload ─────────────────────────────
//    multipart: file + kind (linux_installer | linux_serverinfo | windows_installer)
//    [+ location]. Stores the file on this server and points that scope's matching
//    install-config path at it, so the next install uses the new version with no
//    manual copy or path edit. Only that one column changes; everything else in the
//    config is left as it was. No location = the Default configuration.
async function uploadInstallerFile(req, res, next) {
  const tmpPath = req.file && req.file.path;
  let stored = null;
  try {
    if (!req.file) throw new ApiError(400, 'No file received (send it as the multipart field "file").');
    const kind = String(req.body.kind || '');
    const spec = installerStore.KINDS[kind];
    if (!spec || spec.product !== 'me') throw new ApiError(400, `kind must be one of: ${installerStore.kindsFor('me').join(', ')}`);
    const location = String(req.body.location || '').trim();
    const col = spec.column; // from the KINDS whitelist, never from user input

    const prev = location
      ? await db.query(`SELECT ${col} AS p FROM software_install_location_config WHERE location = $1`, [location])
      : await db.query(`SELECT ${col} AS p FROM software_install_config WHERE id = 1`);
    const previousPath = prev.rows[0] ? prev.rows[0].p : null;

    stored = await installerStore.storeUpload({
      tmpPath, originalName: req.file.originalname, kind, location, previousPath,
    });

    let row;
    if (location) {
      ({ rows: [row] } = await db.query(
        `INSERT INTO software_install_location_config (location, ${col}, updated_by, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (location) DO UPDATE
           SET ${col} = EXCLUDED.${col}, updated_by = EXCLUDED.updated_by, updated_at = NOW()
         RETURNING *`,
        [location, stored.path, req.user.id],
      ));
    } else {
      ({ rows: [row] } = await db.query(
        `INSERT INTO software_install_config (id, ${col}, updated_by, updated_at)
         VALUES (1, $1, $2, NOW())
         ON CONFLICT (id) DO UPDATE
           SET ${col} = EXCLUDED.${col}, updated_by = EXCLUDED.updated_by, updated_at = NOW()
         RETURNING linux_file_path, linux_serverinfo_path, linux_cmd, linux_uninstall_cmd,
                   windows_method, windows_file_path, windows_cmd,
                   windows_psexec_path, windows_winrm_port, windows_smb_port,
                   skip_if_installed, log_file_path, updated_at`,
        [stored.path, req.user.id],
      ));
    }

    await audit.log({
      user: req.user, action: 'UPDATE', entityType: 'software_install_config',
      entityId: location || 'default',
      details: {
        reason: 'installer_uploaded', kind, location: location || null, field: col,
        file: stored.filename, size: stored.size, sha256: stored.sha256,
        from: previousPath || null, to: stored.path,
      },
      ipAddress: req.ip,
    });

    res.json({
      ...attachFileChecks({ ...row }),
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
    // After a successful move this is already gone; otherwise drop the temp file.
    if (tmpPath) fs.unlink(tmpPath, () => {});
  }
}

// ── PUT /software-status/install-config ──────────────────────────────────────
//    body.location set → upsert that location's override row instead.
async function saveInstallConfig(req, res, next) {
  try {
    const {
      linux_file_path, linux_serverinfo_path, linux_cmd, linux_uninstall_cmd,
      windows_method, windows_file_path, windows_cmd,
      windows_psexec_path, windows_winrm_port, windows_smb_port,
      skip_if_installed, log_file_path,
    } = req.body;

    const location = (req.body.location || '').trim();
    if (location) {
      const { rows } = await db.query(
        `INSERT INTO software_install_location_config
           (location, linux_file_path, linux_serverinfo_path, linux_cmd, linux_uninstall_cmd,
            windows_method, windows_file_path, windows_cmd,
            windows_psexec_path, windows_winrm_port, windows_smb_port,
            updated_by, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
         ON CONFLICT (location) DO UPDATE
           SET linux_file_path       = EXCLUDED.linux_file_path,
               linux_serverinfo_path = EXCLUDED.linux_serverinfo_path,
               linux_cmd             = EXCLUDED.linux_cmd,
               linux_uninstall_cmd   = EXCLUDED.linux_uninstall_cmd,
               windows_method        = EXCLUDED.windows_method,
               windows_file_path     = EXCLUDED.windows_file_path,
               windows_cmd           = EXCLUDED.windows_cmd,
               windows_psexec_path   = EXCLUDED.windows_psexec_path,
               windows_winrm_port    = EXCLUDED.windows_winrm_port,
               windows_smb_port      = EXCLUDED.windows_smb_port,
               updated_by            = EXCLUDED.updated_by,
               updated_at            = NOW()
         RETURNING *`,
        [
          location,
          linux_file_path || null, linux_serverinfo_path || null, linux_cmd || null, linux_uninstall_cmd || null,
          windows_method || null, windows_file_path || null, windows_cmd || null,
          windows_psexec_path || null,
          windows_winrm_port || null, windows_smb_port || null,
          req.user.id,
        ],
      );
      return res.json(attachFileChecks({ ...rows[0] }));
    }
    const { rows } = await db.query(
      `INSERT INTO software_install_config
         (id, linux_file_path, linux_serverinfo_path, linux_cmd, linux_uninstall_cmd,
          windows_method, windows_file_path, windows_cmd,
          windows_psexec_path, windows_winrm_port, windows_smb_port,
          skip_if_installed, log_file_path, updated_by, updated_at)
       VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())
       ON CONFLICT (id) DO UPDATE
         SET linux_file_path        = EXCLUDED.linux_file_path,
             linux_serverinfo_path  = EXCLUDED.linux_serverinfo_path,
             linux_cmd              = EXCLUDED.linux_cmd,
             linux_uninstall_cmd    = EXCLUDED.linux_uninstall_cmd,
             windows_method         = EXCLUDED.windows_method,
             windows_file_path      = EXCLUDED.windows_file_path,
             windows_cmd            = EXCLUDED.windows_cmd,
             windows_psexec_path    = EXCLUDED.windows_psexec_path,
             windows_winrm_port     = EXCLUDED.windows_winrm_port,
             windows_smb_port       = EXCLUDED.windows_smb_port,
             skip_if_installed      = EXCLUDED.skip_if_installed,
             log_file_path          = EXCLUDED.log_file_path,
             updated_by             = EXCLUDED.updated_by,
             updated_at             = NOW()
       RETURNING linux_file_path, linux_serverinfo_path, linux_cmd, linux_uninstall_cmd,
                 windows_method, windows_file_path, windows_cmd,
                 windows_psexec_path, windows_winrm_port, windows_smb_port,
                 skip_if_installed, log_file_path, updated_at`,
      [
        linux_file_path || null, linux_serverinfo_path || null, linux_cmd || null, linux_uninstall_cmd || null,
        windows_method || 'ansible', windows_file_path || null, windows_cmd || null,
        windows_psexec_path || null, windows_winrm_port || 5985, windows_smb_port || 445,
        skip_if_installed === true || skip_if_installed === 'true', log_file_path || null, req.user.id,
      ],
    );
    res.json(attachFileChecks(rows[0]));
  } catch (e) { next(e); }
}

// ── Windows install via Ansible ───────────────────────────────────────────────
// Windows targets only — Linux ME installs stay on the SSH upload/exec paths in
// install() below and never come through here. Config is whatever install()
// already resolved, i.e. the location override merged over the default.
const ME_REMOTE_DIR = 'C:\\Temp\\MEDeploy';

function installMeWindowsViaAnsible({ ip_address, username, password, cfgRow, osType, logFile }) {
  const filePath = cfgRow.windows_file_path;
  if (!filePath) {
    return Promise.resolve({
      connected: false, error: 'No Windows installer path is configured.', output: '', exitCode: null,
      platform: 'windows', os_type: osType, method: 'ansible',
    });
  }

  // {installer} is resolved here rather than in the playbook, since only this
  // side knows where win_copy will land the file — the same substitution the
  // WinRM/WMI/PsExec transports do against their own remote dir.
  const remotePath = `${ME_REMOTE_DIR}\\${path.basename(filePath)}`;
  let command = (cfgRow.windows_cmd || `& '{installer}' /Silent`)
    .replace(/\{installer\}/g, remotePath);

  // A saved command often hardcodes the path of the installer on THIS server
  // (e.g. /software/Windows/x/Agent.exe), which doesn't exist on the target —
  // point it at the copied file instead.
  const srcVariants = [filePath, filePath.replace(/\\/g, '/'), filePath.replace(/\//g, '\\')];
  for (const s of new Set(srcVariants)) command = command.split(s).join(remotePath);

  // msiexec /i only opens .msi packages; handed an .exe it never completes
  // under /qn. Run the .exe directly instead.
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.exe' && /^\s*(&\s*)?msiexec/i.test(command)) {
    appendLog(logFile, ip_address, 'WARN',
      'Configured command uses msiexec on an .exe installer — running the .exe directly with /silent instead');
    command = `& '${remotePath}' /silent`;
  }

  // Companion files the command refers to (e.g. TRANSFORMS=UEMSAgent.mst) must
  // sit next to the installer on the target — copy any that exist beside the
  // source file.
  const srcDir = path.dirname(filePath);
  const extras = [];
  for (const m of command.matchAll(/([\w.\-]+\.(?:mst|json))/gi)) {
    const candidate = path.join(srcDir, m[1]);
    if (fs.existsSync(candidate) && !extras.includes(candidate)) extras.push(candidate);
  }
  const serverInfo = cfgRow.linux_serverinfo_path;
  if (ext === '.msi' && serverInfo && fs.existsSync(serverInfo) && !extras.includes(serverInfo)) extras.push(serverInfo);

  return installWindowsViaAnsible({
    ip_address, username, password, osType,
    playbookPath: ansible.ME_WINDOWS_PLAYBOOK,
    playbookName: 'me_agent_windows.yml',
    vars: {
      me_source: filePath, me_install_cmd: command, me_extra_sources: extras,
      // the agent registers under a different service name / folder depending on its version
      me_service_names: WINDOWS_CONFIG.serviceNames, me_binary_paths: WINDOWS_CONFIG.binaryPaths,
    },
    command,
    appendLog, logFile, agentLabel: 'ManageEngine Agent',
  });
}

// ── shared: Linux ME agent install ────────────────────────────────────────────
// Hostname guard, tar check, upload+run — used directly by install() below,
// and by reinstall() after a successful uninstall. One place to maintain so
// the two paths can't silently drift apart.
async function performLinuxInstall({ ip_address, port, username, password, osType, cfgRow, logFile }) {
  const binPath  = cfgRow.linux_file_path;
  const infoPath = cfgRow.linux_serverinfo_path;
  const cmd      = cfgRow.linux_cmd || '';

  if (binPath  && !fs.existsSync(binPath))  throw new ApiError(422, `Linux installer not found: ${binPath}`);
  if (infoPath && !fs.existsSync(infoPath)) throw new ApiError(422, `serverinfo.json not found: ${infoPath}`);
  if (!binPath && !cmd.trim())              throw new ApiError(422, 'No Linux installer configured.');

  // The agent registers itself in ManageEngine under the machine's own
  // hostname, so a host left at the RHEL-family default would enroll as
  // localhost.localdomain and collide with every other unnamed host.
  // Read live rather than from os_hostname on the record, because the live
  // value is the one the agent will actually use. -f first: an unnamed box
  // answers "localhost" to a bare hostname but "localhost.localdomain" to
  // the FQDN form. If the probe itself can't connect, it is not treated as
  // a failed check — the install below will report the real error.
  // Represented as skipped (not a failed/error install) — same shape as
  // the skip_if_installed path in install() below, so the UI shows a calm
  // "Skipped" badge with the real reason instead of a misleading
  // "Check output" / exit-code-1 failure for something never attempted.
  appendLog(logFile, ip_address, 'INFO', 'Checking the host has a real hostname before installing...');
  const hostnameProbe = await sshRunCommand({
    host: ip_address, port, username, password,
    command: 'hostname -f 2>/dev/null || hostname',
    timeout: 15000,
  });
  const liveHostname = (hostnameProbe.output || '').trim();
  if (liveHostname.toLowerCase() === 'localhost.localdomain') {
    const reason = `Skipped — this host still reports its hostname as "${liveHostname}". `
      + 'The ME Agent registers under the machine\'s hostname, so it would enroll as '
      + 'localhost.localdomain and collide with every other unnamed host. Give the machine a '
      + 'real hostname, then run this again.';
    appendLog(logFile, ip_address, 'INFO', reason);
    return { skipped: true, reason, platform: 'linux', os_type: osType, hostname_rejected: true };
  }

  if (binPath) {
    const tarCheck = await ensureTarInstalled({ host: ip_address, port, username, password });
    if (/TAR_ALREADY_PRESENT/.test(tarCheck.output || '')) {
      appendLog(logFile, ip_address, 'INFO', 'tar already present');
    } else if (tarCheck.exitCode === 0) {
      appendLog(logFile, ip_address, 'INFO', 'tar was missing — installed it automatically before running the agent installer');
    } else {
      appendLog(logFile, ip_address, 'WARN', `Could not confirm/install tar (${tarCheck.error || tarCheck.output || 'unknown reason'}) — proceeding with install anyway`);
    }
  }

  // Newer UEMS_LinuxAgent.bin builds abort in a session without a terminal ("Non-interactive
  // session detected. Use -c to skip the Device Control Consent prompt"), and an SSH exec has
  // none. The install is only ever started by an admin from Software Status, so -c is added
  // to the installer call unless the saved command already has it.
  let runCmd = cmd;
  if (binPath) {
    const withFlag = addConsentFlag(cmd || DEFAULT_LINUX_INSTALL_CMD, binPath);
    runCmd = withFlag.cmd;
    if (withFlag.added) {
      appendLog(logFile, ip_address, 'INFO', 'Added -c to the installer command so it skips the Device Control Consent prompt (an SSH session has no terminal)');
    }
  }

  let result;
  if (binPath) {
    const files = [{ localPath: binPath, placeholder: 'installer' }];
    if (infoPath) files.unshift({ localPath: infoPath, placeholder: 'serverinfo' });
    result = await sshUploadAndRun({
      host: ip_address, port, username, password, remoteDir: '/tmp', files,
      command: runCmd,
    });
  } else {
    result = await sshRunCommand({ host: ip_address, port, username, password, command: runCmd });
  }
  if (result.exitCode === 0) {
    appendLog(logFile, ip_address, 'SUCCESS', 'Linux deployment completed');
  } else {
    appendLog(logFile, ip_address, 'ERROR', `Linux deployment failed (exit ${result.exitCode ?? 'null'}): ${result.error || ''}`);
    if (/to skip the Device Control Consent/i.test(result.output || '')) {
      appendLog(logFile, ip_address, 'WARN', 'The installer still wants -c but it could not be added automatically (the install command does not visibly run the installer). Add -c after the installer in Install Configuration.');
    }
  }
  result.platform = 'linux';
  result.os_type  = osType;
  result.command  = runCmd;
  return result;
}

// ── shared: Linux ME agent uninstall via OTP ──────────────────────────────────
// ManageEngine's RemoveUEMSAgent.sh prompts interactively for an OTP (the
// admin fetches this from the Endpoint Central console for this specific
// device) rather than taking one as a CLI argument, so it's piped into
// stdin here. The OTP is redacted from the returned/logged command — it's
// a short-lived, single-use code, but no reason to keep it around longer
// than the one command that consumes it.
async function performLinuxUninstall({ ip_address, port, username, password, cfgRow, logFile, otp }) {
  const cmdTemplate = cfgRow.linux_uninstall_cmd || DEFAULT_LINUX_UNINSTALL_CMD;
  const cmd = cmdTemplate.replace(/\{otp\}/g, otp);
  appendLog(logFile, ip_address, 'INFO', 'Uninstalling ManageEngine Agent (OTP-authorized)...');
  // The OTP is a time-based code, so the machine's clock is read on the same connection (no extra
  // round trip while the code ticks down) to explain a rejection instead of just repeating it.
  const sentAt = Date.now();
  const result = await sshRunCommand({
    host: ip_address, port, username, password, command: `${buildClockProbe()}\n${cmd}`, timeout: 60000,
  });
  const { output: rawOutput, clock } = splitClockProbe(result.output);
  result.output = stripAnsi(rawOutput);
  if (result.exitCode === 0) {
    appendLog(logFile, ip_address, 'SUCCESS', 'ManageEngine Agent uninstalled');
  } else {
    appendLog(logFile, ip_address, 'ERROR', `Uninstall failed (exit ${result.exitCode ?? 'null'}): ${result.error || ''}`);
    if (isTotpRejection(result.output)) {
      const hint = totpHint(clock, sentAt);
      result.output += `\n${hint}`;
      appendLog(logFile, ip_address, 'WARN', hint.replace(/\s*\n\s*/g, ' ').trim());
    }
  }
  result.platform = 'linux';
  result.command  = cmdTemplate.replace(/\{otp\}/g, '••••••');
  return result;
}

// ── POST /software-status/install ─────────────────────────────────────────────
async function install(req, res, next) {
  try {

    // A successful install (or an "already installed" skip) is authoritative
    // enough to flip the inventory flag now, instead of waiting for the next
    // Live Check to self-heal it.
    const reply = async (r) => {
      try {
        const ok = r && !r.hostname_rejected && !r.unsupported_os
          && ((r.skipped && /already installed/i.test(r.reason || '')) || (r.connected && r.exitCode === 0));
        if (ok && vm.hasMeCol && !vm.meInstalled) {
          await db.query(`UPDATE ${vm.table} SET manage_engine_installed = true, updated_at = NOW() WHERE id = $1`, [vm.id]);
          await audit.log({
            user: req.user, action: 'UPDATE', entityType: vm.table, entityId: vm.id,
            details: { reason: 'me_agent_install_success', field: 'manage_engine_installed', ip_address, from: false, to: true },
            ipAddress: req.ip,
          });
          r.corrected = { field: 'manage_engine_installed', from: false, to: true };
        }
      } catch { /* never fail the install response over the flag sync */ }
      return res.json(r);
    };
    const {
      ip_address, source, port = 22,
      windows_method_override,          // 'ssh' | 'ssh_bash' | 'winrm' | 'psexec' | 'auto' | undefined
    } = req.body;
    if (!ip_address || !source) throw new ApiError(400, 'ip_address and source are required');

    // Credentials always come from the asset record — no manual overrides.
    const vm = await resolveVm(ip_address, source);
    const { username, password, osType, location } = vm;

    if (!username) return res.json({ needs_credentials: true, has_username: false, has_password: false, os_type: osType });
    if (!password) return res.json({ needs_credentials: true, has_username: true, prefill_username: username, has_password: false, os_type: osType });

    // Load config — the VM's location override (if any) merged over the default
    const { rows: cfg } = await db.query(
      `SELECT linux_file_path, linux_serverinfo_path, linux_cmd, linux_uninstall_cmd,
              windows_method, windows_file_path, windows_cmd,
              windows_psexec_path, windows_winrm_port, windows_smb_port,
              skip_if_installed, log_file_path
         FROM software_install_config WHERE id = 1`,
    );
    const locCfg    = await getLocationConfigRow(location);
    const cfgRow    = mergeLocationConfig(cfg[0] || {}, locCfg);
    const win       = isWindows(osType);
    const remoteDir = win ? 'C:/Windows/Temp' : '/tmp';
    const logFile   = cfgRow.log_file_path || null;
    if (locCfg) appendLog(logFile, ip_address, 'INFO', `Using "${location}" location installer configuration`);

    // Skip if agent already installed
    if (cfgRow.skip_if_installed) {
      appendLog(logFile, ip_address, 'INFO', 'Checking whether agent is already installed...');
      try {
        // Same check Live Check runs — an SSH-only check can't connect to a
        // host with no SSH server, so it could never confirm an existing
        // agent and the skip silently never happened.
        const vResult = isWindows(osType)
          ? await meAgentCheckWindows({ ip_address, port, username, password, osType, location })
          : await sshVerify({ host: ip_address, port, username, password, osType, timeout: 14000 });
        if (vResult.connected && vResult.installed) {
          appendLog(logFile, ip_address, 'INFO', 'Agent already installed. Skipping deployment.');
          return reply({ skipped: true, reason: 'Agent already installed', platform: win ? 'windows' : 'linux', os_type: osType });
        }
      } catch {}
    }

    // ── Windows ────────────────────────────────────────────────────────────────
    if (win) {
      const filePath = cfgRow.windows_file_path;
      if (filePath && !fs.existsSync(filePath)) {
        throw new ApiError(422, `Installer not found on server: ${filePath}`);
      }

      // Kept here rather than in windowsInstallFallback.js's AUTO_ORDER —
      // that chain is shared with Nessus Agent Status, which runs a different
      // playbook, so each page owns where Ansible sits in its own ordering.
      // Ansible (WinRM, port 5985) is the default. SSH on port 22 is only used when it is picked
      // explicitly or as the last step of Auto -- most Windows hosts have no SSH server at all.
      const selectedMethod = windows_method_override || cfgRow.windows_method || 'ansible';
      let ansibleAttempt = null;
      if (selectedMethod === 'ansible' || selectedMethod === 'auto') {
        const r = await installMeWindowsViaAnsible({ ip_address, username, password, cfgRow, osType, logFile });
        if (selectedMethod === 'ansible') return reply(r);
        if (r.connected && r.exitCode === 0) return reply({ ...r, succeeded_method: 'ansible' });
        ansibleAttempt = r;
        appendLog(logFile, ip_address, 'INFO',
          `Auto mode: Ansible did not succeed (${r.error || `exit ${r.exitCode}`}) — falling back to WinRM → WMI → PsExec → SSH`);
      }

      const result = await installWindowsWithFallback({
        ip_address, port, username, password, cfgRow, remoteDir, osType,
        windows_method_override: selectedMethod, appendLog, logFile, agentLabel: 'ManageEngine Agent',
      });
      return reply(ansibleAttempt ? mergeAnsibleAttempt(result, ansibleAttempt) : result);
    }

    // ── Linux ──────────────────────────────────────────────────────────────────
    const result = await performLinuxInstall({ ip_address, port, username, password, osType, cfgRow, logFile });
    await reply(result);
  } catch (e) { next(e); }
}

// ── POST /software-status/reinstall ───────────────────────────────────────────
// OTP-authorized uninstall (admin fetches the OTP from the Endpoint Central
// console for this device), then — only if that uninstall actually
// succeeded — a normal install, reusing the exact same performLinuxInstall
// path as a fresh deploy. A failed/unreachable uninstall stops here rather
// than attempting to install on top of a host in an unknown state.
// Linux only for now — ManageEngine's Windows uninstaller isn't wired up.
async function reinstall(req, res, next) {
  try {
    const { ip_address, source, port = 22, otp } = req.body;
    if (!ip_address || !source) throw new ApiError(400, 'ip_address and source are required');
    const { username, password, osType, location } = await resolveVm(ip_address, source);
    if (!username) return res.json({ needs_credentials: true, has_username: false, has_password: false, os_type: osType });
    if (!password) return res.json({ needs_credentials: true, has_username: true, prefill_username: username, has_password: false, os_type: osType });

    // Both platforms need the uninstall OTP from the Endpoint Central console.
    if (!otp || !String(otp).trim()) throw new ApiError(400, 'otp is required');

    const { rows: cfg } = await db.query(
      `SELECT linux_file_path, linux_serverinfo_path, linux_cmd, linux_uninstall_cmd,
              windows_file_path, windows_cmd, log_file_path
         FROM software_install_config WHERE id = 1`,
    );
    const locCfg  = await getLocationConfigRow(location);
    const cfgRow  = mergeLocationConfig(cfg[0] || {}, locCfg);
    const logFile = cfgRow.log_file_path || null;
    if (locCfg) appendLog(logFile, ip_address, 'INFO', `Using "${location}" location installer configuration`);

    if (isWindows(osType)) {
      appendLog(logFile, ip_address, 'INFO', 'Uninstalling ManageEngine Agent (Windows)...');
      const uninstallResult = await installWindowsViaAnsible({
        ip_address, username, password, osType,
        playbookPath: ansible.ME_UNINSTALL_WINDOWS_PLAYBOOK,
        playbookName: 'me_agent_uninstall_windows.yml',
        vars: {
          me_uninstall_otp: String(otp).trim(), me_uninstall_template: WINDOWS_UNINSTALL_TEMPLATE, me_uninstall_exe_template: WINDOWS_UNINSTALL_EXE_TEMPLATE,
          me_service_names: WINDOWS_CONFIG.serviceNames, me_binary_paths: WINDOWS_CONFIG.binaryPaths,
        },
        command: WINDOWS_UNINSTALL_TEMPLATE.replace(/\{otp\}/g, '••••••'),
        appendLog, logFile, agentLabel: 'ManageEngine Agent uninstall',
      });
      await audit.log({
        user: req.user, action: 'UPDATE', entityType: 'manage_engine_reinstall', entityId: ip_address,
        details: { ip_address, step: 'uninstall', exitCode: uninstallResult.exitCode, connected: uninstallResult.connected },
        ipAddress: req.ip,
      });
      if (!uninstallResult.connected || uninstallResult.exitCode !== 0) {
        return res.json({ uninstall: uninstallResult, install: null });
      }
      const installResult = await installMeWindowsViaAnsible({ ip_address, username, password, cfgRow, osType, logFile });
      await audit.log({
        user: req.user, action: 'UPDATE', entityType: 'manage_engine_reinstall', entityId: ip_address,
        details: { ip_address, step: 'install', exitCode: installResult.exitCode, connected: installResult.connected },
        ipAddress: req.ip,
      });
      return res.json({ uninstall: uninstallResult, install: installResult });
    }

    const cleanOtp = normalizeOtp(otp);
    if (!cleanOtp) throw new ApiError(400, 'The OTP may only contain letters, digits, "-" and "_" — copy it again from the Endpoint Central console.');
    const uninstallResult = await performLinuxUninstall({
      ip_address, port, username, password, cfgRow, logFile, otp: cleanOtp,
    });

    await audit.log({
      user: req.user, action: 'UPDATE', entityType: 'manage_engine_reinstall', entityId: ip_address,
      details: { ip_address, step: 'uninstall', exitCode: uninstallResult.exitCode, connected: uninstallResult.connected },
      ipAddress: req.ip,
    });

    if (!uninstallResult.connected || uninstallResult.exitCode !== 0) {
      // Don't attempt an install on top of an uninstall that didn't clearly
      // succeed — the agent could be left in a half-removed, unknown state.
      return res.json({ uninstall: uninstallResult, install: null });
    }

    const installResult = await performLinuxInstall({ ip_address, port, username, password, osType, cfgRow, logFile });

    await audit.log({
      user: req.user, action: 'UPDATE', entityType: 'manage_engine_reinstall', entityId: ip_address,
      details: {
        ip_address, step: 'install',
        exitCode: installResult.exitCode, connected: installResult.connected, skipped: !!installResult.skipped,
      },
      ipAddress: req.ip,
    });

    res.json({ uninstall: uninstallResult, install: installResult });
  } catch (e) { next(e); }
}

// ── GET /software-status/install-log ─────────────────────────────────────────
async function getInstallLog(req, res, next) {
  try {
    const { rows } = await db.query(`SELECT log_file_path FROM software_install_config WHERE id = 1`);
    const logFilePath = rows[0]?.log_file_path;
    if (!logFilePath) return res.json({ lines: [], log_file_path: null });
    if (!fs.existsSync(logFilePath)) return res.json({ lines: [], log_file_path: logFilePath, missing: true });
    const content = fs.readFileSync(logFilePath, 'utf8');
    const lines   = content.split('\n').filter(Boolean);
    res.json({ lines, log_file_path: logFilePath });
  } catch (e) { next(e); }
}

// ── DELETE /software-status/install-log ──────────────────────────────────────
async function clearInstallLog(req, res, next) {
  try {
    const { rows } = await db.query(`SELECT log_file_path FROM software_install_config WHERE id = 1`);
    const logFilePath = rows[0]?.log_file_path;
    if (!logFilePath) throw new ApiError(400, 'No log file configured');
    if (fs.existsSync(logFilePath)) fs.writeFileSync(logFilePath, '', 'utf8');
    res.json({ cleared: true });
  } catch (e) { next(e); }
}

// ── Async install jobs ────────────────────────────────────────────────────────
// An install can run for minutes (copy + silent install + service wait), longer
// than any gateway in front of the app will hold one HTTP request open — the
// browser got a 504 while the playbook was still running. POST
// /install-async runs the same install() in the background and returns a job id
// immediately; the UI polls GET /install-status/:id. Held in memory only: the
// result is just for the UI that started it, and the install log file remains
// the durable record. Finished jobs are dropped after an hour.
const installJobs = new Map();
const JOB_TTL_MS = 60 * 60 * 1000;

function pruneInstallJobs() {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, j] of installJobs) if (j.finishedAt && j.finishedAt < cutoff) installJobs.delete(id);
}

async function installAsync(req, res, next) {
  try {
    pruneInstallJobs();
    const { ip_address, source } = req.body || {};
    if (!ip_address || !source) throw new ApiError(400, 'ip_address and source are required');

    // One install per host at a time — a second click would otherwise start a
    // second playbook against the same machine.
    for (const [id, j] of installJobs) {
      if (!j.finishedAt && j.ip_address === ip_address && j.source === source) {
        return res.status(202).json({ job_id: id, already_running: true });
      }
    }

    const jobId = crypto.randomUUID();
    const job = { ip_address, source, userId: req.user?.id, startedAt: Date.now(), finishedAt: null, result: null };
    installJobs.set(jobId, job);

    const finish = (result) => { job.result = result; job.finishedAt = Date.now(); };
    // install() answers through res.json / next(err); capture both.
    const capture = { json: finish, status() { return capture; } };
    install(req, capture, (e) => finish({
      connected: false, error: e?.message || 'Install failed', output: '', exitCode: null,
    })).catch((e) => finish({ connected: false, error: e?.message || 'Install failed', output: '', exitCode: null }));

    res.status(202).json({ job_id: jobId });
  } catch (e) { next(e); }
}

// ── POST /software-status/reinstall-async ─────────────────────────────────────
// Same background-job pattern for Reinstall (uninstall + install), which on
// Windows runs far longer than a gateway keeps one request open. Polled with the
// same GET /install-status/:id; the result is reinstall()'s { uninstall, install }.
async function reinstallAsync(req, res, next) {
  try {
    pruneInstallJobs();
    const { ip_address, source, otp } = req.body || {};
    if (!ip_address || !source) throw new ApiError(400, 'ip_address and source are required');
    if (!otp || !String(otp).trim()) throw new ApiError(400, 'otp is required');

    for (const [id, j] of installJobs) {
      if (!j.finishedAt && j.ip_address === ip_address && j.source === source) {
        return res.status(202).json({ job_id: id, already_running: true });
      }
    }

    const jobId = crypto.randomUUID();
    const job = { ip_address, source, userId: req.user?.id, startedAt: Date.now(), finishedAt: null, result: null };
    installJobs.set(jobId, job);

    const finish = (result) => { job.result = result; job.finishedAt = Date.now(); };
    const fail = (e) => finish({
      uninstall: { connected: false, error: e?.message || 'Reinstall failed', output: '', exitCode: null }, install: null,
    });
    const capture = { json: finish, status() { return capture; } };
    reinstall(req, capture, fail).catch(fail);

    res.status(202).json({ job_id: jobId });
  } catch (e) { next(e); }
}

// ── GET /software-status/install-status/:id ───────────────────────────────────
function installStatus(req, res) {
  const job = installJobs.get(req.params.id);
  if (!job || job.userId !== req.user?.id) throw new ApiError(404, 'Install job not found (it may have expired)');
  if (!job.finishedAt) return res.json({ state: 'running', elapsed_ms: Date.now() - job.startedAt });
  res.json({ state: 'done', result: job.result });
}

module.exports = {
  installAsync, reinstallAsync, installStatus,
  get, verify, getInstallConfig, saveInstallConfig, install, reinstall, getInstallLog, clearInstallLog,
  getInstallConfigLocations, deleteLocationConfig, uploadInstallerFile,
};
