const { Client } = require('ssh2');
const path = require('path');
const fs   = require('fs');
const { winrmInstall } = require('./winInstall');

// ── OS-specific constants ─────────────────────────────────────────────────────
const LINUX_CONFIG = {
  platform:    'linux',
  serviceName: 'dcservice.service',
  binaryPath:  '/usr/local/manageengine/uems_agent/bin/dcservice',
};

const WINDOWS_CONFIG = {
  platform:    'windows',
  serviceName: 'ManageEngine UEMS - Agent',
  binaryPath:  'C:\\Program Files (x86)\\ManageEngine\\UEMS_Agent\\bin\\dcagentservice.exe',
};

const NESSUS_LINUX_CONFIG = {
  platform:    'linux',
  serviceName: 'nessusagent',
  binaryPath:  '/opt/nessus_agent/sbin/nessus-service',
};

const NESSUS_WINDOWS_CONFIG = {
  platform:    'windows',
  serviceName: 'Tenable Nessus Agent',
  binaryPath:  'C:\\Program Files\\Tenable\\Nessus Agent\\nessus-service.exe',
};

const SEP = '---SEP---';

// Many hosts (PAM-based sshd with PasswordAuthentication off, hardened
// images) only accept the password via keyboard-interactive, which ssh2 does
// not attempt unless tryKeyboard is set — surfacing as "All configured
// authentication methods failed" even though `ssh user@host` works by hand.
function connectWithPassword(conn, opts) {
  conn.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
    finish(prompts.map(() => opts.password));
  });
  conn.connect({ ...opts, tryKeyboard: true });
}


function isWindows(osType) {
  return /windows/i.test(osType || '');
}

function getConfig(osType) {
  return isWindows(osType) ? WINDOWS_CONFIG : LINUX_CONFIG;
}

function getNessusConfig(osType) {
  return isWindows(osType) ? NESSUS_WINDOWS_CONFIG : NESSUS_LINUX_CONFIG;
}

// ── Command builders ─────────────────────────────────────────────────────────
function buildLinuxCmdFor({ serviceName, binaryPath } = LINUX_CONFIG) {
  return [
    `systemctl status ${serviceName} 2>&1 | head -40`,
    `echo "${SEP}"`,
    `test -f ${binaryPath} && echo "FILE_EXISTS" || echo "FILE_NOT_FOUND"`,
  ].join(' ; ');
}

function buildWindowsCmdFor({ serviceName, binaryPath } = WINDOWS_CONFIG) {
  const script = [
    `$svc = Get-Service '${serviceName}' -ErrorAction SilentlyContinue`,
    `if ($svc) { $svc.Status.ToString() } else { 'NOT_FOUND' }`,
    `'${SEP}'`,
    `if (Test-Path '${binaryPath}') { 'FILE_EXISTS' } else { 'FILE_NOT_FOUND' }`,
  ].join('; ');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return `powershell -NoProfile -EncodedCommand ${encoded}`;
}

// Keep old names as aliases for backward compat
const buildLinuxCmd   = () => buildLinuxCmdFor(LINUX_CONFIG);
const buildWindowsCmd = () => buildWindowsCmdFor(WINDOWS_CONFIG);

// ── Output parsers ────────────────────────────────────────────────────────────
function parseLinuxService(raw) {
  if (/active \(running\)/i.test(raw))                                  return 'running';
  if (/active \(exited\)/i.test(raw))                                   return 'exited';
  if (/inactive \(dead\)/i.test(raw))                                   return 'inactive';
  if (/activating/i.test(raw))                                          return 'activating';
  if (/failed/i.test(raw))                                              return 'failed';
  if (/could not be found|no such unit|not.found/i.test(raw))           return 'not_found';
  return 'unknown';
}

function parseWindowsService(raw) {
  const t = raw.trim();
  if (/^Running$/im.test(t))                                            return 'running';
  if (/^Stopped$/im.test(t))                                            return 'stopped';
  if (/^Paused$/im.test(t))                                             return 'paused';
  if (/^StartPending$/im.test(t))                                       return 'activating';
  if (/^StopPending$/im.test(t))                                        return 'stopping';
  if (/^NOT_FOUND$/im.test(t))                                          return 'not_found';
  return 'unknown';
}

