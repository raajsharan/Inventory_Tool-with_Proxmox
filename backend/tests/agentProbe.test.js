'use strict';
// The Windows ManageEngine agent can be installed under two service names (the original
// build and the newer one). These pin down how the verify transports pick the answer.
const test   = require('node:test');
const assert = require('node:assert');

const { buildProbeScript, parseProbeOutput, summarize } = require('../src/utils/agentProbe');
const { parseAnsibleProbe } = require('../src/utils/ansibleWindowsVerify');
const { WINDOWS_CONFIG, NESSUS_WINDOWS_CONFIG } = require('../src/utils/sshVerify');

const OLD = 'ManageEngine UEMS - Agent';
const NEW = 'ManageEngine Unified Endpoint Security - Agent';
const SEP = '---SEP---';

// What the PowerShell probe prints, split at the separator the way the verify functions do.
const probe = (svcLines, binLines, cfg = WINDOWS_CONFIG) => {
  const raw = svcLines.join('\r\n') + '\r\n' + SEP + '\r\n' + binLines.join('\r\n') + '\r\n';
  const i = raw.indexOf(SEP);
  return parseProbeOutput(raw.slice(0, i), raw.slice(i + SEP.length), cfg);
};

test('the Windows config knows both service names and both binary locations', () => {
  assert.deepStrictEqual(WINDOWS_CONFIG.serviceNames, [OLD, NEW]);
  assert.ok(WINDOWS_CONFIG.binaryPaths.some((p) => p.endsWith('\\bin\\dcagentservice.exe')));
  assert.ok(WINDOWS_CONFIG.binaryPaths.some((p) => p.includes('\\DeviceControl\\bin\\ues')));
  // the primary pair is kept for anything that displays a single name
  assert.strictEqual(WINDOWS_CONFIG.serviceName, OLD);
});

test('the probe script looks up every name and path and escapes quotes', () => {
  const script = buildProbeScript({ serviceNames: ["A'b", NEW], binaryPaths: ["C:\\it's\\x.exe"] }, SEP);
  assert.ok(script.includes("'A''b'") && script.includes(`'${NEW}'`));
  assert.ok(script.includes("'C:\\it''s\\x.exe'"));
  assert.ok(script.includes(`'${SEP}'`));
});

test('only the NEW service present: reported as running under the new name', () => {
  const r = probe([`SVC::${OLD}::NOT_FOUND`, `SVC::${NEW}::Running`], ['BIN::x\\bin\\dcagentservice.exe::False', 'BIN::x\\DeviceControl\\bin\\ues*.exe::True']);
  assert.strictEqual(r.service.status, 'running');
  assert.strictEqual(r.service.name, NEW);
  assert.strictEqual(r.file.exists, true);
  assert.strictEqual(r.installed, true);
});

test('only the OLD service present is still found', () => {
  const r = probe([`SVC::${OLD}::Running`, `SVC::${NEW}::NOT_FOUND`], ['BIN::a::True', 'BIN::b::False']);
  assert.strictEqual(r.service.name, OLD);
  assert.strictEqual(r.service.status, 'running');
});

test('neither present: not_found, not installed, and both names are listed as checked', () => {
  const r = probe([`SVC::${OLD}::NOT_FOUND`, `SVC::${NEW}::NOT_FOUND`], ['BIN::a::False', 'BIN::b::False']);
  assert.strictEqual(r.service.status, 'not_found');
  assert.strictEqual(r.installed, false);
  assert.deepStrictEqual(r.service.checked, [OLD, NEW]);
  assert.strictEqual(r.file.checked.length, 2);
});

test('a running service wins over a stopped one; a lone stopped service is "stopped", not "not found"', () => {
  assert.strictEqual(probe([`SVC::${OLD}::Stopped`, `SVC::${NEW}::Running`], ['BIN::a::False']).service.name, NEW);
  const r = probe([`SVC::${OLD}::NOT_FOUND`, `SVC::${NEW}::Stopped`], ['BIN::a::True']);
  assert.strictEqual(r.service.status, 'stopped');
  assert.strictEqual(r.installed, true);
});

test('unparseable output is "unknown", not "not found"; stray noise lines are ignored', () => {
  assert.strictEqual(probe(['garbage'], []).service.status, 'unknown');
  const r = probe(['#< CLIXML', `SVC::${NEW}::Running`, '<Objs>noise</Objs>'], ['BIN::a::True']);
  assert.strictEqual(r.service.status, 'running');
});

test('a single serviceName/binaryPath config (Nessus) behaves exactly as before', () => {
  const r = probe(['SVC::Tenable Nessus Agent::Running'], ['BIN::C:\\x\\nessus-service.exe::True'], NESSUS_WINDOWS_CONFIG);
  assert.strictEqual(r.service.name, 'Tenable Nessus Agent');
  assert.strictEqual(r.service.checked.length, 1);
  assert.strictEqual(summarize(NESSUS_WINDOWS_CONFIG, [], []).service.status, 'unknown');
});

test('Ansible markers are matched to the candidate by position', () => {
  const log = 'msg: "AGENTSVC::0::not_found"\nmsg: "AGENTSVC::1::started"\nmsg: "AGENTBIN::0::false"\nmsg: "AGENTBIN::1::true"';
  const r = parseAnsibleProbe(log, WINDOWS_CONFIG);
  assert.strictEqual(r.service.status, 'running');
  assert.strictEqual(r.service.name, NEW);
  assert.strictEqual(r.file.exists, true);
  assert.strictEqual(parseAnsibleProbe('PLAY RECAP', WINDOWS_CONFIG), null);
});
