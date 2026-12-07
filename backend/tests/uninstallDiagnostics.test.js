'use strict';
// RemoveUEMSAgent.sh rejects a TOTP that does not match the clock it was issued on. These cover
// reading the target's clock on the uninstall connection and explaining a rejection.
const test   = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');

const {
  buildClockProbe, splitClockProbe, stripAnsi, isTotpRejection, totpHint, normalizeOtp,
} = require('../src/utils/uninstallDiagnostics');

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);          // server time, ms
const clockAt = (offsetSec, extra = {}) => ({ epochSec: NOW / 1000 + offsetSec, offset: '+0000', zone: 'UTC', ...extra });

// What the screenshot showed, escapes and all.
const REAL_OUTPUT = 'Uninstalling UEMS Agent\n\nGathering Relevant Files, Please Wait..\u001b[2K\u001b[A\n'
  + 'Initiating Default Uninstallation Mode\n\u001b[1;31mUEMS Agent uninstallation failed\u001b[0m\n'
  + '\u001b[1;31mReason:   \u001b[0m Invalid TOTP provided.\n'
  + '\u001b[1;32mAction:   \u001b[0m Ensure that the machine’s time and time zone are correctly synchronized with the server, and provide a valid TOTP.\n';

const hasBash = spawnSync('bash', ['-c', 'true']).status === 0;

test('the probe runs in a real shell and its lines are parsed back out', { skip: !hasBash && 'bash not available' }, () => {
  const run = spawnSync('bash', ['-c', `${buildClockProbe()}\necho "Uninstalling UEMS Agent"`], { encoding: 'utf8' });
  assert.strictEqual(run.status, 0, run.stderr);
  const { output, clock } = splitClockProbe(run.stdout);
  assert.strictEqual(output.trim(), 'Uninstalling UEMS Agent', 'probe lines are removed from what the admin sees');
  assert.ok(clock, 'clock line was parsed');
  assert.ok(Math.abs(clock.epochSec - Date.now() / 1000) < 5, 'epoch is the machine\'s current time');
  assert.match(clock.offset, /^[+-]\d{4}$/);
});

test('the probe uses no command substitution, so any login shell can parse it', () => {
  const p = buildClockProbe();
  assert.ok(!p.includes('$(') && !p.includes('`'));
});

test('a probe that printed nothing useful leaves the output alone and reports no clock', () => {
  const { output, clock } = splitClockProbe('line one\nline two\n');
  assert.strictEqual(output, 'line one\nline two\n');
  assert.strictEqual(clock, null);
  assert.strictEqual(splitClockProbe('UEMS_CLOCK::notanumber::+0000::UTC\nx').clock, null);
});

test('the NTP flag is read when timedatectl answered', () => {
  assert.strictEqual(splitClockProbe('UEMS_CLOCK::1790000000::+0000::UTC\nUEMS_NTP::no\n').clock.ntpSynchronized, false);
  assert.strictEqual(splitClockProbe('UEMS_CLOCK::1790000000::+0000::UTC\nUEMS_NTP::yes\n').clock.ntpSynchronized, true);
});

test('escape sequences from the installer are removed from the output', () => {
  const clean = stripAnsi(REAL_OUTPUT);
  assert.ok(!clean.includes('\u001b'));
  assert.ok(!/\[\d*;?\d*[A-Za-z]/.test(clean));
  assert.match(clean, /Reason:\s+Invalid TOTP provided\./);
});

test('the rejection is recognised, and an unrelated failure is not', () => {
  assert.strictEqual(isTotpRejection(stripAnsi(REAL_OUTPUT)), true);
  assert.strictEqual(isTotpRejection('Invalid OTP provided'), true);
  assert.strictEqual(isTotpRejection('sudo: a password is required'), false);
});

test('a clock that is hours off is called out as a time zone problem with the fix', () => {
  const h = totpHint(clockAt(5 * 3600, { zone: 'IST', offset: '+0530', ntpSynchronized: false }), NOW);
  assert.match(h, /5\.0 hours ahead of the Inventory server/);
  assert.match(h, /time zone is wrong/);
  assert.match(h, /timedatectl set-timezone/);
  assert.match(h, /NTP sync is OFF/);
  assert.match(totpHint(clockAt(-300), NOW), /5 minutes behind/);
});

test('a clock within tolerance points at an expired or wrong-device code instead', () => {
  const h = totpHint(clockAt(3), NOW);
  assert.match(h, /clock agrees with the Inventory server/);
  assert.match(h, /expired|different computer/);
  assert.doesNotMatch(h, /timedatectl set-timezone/);
  assert.match(totpHint(clockAt(-20), NOW), /agrees/, 'exactly at the tolerance still counts as in sync');
  assert.match(totpHint(clockAt(21), NOW), /ahead of/);
});

test('an unreadable clock still gives actionable advice', () => {
  assert.match(totpHint(null, NOW), /fetch a fresh one/);
});

test('the OTP is cleaned of whitespace and refused if it could break out of the shell command', () => {
  assert.strictEqual(normalizeOtp(' 123 456\n'), '123456');
  assert.strictEqual(normalizeOtp('AbC-12_x'), 'AbC-12_x');
  for (const bad of ['', '   ', null, undefined, '12"; rm -rf /', '$(id)', '`id`', '123|456', 'a'.repeat(65)]) {
    assert.strictEqual(normalizeOtp(bad), null, JSON.stringify(bad));
  }
});