// ── Main verify function ──────────────────────────────────────────────────────
/**
 * @param {{ host, port?, username, password, osType?, timeout?, cfgOverride? }} opts
 * cfgOverride: { linuxConfig, windowsConfig } — pass Nessus/custom service configs
 */
function sshVerify({ host, port = 22, username, password, osType = '', timeout = 14000, cfgOverride }) {
  const baseCfg = cfgOverride
    ? (isWindows(osType) ? cfgOverride.windowsConfig : cfgOverride.linuxConfig)
    : getConfig(osType);
  const cfg  = baseCfg;
  const cmd  = cfg.platform === 'windows' ? buildWindowsCmdFor(cfg) : buildLinuxCmdFor(cfg);
  const parseService = cfg.platform === 'windows' ? parseWindowsService : parseLinuxService;

  return new Promise((resolve) => {
    const conn = new Client();
    let settled = false;

    const done = (result) => {
      if (settled) return;
      settled = true;
      try { conn.end(); } catch {}
      resolve({ ...result, platform: cfg.platform });
    };

    const timer = setTimeout(() => {
      try { conn.destroy(); } catch {}
      done({ connected: false, error: `Connection timed out after ${timeout / 1000}s`, service: null, file: null });
    }, timeout + 2000);

    conn.on('ready', () => {
      conn.exec(cmd, (err, stream) => {
        if (err) {
          clearTimeout(timer);
          return done({ connected: true, error: `exec failed: ${err.message}`, service: null, file: null });
        }

        let raw = '';
        stream.on('data', chunk => { raw += chunk; });
        stream.stderr.on('data', chunk => { raw += chunk; });

        stream.on('close', () => {
          clearTimeout(timer);

          const sepIdx = raw.indexOf(SEP);
          if (sepIdx < 0) {
            // The SSH session connected and the exec channel opened, but our
            // command's own output markers never came back — almost always
            // because the account is locked to a restricted shell (e.g.
            // OpenSSH "ForceCommand internal-sftp" limits the session to
            // SFTP only), so the diagnostic command never actually ran.
            // Reporting "Unknown"/"Not Found" here would read as "checked
            // and the agent is missing", which isn't what happened.
            const restricted = {
              connected: true,
              error: null,
              restricted_shell: true,
              restricted_reason: raw.trim() || 'No output — the account may be restricted to a non-interactive shell.',
              service: null,
            };

            // An SFTP-only account still can't run systemctl, but it can
            // still stat a path — so the binary half of the check is
            // answerable even here. Worth doing: it's the difference between
            // "we learned nothing" and "the agent is definitely present".
            const sftpTimer = setTimeout(
              () => done({ ...restricted, file: null, installed: null }),
              Math.min(timeout, 10000),
            );
            return conn.sftp((sftpErr, sftp) => {
              if (sftpErr) {
                clearTimeout(sftpTimer);
                return done({ ...restricted, file: null, installed: null });
              }
              sftp.stat(cfg.binaryPath, (statErr, stats) => {
                clearTimeout(sftpTimer);
                const exists = !statErr && !!stats;
                done({
                  ...restricted,
                  file: { exists, path: cfg.binaryPath },
                  // Finding it proves the agent is there. NOT finding it
                  // proves nothing: internal-sftp is usually paired with
                  // ChrootDirectory, so an absolute path can be absent from
                  // this account's view while present on the host. Hence
                  // null rather than false.
                  installed: exists ? true : null,
                });
              });
            });
          }

          const svcRaw   = raw.slice(0, sepIdx).trim();
          const fileRaw  = raw.slice(sepIdx + SEP.length).trim();

          const serviceStatus = parseService(svcRaw);
          const fileExists    = fileRaw.includes('FILE_EXISTS');

          done({
            connected: true,
            error: null,
            service: { status: serviceStatus, output: svcRaw, name: cfg.serviceName },
            file:    { exists: fileExists, path: cfg.binaryPath },
            installed: serviceStatus === 'running' || fileExists,
          });
        });
      });
    });

    conn.on('error', (err) => {
      clearTimeout(timer);
      done({ connected: false, error: err.message, service: null, file: null });
    });

    try {
      connectWithPassword(conn, { host, port: Number(port), username, password, readyTimeout: timeout });
    } catch (e) {
      clearTimeout(timer);
      done({ connected: false, error: e.message, service: null, file: null });
    }
  });
}

