'use strict';
// A scheduled backup that cannot write used to record only "EACCES: permission denied, open '...'".
// These pin down the explanation added to such errors, for each cause an admin has to act on.
const test   = require('node:test');
const assert = require('node:assert');
const fs     = require('node:fs');
const os     = require('node:os');
const path   = require('node:path');

const { buildExplanation, findMount, explainFsError, assertWritable } = require('../src/utils/fsDiagnostics');

const svc = { name: 'www-data', uid: 33, gid: 33 };
const eacces = () => Object.assign(new Error("EACCES: permission denied, open '/backups/csv/assets_x.csv'"), { code: 'EACCES' });
const base = (over = {}) => ({
  dir: '/backups/csv', file: '/backups/csv/assets_x.csv', me: svc,
  dirStat: { uid: 0, gid: 0, mode: 0o40755 }, dirWritable: false, blockedAt: null,
  fileStat: null, fileWritable: null, mount: null, ...over,
});

test('a directory owned by someone else: names the owner, the service user and the chown fix', () => {
  const t = buildExplanation(base(), eacces());
  assert.match(t, /runs as www-data \(uid 33\)/);
  assert.match(t, /\/backups\/csv is owned by .*:.* \(mode 0755\)/);
  assert.match(t, /sudo chown -R www-data:.* \/backups\/csv && sudo chmod 700 \/backups\/csv/);
});

test('a parent folder the service cannot enter is named instead of the directory itself', () => {
  const t = buildExplanation(base({ blockedAt: '/backups', dirWritable: false }), eacces());
  assert.match(t, /cannot enter \/backups, which is on the way to \/backups\/csv/);
  assert.match(t, /chmod o\+x \/backups/);
});

test('a leftover file the service cannot overwrite is reported with its owner', () => {
  const t = buildExplanation(base({
    dirWritable: true, fileStat: { uid: 0, gid: 0, mode: 0o100600 }, fileWritable: false,
  }), eacces());
  assert.match(t, /assets_x\.csv already exists \(owned by .*, mode 0600\)/);
  assert.match(t, /cannot overwrite it/);
});

test('everything looks fine on paper: points at SELinux, immutable flags, ACLs and the mount', () => {
  const t = buildExplanation(base({
    dirWritable: true, mount: { mountPoint: '/backups', fstype: 'nfs4', source: 'nas:/vol/backups', options: ['rw'], readOnly: false },
  }), eacces());
  assert.match(t, /refusal comes from elsewhere/);
  assert.match(t, /ausearch -m avc/);
  assert.match(t, /lsattr -d \/backups\/csv/);
  assert.match(t, /nas:\/vol\/backups \(nfs4\)/);
});

test('a read-only mount, a full disk and a missing directory each get their own message', () => {
  const ro = { mountPoint: '/backups', fstype: 'ext4', source: '/dev/sdb1', options: ['ro', 'noatime'], readOnly: true };
  assert.match(buildExplanation(base({ mount: ro }), eacces()), /\/backups is mounted read-only \(ext4\)/);
  assert.match(buildExplanation(base(), Object.assign(new Error('x'), { code: 'EROFS' })), /read-only/);
  assert.match(buildExplanation(base(), Object.assign(new Error('x'), { code: 'ENOSPC' })), /no space .* left on \/backups\/csv/);
  assert.match(buildExplanation(base({ dirStat: null }), eacces()), /does not exist or is not visible to www-data/);
});

test('mountinfo: the most specific mount wins and read-only is detected', () => {
  const info = [
    '25 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw',
    '40 25 0:35 / /backups rw,relatime shared:9 - nfs4 nas:/vol/backups rw,vers=4.1',
    '41 40 0:36 / /backups/csv ro,relatime shared:10 - ext4 /dev/sdc1 rw',
  ].join('\n');
  assert.deepStrictEqual(
    (({ mountPoint, fstype, source, readOnly }) => ({ mountPoint, fstype, source, readOnly }))(findMount('/backups/csv/sub', info)),
    { mountPoint: '/backups/csv', fstype: 'ext4', source: '/dev/sdc1', readOnly: true },
  );
  assert.strictEqual(findMount('/backups/postgres', info).fstype, 'nfs4');
  assert.strictEqual(findMount('/backupsX/y', info).mountPoint, '/', 'a sibling name is not mistaken for a subfolder');
  assert.strictEqual(findMount('/x', ''), null);
});

test('only filesystem refusals are explained; any other error passes through untouched', async () => {
  const other = new Error('pg_dump exited 1');
  assert.strictEqual(await explainFsError(other, { dir: os.tmpdir() }), other);
  assert.strictEqual(other.message, 'pg_dump exited 1');
  const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  assert.strictEqual((await explainFsError(enoent, { dir: os.tmpdir() })).message, 'ENOENT');
  assert.strictEqual(await explainFsError(null, { dir: '/x' }), null);
});

test('a refusal is extended once, keeps its code, and is not extended again', async () => {
  const err = eacces();
  const first = await explainFsError(err, { dir: path.join(os.tmpdir(), 'no-such-dir-xyz') });
  assert.strictEqual(first, err, 'same error object');
  assert.strictEqual(err.code, 'EACCES');
  assert.ok(err.message.startsWith("EACCES: permission denied, open '/backups/csv/assets_x.csv'"));
  assert.ok(err.message.includes(' — '), 'explanation appended');
  const once = err.message;
  await explainFsError(err, { dir: os.tmpdir() });
  assert.strictEqual(err.message, once);
});

test('assertWritable succeeds in a writable directory and leaves nothing behind', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fsdiag-'));
  try {
    await assertWritable(dir);
    assert.deepStrictEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
