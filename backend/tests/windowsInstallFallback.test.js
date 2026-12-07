'use strict';
// Windows installs default to Ansible (WinRM). These pin down that nothing silently falls
// through to SSH on port 22, and that a failed Ansible attempt is not hidden behind the
// "connect ECONNREFUSED host:22" of the last fallback.
const test   = require('node:test');
const assert = require('node:assert');

const { runWindowsMethod, mergeAnsibleAttempt, AUTO_ORDER } = require('../src/utils/windowsInstallFallback');

const SSH_REFUSED = 'connect ECONNREFUSED 192.168.48.154:22';
const ansibleFail = {
  connected: false, exitCode: 2, error: 'Could not reach the host over WinRM.',
  output: 'fatal: [192.168.48.154]: UNREACHABLE! port 5985 refused',
};

test('a method the chain does not implement is refused, never run over SSH', async () => {
  const r = await runWindowsMethod({
    method: 'ansible', host: '192.0.2.1', port: 22, username: 'u', password: 'p', cfgRow: {}, remoteDir: 'C:/Windows/Temp',
  });
  assert.strictEqual(r.connected, false);
  assert.match(r.error, /"ansible" is not handled here/);
  assert.doesNotMatch(r.error, /ECONNREFUSED|:22/);
});

test('SSH stays available when it is picked explicitly, and as the last step of Auto', () => {
  assert.deepStrictEqual(AUTO_ORDER.slice(-2), ['ssh', 'ssh_bash']);
});

test('everything failed: the error leads with the Ansible failure, not the last SSH one', () => {
  const chain = {
    connected: false, exitCode: null, error: SSH_REFUSED, output: '', method: 'ssh_bash',
    tried: [
      { method: 'winrm', connected: false, exitCode: null, error: 'winrm refused' },
      { method: 'ssh_bash', connected: false, exitCode: null, error: SSH_REFUSED },
    ],
  };
  const r = mergeAnsibleAttempt(chain, ansibleFail);
  assert.ok(r.error.startsWith('Ansible (default method) failed: Could not reach the host over WinRM.'));
  assert.ok(r.error.includes(SSH_REFUSED), 'the last fallback is still mentioned');
  assert.deepStrictEqual(r.tried.map((t) => t.method), ['ansible', 'winrm', 'ssh_bash']);
  assert.strictEqual(r.tried[0].connected, false);
  assert.match(r.output, /Ansible output[\s\S]*port 5985 refused/);
});

test('a single-method chain result is still listed after Ansible', () => {
  const r = mergeAnsibleAttempt(
    { connected: false, exitCode: null, error: SSH_REFUSED, output: '', method: 'ssh' },
    ansibleFail,
  );
  assert.deepStrictEqual(r.tried.map((t) => t.method), ['ansible', 'ssh']);
});

test('a fallback that worked is passed through untouched apart from the attempt list', () => {
  const chain = {
    connected: true, exitCode: 0, output: 'installed', method: 'winrm', succeeded_method: 'winrm',
    tried: [{ method: 'winrm', connected: true, exitCode: 0, error: null }],
  };
  const r = mergeAnsibleAttempt(chain, ansibleFail);
  assert.strictEqual(r.connected, true);
  assert.strictEqual(r.exitCode, 0);
  assert.strictEqual(r.output, 'installed');
  assert.strictEqual(r.error, undefined);
  assert.strictEqual(r.succeeded_method, 'winrm');
  assert.deepStrictEqual(r.tried.map((t) => t.method), ['ansible', 'winrm']);
});

test('connected but the installer exited non-zero: keep that result, only add the attempt', () => {
  const r = mergeAnsibleAttempt(
    { connected: true, exitCode: 1603, output: 'msi error', method: 'winrm' },
    ansibleFail,
  );
  assert.strictEqual(r.exitCode, 1603);
  assert.strictEqual(r.output, 'msi error');
  assert.strictEqual(r.error, undefined);
});
