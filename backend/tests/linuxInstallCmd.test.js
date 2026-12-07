'use strict';
const test   = require('node:test');
const assert = require('node:assert');

const { addConsentFlag, DEFAULT_LINUX_INSTALL_CMD } = require('../src/utils/linuxInstallCmd');

const BIN = '/software/Linux/Burlington/UEMS_LinuxAgent.bin';
const run = (cmd) => addConsentFlag(cmd, BIN);

test('the command saved for a location (bare ./installer) gets -c', () => {
  const r = run('chmod +x UEMS_LinuxAgent.bin && ./UEMS_LinuxAgent.bin');
  assert.strictEqual(r.cmd, 'chmod +x UEMS_LinuxAgent.bin && ./UEMS_LinuxAgent.bin -c');
  assert.strictEqual(r.added, true);
});

test('the default command gets -c right after the installer, before its other flags', () => {
  const r = run(DEFAULT_LINUX_INSTALL_CMD);
  assert.strictEqual(r.cmd, 'chmod +x {installer} && sudo {installer} -c --silent');
  assert.strictEqual(r.added, true);
});

test('an existing -c is left alone', () => {
  const cmd = 'chmod +x {installer} && sudo {installer} -c';
  assert.deepStrictEqual(run(cmd), { cmd, added: false });
});

test('chmod/rm that only mention the installer are never given the flag', () => {
  const r = run('chmod +x {installer} && sudo {installer} && rm -f {installer}');
  assert.strictEqual(r.cmd, 'chmod +x {installer} && sudo {installer} -c && rm -f {installer}');
});

test('full path, interpreter prefix and a leading cd are all recognised', () => {
  assert.strictEqual(run('cd /tmp && sudo /tmp/UEMS_LinuxAgent.bin').cmd, 'cd /tmp && sudo /tmp/UEMS_LinuxAgent.bin -c');
  assert.strictEqual(run('sudo bash {installer}').cmd, 'sudo bash {installer} -c');
  assert.strictEqual(run('sudo -n {installer} --silent').cmd, 'sudo -n {installer} -c --silent');
});

test('a pipe into the installer still finds the installer segment', () => {
  assert.strictEqual(run('echo y | sudo {installer}').cmd, 'echo y | sudo {installer} -c');
});

test('whitespace and the rest of the command are preserved exactly', () => {
  assert.strictEqual(run('  chmod +x {installer}  &&   sudo   {installer}   --silent  ').cmd,
    '  chmod +x {installer}  &&   sudo   {installer} -c   --silent  ');
});

test('a command that does not visibly run the installer is returned unchanged', () => {
  for (const cmd of ['bash /opt/custom-install.sh', 'bash -c "./UEMS_LinuxAgent.bin"', 'chmod +x {installer}', 'curl https://x | sh', '']) {
    assert.deepStrictEqual(run(cmd), { cmd, added: false }, JSON.stringify(cmd));
  }
});

test('no installer path means nothing to match', () => {
  assert.deepStrictEqual(addConsentFlag('./UEMS_LinuxAgent.bin', ''), { cmd: './UEMS_LinuxAgent.bin', added: false });
});

test('a different installer file name is matched by its own name', () => {
  assert.strictEqual(addConsentFlag('sudo ./agent_v2.bin', '/x/agent_v2.bin').cmd, 'sudo ./agent_v2.bin -c');
  // ...and not by the wrong one
  assert.strictEqual(addConsentFlag('sudo ./agent_v2.bin', '/x/UEMS_LinuxAgent.bin').added, false);
});