/**
 * SSH into a host and run an arbitrary command (used for remote installation).
 * @param {{ host, port?, username, password, command, timeout?, stdin? }} opts
 *   stdin — optional text written to the command's standard input, then closed
 *   (answers an installer's y/n prompt). Ignored by commands that don't read it.
 * @returns Promise<{ connected, error, output, exitCode }>
 */
function sshRunCommand({ host, port = 22, username, password, command, timeout = 300000, stdin }) {
  return new Promise((resolve) => {
    const conn = new Client();
    let settled = false;

    const done = (result) => {
      if (settled) return;
      settled = true;
      try { conn.end(); } catch {}
      resolve(result);
    };

    const timer = setTimeout(() => {
      try { conn.destroy(); } catch {}
      done({ connected: false, error: `Install timed out after ${Math.round(timeout / 60000)} min`, output: '', exitCode: null });
    }, timeout + 5000);

    conn.on('ready', () => {
      conn.exec(command, (err, stream) => {
        if (err) {
          clearTimeout(timer);
          return done({ connected: true, error: `exec failed: ${err.message}`, output: '', exitCode: null });
        }
        let output = '';
        if (stdin != null) stream.end(stdin);
        stream.on('data', chunk => { output += chunk; });
        stream.stderr.on('data', chunk => { output += chunk; });
        stream.on('close', (code) => {
          clearTimeout(timer);
          done({ connected: true, error: null, output, exitCode: code });
        });
      });
    });

    conn.on('error', (err) => {
      clearTimeout(timer);
      done({ connected: false, error: err.message, output: '', exitCode: null });
    });

    try {
      connectWithPassword(conn, { host, port: Number(port), username, password, readyTimeout: 15000 });
    } catch (e) {
      clearTimeout(timer);
      done({ connected: false, error: e.message, output: '', exitCode: null });
    }
  });
}

/**
 * Upload one or more local files to the remote VM via SFTP, then run a command.
 *
 * @param {{
 *   host, port?, username, password, remoteDir, command, timeout?, stdin?,
 *   files: Array<{ localPath: string, placeholder: string }>
 * }} opts
 *   stdin — optional text written to the command's standard input, then closed.
 *
 * Each file's remote path replaces `{placeholder}` in the command string.
 * Files are uploaded sequentially; the first failure aborts the rest.
 *
 * @returns Promise<{ connected, error, output, exitCode }>
 */
