'use strict';
// Scheduled backups write to a directory outside the app (/backups/...). When that write is refused
// the OS only says "EACCES: permission denied, open '<file>'", which does not say which folder, which
// user or which mount is the problem. These helpers look at the situation at the moment of failure
// and append the specific cause and the command that fixes it to the error, so the run history shows
// it directly.

const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

// Errors that mean "the filesystem refused", as opposed to a bug or a pg_dump failure.
const EXPLAINED = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT']);

function nameFor(file, id) {
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const p = line.split(':');
      if (p.length > 2 && Number(p[2]) === id) return p[0];
    }
  } catch { /* no /etc/passwd (Windows) or unreadable */ }
  return null;
}

function idLabel(kind, id) {
  if (id == null || id < 0) return '?';
  return nameFor(kind === 'passwd' ? '/etc/passwd' : '/etc/group', id) || String(id);
}

function currentUser() {
  try {
    const u = os.userInfo();
    return { name: u.username, uid: u.uid, gid: u.gid };
  } catch {
    return { name: 'unknown', uid: null, gid: null };
  }
}

// Mount that holds `dir`, from the text of /proc/self/mountinfo (the longest matching mount point).
function findMount(dir, mountinfo) {
  const target = path.posix.resolve(String(dir).replace(/\\/g, '/'));
  let best = null;
  for (const line of String(mountinfo || '').split('\n')) {
    const sep = line.indexOf(' - ');
    if (sep < 0) continue;
    const left = line.slice(0, sep).split(' ');
    const right = line.slice(sep + 3).split(' ');
    const mountPoint = (left[4] || '').replace(/\\040/g, ' ');
    if (!mountPoint) continue;
    const prefix = mountPoint.endsWith('/') ? mountPoint : `${mountPoint}/`;
    if (target !== mountPoint && !target.startsWith(prefix)) continue;
    if (!best || mountPoint.length > best.mountPoint.length) {
      best = { mountPoint, options: (left[5] || '').split(','), fstype: right[0] || '', source: right[1] || '' };
    }
  }
  if (best) best.readOnly = best.options.includes('ro');
  return best;
}

async function statOrNull(p) {
  try {
    const s = await fsp.stat(p);
    return { uid: s.uid, gid: s.gid, mode: s.mode };
  } catch { return null; }
}

async function canDo(p, flags) {
  try { await fsp.access(p, flags); return true; } catch { return false; }
}

// Everything worth knowing about why `dir` (and optionally `file` inside it) cannot be written.
async function gatherFacts({ dir, file }) {
  const facts = {
    dir, file: file || null, me: currentUser(),
    dirStat: await statOrNull(dir),
    dirWritable: await canDo(dir, fs.constants.W_OK | fs.constants.X_OK),
    blockedAt: null, fileStat: null, fileWritable: null, mount: null,
  };

  // First folder on the way down that this user cannot even enter.
  const resolved = path.resolve(dir);
  const rootDir = path.parse(resolved).root;
  let walk = rootDir;
  const chain = [walk];
  for (const part of path.relative(rootDir, resolved).split(path.sep).filter(Boolean)) {
    walk = path.join(walk, part);
    chain.push(walk);
  }
  for (const p of chain) {
    if (!(await canDo(p, fs.constants.X_OK))) { facts.blockedAt = p; break; }
  }

  if (file) {
    facts.fileStat = await statOrNull(file);
    if (facts.fileStat) facts.fileWritable = await canDo(file, fs.constants.W_OK);
  }
  try { facts.mount = findMount(dir, fs.readFileSync('/proc/self/mountinfo', 'utf8')); } catch { /* not Linux */ }
  return facts;
}

// The single sentence appended to the error. Pure: all inputs are in `f`, so it can be tested.
function buildExplanation(f, err) {
  const code = err && err.code;
  const me = f.me.uid != null && f.me.uid >= 0 ? `${f.me.name} (uid ${f.me.uid})` : f.me.name;
  const owner = (s) => `${idLabel('passwd', s.uid)}:${idLabel('group', s.gid)}`;
  const mode = (s) => (s.mode & 0o7777).toString(8).padStart(4, '0');
  const group = f.me.gid != null && f.me.gid >= 0 ? idLabel('group', f.me.gid) : f.me.name;
  const mp = f.mount ? f.mount.mountPoint : f.dir;

  if (code === 'ENOSPC' || code === 'EDQUOT') {
    return `no space (or quota) left on ${mp}. Check df -h and df -i there, or lower "Retain Backups".`;
  }
  if (code === 'EROFS' || (f.mount && f.mount.readOnly)) {
    return `${mp} is mounted read-only${f.mount ? ` (${f.mount.fstype})` : ''}. Remount it read-write or choose another directory.`;
  }
  if (f.blockedAt && f.blockedAt !== f.dir) {
    return `the backend runs as ${me} and cannot enter ${f.blockedAt}, which is on the way to ${f.dir}. `
      + `Fix: sudo chmod o+x ${f.blockedAt}  (or give ${f.me.name} access to it).`;
  }
  if (!f.dirStat) {
    return `${f.dir} does not exist or is not visible to ${me}. Create it: sudo mkdir -p ${f.dir} && sudo chown ${f.me.name}:${group} ${f.dir}`;
  }
  if (!f.dirWritable) {
    return `the backend runs as ${me} but ${f.dir} is owned by ${owner(f.dirStat)} (mode ${mode(f.dirStat)}), `
      + `so it cannot create files there. Fix: sudo chown -R ${f.me.name}:${group} ${f.dir} && sudo chmod 700 ${f.dir}`;
  }
  if (f.fileStat && f.fileWritable === false) {
    return `${f.file} already exists (owned by ${owner(f.fileStat)}, mode ${mode(f.fileStat)}) and ${me} cannot overwrite it. `
      + `Fix: sudo chown ${f.me.name}:${group} ${f.file}  (or delete it).`;
  }
  return `normal permissions allow ${me} to write to ${f.dir}, so the refusal comes from elsewhere: SELinux/AppArmor `
    + `(sudo ausearch -m avc -ts recent), an immutable flag (lsattr -d ${f.dir}), an ACL (getfacl ${f.dir})`
    + `${f.mount ? `, or the network/remote mount ${f.mount.source} (${f.mount.fstype})` : ''}.`;
}

/**
 * Adds the specific cause to a filesystem-refusal error. Always returns the same error object
 * (message extended, code untouched); anything that is not such an error passes through unchanged,
 * and a failure while investigating never hides the original error.
 */
async function explainFsError(err, { dir, file } = {}) {
  if (!err || !EXPLAINED.has(err.code) || err.fsExplained || !dir) return err;
  try {
    const why = buildExplanation(await gatherFacts({ dir, file }), err);
    err.message = `${err.message} — ${why}`;
    err.fsExplained = true;
  } catch { /* keep the original error as it was */ }
  return err;
}

// Create-and-remove a probe file: the real test of whether a run could write here, done before a
// long pg_dump starts rather than after it has already been running.
async function assertWritable(dir) {
  const probe = path.join(dir, `.write-test-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
  let handle;
  try {
    handle = await fsp.open(probe, 'wx', 0o600);
  } catch (e) {
    throw await explainFsError(e, { dir });
  } finally {
    if (handle) await handle.close().catch(() => {});
    await fsp.unlink(probe).catch(() => {});
  }
}

module.exports = { explainFsError, assertWritable, buildExplanation, findMount, EXPLAINED };
