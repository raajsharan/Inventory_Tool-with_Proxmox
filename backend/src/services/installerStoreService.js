/**
 * installerStoreService.js
 * ------------------------
 * Managed storage for agent installer files uploaded from
 * Administration -> Install Configuration, so a new agent version can be
 * pushed from the browser instead of being copied onto the server by hand
 * and having its path typed into the config.
 *
 * Layout (one folder per upload, so the original file name is kept):
 *   <store>/<scope>/<kind>/<timestamp>/<file name>
 *     scope = "_default" or a slug of the location name (Nessus is always _default)
 *     kind  = a key of KINDS below (ManageEngine and Nessus kinds never share a folder)
 *
 * The caller points the matching install-config column at the stored path, so
 * the next install uses the new file straight away. The newest few versions
 * are kept (rollback = re-point the path); older ones are pruned.
 *
 * <store> defaults to backend/data/installers (git-ignored); override with
 * INSTALLER_STORE_DIR.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const ApiError = require('../utils/ApiError');

const STORE_DIR = path.resolve(process.env.INSTALLER_STORE_DIR || path.join(__dirname, '..', '..', 'data', 'installers'));
const INCOMING_DIR = path.join(STORE_DIR, '_incoming');
// Matches nginx client_max_body_size (deploy/nginx-inventory.conf).
const MAX_BYTES = 500 * 1024 * 1024;
const KEEP_VERSIONS = 3;
const MAX_JSON_BYTES = 1024 * 1024;

// kind -> install-config column it feeds, and which product's config owns it
// ('me' = ManageEngine, 'nessus'). This map is also the whitelist that makes
// interpolating `column` into SQL safe — never add user input to it.
const KINDS = {
  linux_installer:         { product: 'me',     column: 'linux_file_path',       exts: ['.bin', '.sh', '.run'], label: 'Linux installer' },
  linux_serverinfo:        { product: 'me',     column: 'linux_serverinfo_path', exts: ['.json'],               label: 'serverinfo.json', json: true },
  windows_installer:       { product: 'me',     column: 'windows_file_path',     exts: ['.exe', '.msi'],        label: 'Windows installer' },
  nessus_linux_installer:  { product: 'nessus', column: 'linux_file_path',       exts: ['.rpm', '.deb', '.sh'], label: 'Nessus Agent Linux package' },
  nessus_windows_installer:{ product: 'nessus', column: 'windows_file_path',     exts: ['.msi', '.exe'],        label: 'Nessus Agent Windows installer' },
};

// The kind names a given product's endpoint accepts.
const kindsFor = (product) => Object.keys(KINDS).filter((k) => KINDS[k].product === product);

// Straight to disk (installers are far too big for multer's memory storage).
// Fields are not read here: the file lands in a temp name and is moved once the
// handler has validated kind/location, so form-field order doesn't matter.
const uploadMiddleware = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      try { fs.mkdirSync(INCOMING_DIR, { recursive: true }); cb(null, INCOMING_DIR); } catch (e) { cb(e); }
    },
    filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex')),
  }),
  limits: { fileSize: MAX_BYTES, files: 1 },
}).single('file');

function scopeDir(location) {
  const loc = String(location || '').trim();
  if (!loc) return '_default';
  const slug = loc.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'loc';
  // Hash of the exact name so two locations that slug alike never share a folder.
  return `${slug}-${crypto.createHash('sha1').update(loc).digest('hex').slice(0, 6)}`;
}

// Keep the original name (it shows up in logs and on the target), minus anything
// that could escape the folder or break an unquoted shell command.
function safeFileName(name) {
  const base = path.win32.basename(String(name || ''));
  return base.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[.]+/, '') || 'installer';
}

function sha256Of(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

async function moveFile(from, to) {
  try { await fs.promises.rename(from, to); } catch {
    await fs.promises.copyFile(from, to);
    await fs.promises.unlink(from);
  }
}

// Drop all but the newest KEEP_VERSIONS version folders, never one that holds
// the file the config pointed at before this upload. Best effort.
async function prune(kindDir, protectPath) {
  try {
    const names = (await fs.promises.readdir(kindDir)).sort().reverse();
    for (const name of names.slice(KEEP_VERSIONS)) {
      const dir = path.join(kindDir, name);
      if (protectPath && path.resolve(protectPath).startsWith(dir + path.sep)) continue;
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  } catch { /* never fail an upload over cleanup */ }
}

/**
 * Validate an uploaded temp file and move it into the store.
 * @returns {{ path, dir, filename, size, sha256, version }}
 */
async function storeUpload({ tmpPath, originalName, kind, location, previousPath }) {
  const spec = KINDS[kind];
  if (!spec) throw new ApiError(400, `kind must be one of: ${Object.keys(KINDS).join(', ')}`);

  const filename = safeFileName(originalName);
  const ext = path.extname(filename).toLowerCase();
  if (!spec.exts.includes(ext)) {
    throw new ApiError(422, `${spec.label} must be a ${spec.exts.join(' / ')} file (got "${ext || 'no extension'}").`);
  }

  const { size } = await fs.promises.stat(tmpPath);
  if (!size) throw new ApiError(422, 'The uploaded file is empty.');
  if (spec.json) {
    if (size > MAX_JSON_BYTES) throw new ApiError(422, 'serverinfo.json is unexpectedly large.');
    try { JSON.parse(await fs.promises.readFile(tmpPath, 'utf8')); }
    catch { throw new ApiError(422, 'serverinfo.json is not valid JSON.'); }
  }

  // Millisecond stamp: folder names sort in upload order, which prune() relies on.
  const version = `${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 17)}-${crypto.randomBytes(2).toString('hex')}`;
  const kindDir = path.join(STORE_DIR, scopeDir(location), kind);
  const dir = path.join(kindDir, version);
  const dest = path.join(dir, filename);
  if (!dest.startsWith(STORE_DIR + path.sep)) throw new ApiError(400, 'Invalid file name.');

  await fs.promises.mkdir(dir, { recursive: true });
  await moveFile(tmpPath, dest);
  const sha256 = await sha256Of(dest);
  await prune(kindDir, previousPath);
  return { path: dest, dir, filename, size, sha256, version };
}

async function removeStored(stored) {
  try { if (stored?.dir) await fs.promises.rm(stored.dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

module.exports = { KINDS, kindsFor, uploadMiddleware, storeUpload, removeStored, STORE_DIR };