function sshUploadAndRun({ host, port = 22, username, password, files, remoteDir, command, timeout = 300000, stdin }) {
  return new Promise((resolve) => {
    const conn = new Client();
    let settled = false;
    let output  = '';

    const done = (result) => {
      if (settled) return;
      settled = true;
      try { conn.end(); } catch {}
      resolve(result);
    };

    const timer = setTimeout(() => {
      try { conn.destroy(); } catch {}
      done({ connected: false, error: `Timed out after ${Math.round(timeout / 60000)} min`, output, exitCode: null });
    }, timeout + 5000);

    conn.on('ready', () => {
      conn.sftp((err, sftp) => {
        if (err) {
          clearTimeout(timer);
          return done({ connected: true, error: `SFTP init failed: ${err.message}`, output, exitCode: null });
        }

        const baseDir = remoteDir.replace(/[/\\]+$/, '');

        // Upload files sequentially, collecting remote paths keyed by placeholder
        const remotePaths = {};

        const uploadNext = (idx) => {
          if (idx >= files.length) {
            // All uploads done — substitute placeholders and exec
            sftp.end();
            let cmd = command;
            for (const [ph, rp] of Object.entries(remotePaths)) {
              cmd = cmd.replace(new RegExp(`\\{${ph}\\}`, 'g'), rp);
            }
            // Run from the upload directory so commands that reference the
            // uploaded files by bare filename (without {placeholder}) work.
            if (baseDir.startsWith('/')) {
              cmd = `cd ${baseDir} && ${cmd}`;
            }
            output += `\n[EXEC] ${cmd}\n\n`;

            conn.exec(cmd, (execErr, stream) => {
              if (execErr) {
                clearTimeout(timer);
                return done({ connected: true, error: `exec failed: ${execErr.message}`, output, exitCode: null });
              }
              if (stdin != null) stream.end(stdin);
              stream.on('data', chunk => { output += chunk; });
              stream.stderr.on('data', chunk => { output += chunk; });
              stream.on('close', (code) => {
                clearTimeout(timer);
                done({ connected: true, error: null, output, exitCode: code });
              });
            });
            return;
          }

          const { localPath, placeholder } = files[idx];
          const filename   = path.basename(localPath);
          const remotePath = `${baseDir}/${filename}`;
          output += `[SFTP] Uploading ${localPath} → ${remotePath}\n`;

          sftp.fastPut(localPath, remotePath, {}, (uploadErr) => {
            if (uploadErr) {
              sftp.end();
              clearTimeout(timer);
              return done({ connected: true, error: `Upload failed (${filename}): ${uploadErr.message}`, output, exitCode: null });
            }
            output += `[SFTP] ${filename} uploaded ✓\n`;
            remotePaths[placeholder] = remotePath;
            uploadNext(idx + 1);
          });
        };

        uploadNext(0);
      });
    });

    conn.on('error', (err) => {
      clearTimeout(timer);
      done({ connected: false, error: err.message, output, exitCode: null });
    });

    try {
      connectWithPassword(conn, { host, port: Number(port), username, password, readyTimeout: 15000 });
    } catch (e) {
      clearTimeout(timer);
      done({ connected: false, error: e.message, output, exitCode: null });
    }
  });
}

// Checks the ManageEngine service + binary over WinRM instead of SSH — most
// Windows hosts don't run an SSH server, so sshVerify alone would report
// "Unreachable" for a perfectly healthy, pingable Windows machine (it was
// only ever testing whether SSH specifically was open, not the host itself).
// Shared by Software Status and Test Deploy's Verify.
async function winrmVerify({ host, username, password, port, cfg = WINDOWS_CONFIG }) {
  const svcName = cfg.serviceName.replace(/'/g, "''");
  const binPath = cfg.binaryPath.replace(/'/g, "''");
  const script = [
    `$svc = Get-Service '${svcName}' -ErrorAction SilentlyContinue`,
    `if ($svc) { Write-Output $svc.Status.ToString() } else { Write-Output 'NOT_FOUND' }`,
    `Write-Output '${SEP}'`,
    `if (Test-Path '${binPath}') { Write-Output 'FILE_EXISTS' } else { Write-Output 'FILE_NOT_FOUND' }`,
  ].join('; ');

  const r = await winrmInstall({ host, username, password, port: port || 5985, command: script, timeout: 15000 });
  if (!r.connected) {
    return { connected: false, error: r.error, service: null, file: null, platform: 'windows' };
  }

  const raw     = r.output || '';
  const sepIdx  = raw.indexOf(SEP);
  const svcRaw  = (sepIdx >= 0 ? raw.slice(0, sepIdx) : raw).trim();
  const fileRaw = (sepIdx >= 0 ? raw.slice(sepIdx + SEP.length) : '').trim();
  const serviceStatus = parseWindowsService(svcRaw);
  const fileExists    = fileRaw.includes('FILE_EXISTS');

  return {
    connected: true,
    error: null,
    service: { status: serviceStatus, output: svcRaw, name: cfg.serviceName },
    file:    { exists: fileExists, path: cfg.binaryPath },
    installed: serviceStatus === 'running' || fileExists,
    platform: 'windows',
  };
}

module.exports = {
  sshVerify, sshRunCommand, sshUploadAndRun, winrmVerify,
  getConfig, getNessusConfig, isWindows,
  LINUX_CONFIG, WINDOWS_CONFIG, NESSUS_LINUX_CONFIG, NESSUS_WINDOWS_CONFIG,
  buildLinuxCmdFor, parseLinuxService,
  buildWindowsCmdFor, parseWindowsService, SEP,
};
