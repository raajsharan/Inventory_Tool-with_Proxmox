const fs = require('fs');
const ansible = require('./ansibleRunner');
const { namesOf, pathsOf, summarize } = require('./agentProbe');

// win_service_info reports Ansible's own state vocabulary; the rest of the app
// (parseWindowsService, the status chips in both status pages) uses these.
const STATE_MAP = {
  started: 'running',
  running: 'running',
  stopped: 'stopped',
  paused: 'paused',
  starting: 'activating',
  start_pending: 'activating',
  stopping: 'stopping',
  stop_pending: 'stopping',
  not_found: 'not_found',
};

/**
 * Turn the playbook's AGENTSVC::<i>::<state> / AGENTBIN::<i>::<bool> marker lines
 * into the verify result. Exported for tests.
 *
 * @param {string} output  the ansible-playbook run log
 * @param {{ serviceNames?, serviceName?, binaryPaths?, binaryPath? }} cfg  the candidates that were sent
 * @returns the verify result, or null when the run printed no service markers at all
 */
function parseAnsibleProbe(output, cfg) {
  const names = namesOf(cfg);
  const paths = pathsOf(cfg);

  const rawSvc = new Map();
  for (const m of output.matchAll(/AGENTSVC::(\d+)::(\w+)/g)) rawSvc.set(Number(m[1]), m[2]);
  const rawBin = new Map();
  for (const m of output.matchAll(/AGENTBIN::(\d+)::(\w+)/g)) rawBin.set(Number(m[1]), m[2]);
  if (!rawSvc.size) return null;

  const svcCands = names
    .map((name, i) => (rawSvc.has(i)
      ? { name, raw: rawSvc.get(i), status: STATE_MAP[rawSvc.get(i).toLowerCase()] || 'unknown' }
      : null))
    .filter(Boolean);
  const binCands = paths
    .map((path, i) => (rawBin.has(i) ? { path, exists: /^true$/i.test(rawBin.get(i)) } : null))
    .filter(Boolean);

  return { connected: true, error: null, ...summarize(cfg, svcCands, binCands), platform: 'windows' };
}

/**
 * Checks a Windows agent's service + binary over Ansible (pywinrm), returning
 * the same shape winrmVerify() does so the two are interchangeable:
 *   { connected, error, service: {status, output, name, checked}, file: {exists, path, checked},
 *     installed, platform: 'windows' }
 *
 * Shared by Nessus Agent Status and Software Status, which differ only in
 * which service names and binary paths they look for. Pass `serviceNames` /
 * `binaryPaths` when an agent can be installed under more than one name (the
 * ManageEngine Windows agent can), or a single `serviceName` / `binaryPath`.
 *
 * @param {{ ip_address, username, password, serviceNames?, serviceName?, binaryPaths?, binaryPath? }} opts
 */
async function verifyWindowsAgentViaAnsible({ ip_address, username, password, ...agent }) {
  const miss = (error) => ({
    connected: false, error, service: null, file: null, platform: 'windows',
  });

  let inventoryPath;
  try {
    inventoryPath = await ansible.writeTempInventory([{
      ip_address, isWindows: true, username, password,
      vars: { agent_service_names: namesOf(agent), agent_binary_paths: pathsOf(agent) },
    }], { build: ansible.buildVarsInventory, prefix: 'agent-verify-inv' });

    const { output } = await ansible.runPlaybook(inventoryPath, {}, ansible.VERIFY_WINDOWS_PLAYBOOK);

    const recap = output.match(/^\S+\s*:\s*ok=\d+\s+changed=\d+\s+unreachable=(\d+)\s+failed=(\d+)/m);
    if (!recap) return miss('ansible-playbook did not run to completion — see the server log.');
    if (recap[1] !== '0') return miss('Could not reach the host over WinRM.');

    // Ansible's default callback prints each debug msg with its own quoting, so
    // match the markers rather than trying to parse the surrounding JSON.
    return parseAnsibleProbe(output, agent)
      || miss('The verification task did not report a result — see the server log.');
  } catch (e) {
    return miss(e.message);
  } finally {
    if (inventoryPath) fs.promises.unlink(inventoryPath).catch(() => {});
  }
}

module.exports = { verifyWindowsAgentViaAnsible, parseAnsibleProbe };
