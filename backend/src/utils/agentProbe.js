/**
 * agentProbe.js
 * -------------
 * "Is this Windows agent's service present/running, and is its binary on disk?" for an
 * agent that can be installed under more than one name.
 *
 * ManageEngine changed the Windows agent between versions: the original registers as
 * the service "ManageEngine UEMS - Agent" (…\UEMS_Agent\bin\dcagentservice.exe), the
 * newer one as "ManageEngine Unified Endpoint Security - Agent" (display name
 * "ManageEngine - Device Control Service", …\UEMS_Agent\DeviceControl\bin\ues*.exe). A
 * host has one or the other, so the check looks for every known name and reports the one
 * that is there.
 *
 * Shared by the three verify transports (Ansible, WinRM/pwsh, SSH) so they pick the same
 * answer. A config lists its candidates in `serviceNames` / `binaryPaths`; one that only
 * has `serviceName` / `binaryPath` (Nessus) is treated as a single candidate, so its
 * behaviour is unchanged.
 */

const namesOf = (cfg) => {
  const list = Array.isArray(cfg.serviceNames) && cfg.serviceNames.length ? cfg.serviceNames : [cfg.serviceName];
  return list.filter(Boolean);
};

const pathsOf = (cfg) => {
  const list = Array.isArray(cfg.binaryPaths) && cfg.binaryPaths.length ? cfg.binaryPaths : [cfg.binaryPath];
  return list.filter(Boolean);
};

const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;

/**
 * PowerShell that prints one line per candidate, then `sep`, then one line per path:
 *   SVC::<service name>::<Running|Stopped|…|NOT_FOUND>
 *   <sep>
 *   BIN::<path>::<True|False>
 * Paths go through Test-Path -Path, so a wildcard (the newer agent's executable name
 * is not fixed) works as well as a literal path.
 */
function buildProbeScript(cfg, sep) {
  const names = namesOf(cfg).map(psq).join(',');
  const paths = pathsOf(cfg).map(psq).join(',');
  return [
    `foreach ($n in @(${names})) { $s = Get-Service -Name $n -ErrorAction SilentlyContinue; if ($s) { 'SVC::' + $n + '::' + $s.Status } else { 'SVC::' + $n + '::NOT_FOUND' } }`,
    `'${sep}'`,
    `foreach ($p in @(${paths})) { if (Test-Path -Path $p) { 'BIN::' + $p + '::True' } else { 'BIN::' + $p + '::False' } }`,
  ].join('; ');
}

// Windows' own state names (Get-Service) -> the vocabulary the status pages use.
const PS_STATES = {
  running: 'running',
  stopped: 'stopped',
  paused: 'paused',
  startpending: 'activating',
  stoppending: 'stopping',
  continuepending: 'activating',
  pausepending: 'stopping',
  not_found: 'not_found',
};

// A running candidate wins, then any that exists; otherwise the agent is not there.
function pickService(cands) {
  const found = cands.filter((c) => c.status !== 'not_found');
  return found.find((c) => c.status === 'running') || found[0] || null;
}

/**
 * Collapse the per-candidate results into what the verify functions return.
 * @param cfg       the agent config (for the candidate lists)
 * @param svcCands  [{ name, raw, status }]  status already normalised
 * @param binCands  [{ path, exists }]
 */
function summarize(cfg, svcCands, binCands) {
  const names = namesOf(cfg);
  const paths = pathsOf(cfg);
  const svc = pickService(svcCands);
  const bin = binCands.find((c) => c.exists) || null;
  // No lines parsed at all means the output was unusable, which is not the same as "absent".
  const status = svcCands.length ? (svc ? svc.status : 'not_found') : 'unknown';
  return {
    service: {
      status,
      output: svc ? svc.raw : (svcCands.length ? 'NOT_FOUND' : ''),
      name: svc ? svc.name : names[0],
      checked: names,
    },
    file: { exists: !!bin, path: bin ? bin.path : paths[0], checked: paths },
    installed: status === 'running' || !!bin,
  };
}

/** Parse the output of buildProbeScript (already split at the separator). */
function parseProbeOutput(svcPart, binPart, cfg) {
  const svcCands = [];
  for (const m of String(svcPart).matchAll(/^SVC::(.+)::(\S+)\s*$/gm)) {
    svcCands.push({ name: m[1], raw: m[2], status: PS_STATES[m[2].toLowerCase()] || 'unknown' });
  }
  const binCands = [];
  for (const m of String(binPart).matchAll(/^BIN::(.+)::(True|False)\s*$/gim)) {
    binCands.push({ path: m[1], exists: /^true$/i.test(m[2]) });
  }
  return summarize(cfg, svcCands, binCands);
}

module.exports = { namesOf, pathsOf, buildProbeScript, parseProbeOutput, summarize, pickService };
