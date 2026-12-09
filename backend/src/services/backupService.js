const { spawn } = require('child_process');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const ExcelJS = require('exceljs');
const db = require('../config/db');
const ApiError = require('../utils/ApiError');
const { encrypt, decryptSafe } = require('../utils/crypto');
const { explainFsError, assertWritable } = require('../utils/fsDiagnostics');

// Columns storing AES-256-GCM ciphertext, keyed by the plaintext column name
// the CSV should show instead. The ciphertext is useless outside this app
// (it can only be decrypted with this deployment's ENCRYPTION_KEY) — a CSV
// backup is meant to be a usable, restorable snapshot of the data, so it
// carries the real password rather than an opaque blob nobody asked for.
const PASSWORD_COLUMNS = {
  asset_password_encrypted: 'asset_password',
  idrac_password_encrypted: 'idrac_password',
};

const INVENTORY_TABLES = ['assets', 'beijing_assets', 'ext_assets', 'physical_esxi_servers'];

// Matches only files produced by this service's own naming conventions:
//   inventory_<db>[_<stamp>].sql.gz   (gzip'd pg dump, see runPgBackup)
//   <table>_<stamp>.csv               (csv export, see dumpTableToCsv, table is one of INVENTORY_TABLES)
//   pg_dump_...                       (retained for backward-compat with older backup naming)
const BACKUP_NAME_RE = new RegExp(
  `^(pg_dump|inventory|${INVENTORY_TABLES.join('|')})_.*\\.(sql(\\.gz)?|csv|zip)$`
);

function nowStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function pgEnv() {
  const url = process.env.DATABASE_URL;
  const env = { ...process.env };
  if (url) env.DATABASE_URL = url;
  // Prefer PG* vars; fall back to the app's DB_* vars so pg_dump uses the
  // correct role even when running as a non-postgres OS user.
  const password = process.env.PGPASSWORD || process.env.DB_PASSWORD;
  if (password) env.PGPASSWORD = password;
  return env;
}

function pgConnArgs() {
  const url = process.env.DATABASE_URL;
  if (url) return ['--dbname', url];
  const host = process.env.PGHOST     || process.env.DB_HOST;
  const port = process.env.PGPORT     || process.env.DB_PORT;
  const user = process.env.PGUSER     || process.env.DB_USER;
  const name = process.env.PGDATABASE || process.env.DB_NAME;
  const args = [];
  if (host) args.push('-h', host);
  if (port) args.push('-p', String(port));
  if (user) args.push('-U', user);
  if (name) args.push('-d', name);
  return args;
}

function dbName() {
  if (process.env.PGDATABASE) return process.env.PGDATABASE;
  if (process.env.DB_NAME)    return process.env.DB_NAME;
  const url = process.env.DATABASE_URL;
  if (url) {
    const m = url.match(/\/([^/?]+)(?:\?|$)/);
    if (m) return m[1];
  }
  return 'infrastructure_inventory';
}

// 0700: these directories end up holding plaintext-credential CSVs and full
// database dumps — no reason for any other OS account to even list them.
async function ensureDir(dir) {
  try {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  } catch (e) {
    throw await explainFsError(e, { dir });
  }
}

// Backups are written under a private temporary name and renamed into place only once complete.
// Writing straight to the final name meant (a) a file with that name left by another process or
// user - two schedulers firing in the same second, a root-owned manual run - made the open fail
// with EACCES, and (b) the failure handler then deleted whatever sat at that name, which could be
// the other run's good backup. Renaming needs only write access to the directory, never to an
// existing file, and the temp name starts with "." so listings, restore and pruning ignore it.
function partialPath(finalPath) {
  const tag = `${process.pid}-${require('crypto').randomBytes(4).toString('hex')}`;
  return path.join(path.dirname(finalPath), `.${path.basename(finalPath)}.${tag}.partial`);
}

async function moveIntoPlace(partial, finalPath) {
  try {
    await fsp.rename(partial, finalPath);
  } catch (e) {
    // Linux replaces the target atomically. Windows refuses (EPERM) when a file of that name already
    // exists, i.e. another run produced this exact timestamped name in the same second - that file
    // is the backup, so keep it and drop ours. Anywhere else a refused rename is a real failure.
    if (process.platform === 'win32' && ['EPERM', 'EEXIST', 'EBUSY', 'EACCES'].includes(e.code) && fs.existsSync(finalPath)) {
      await fsp.unlink(partial).catch(() => {});
      return;
    }
    throw e;
  }
}

// A crashed run can leave its temp file behind; nothing else would ever remove it.
async function removeStalePartials(dir) {
  const cutoff = Date.now() - 86400000;
  let entries;
  try { entries = await fsp.readdir(dir); } catch { return; }
  for (const name of entries) {
    if (!/^\..+\.partial$/.test(name)) continue;
    const full = path.join(dir, name);
    try {
      if ((await fsp.stat(full)).mtimeMs < cutoff) await fsp.unlink(full);
    } catch { /* ignore */ }
  }
}

async function getSettings(kind) {
  const { rows } = await db.query('SELECT * FROM backup_settings WHERE kind = $1', [kind]);
  return rows[0] || null;
}

async function updateSettings(kind, body, userId) {
  const allowed = ['enabled', 'frequency', 'time_24h', 'day_of_week', 'day_of_month',
    'retain_days', 'directory', 'file_naming', 'csv_targets'];
  const fields = [];
  const vals = [];
  for (const k of allowed) {
    if (body[k] !== undefined) {
      fields.push(`${k} = $${fields.length + 1}`);
      vals.push(k === 'csv_targets' ? JSON.stringify(body[k]) : body[k]);
    }
  }
  if (!fields.length) return getSettings(kind);
  vals.push(userId || null);
  fields.push(`updated_by = $${vals.length}`);
  vals.push(kind);
  const { rows } = await db.query(
    `UPDATE backup_settings SET ${fields.join(', ')} WHERE kind = $${vals.length} RETURNING *`,
    vals
  );
  if (!rows.length) throw new ApiError(404, 'Backup settings not found');
  return rows[0];
}

async function listRuns(kind, limit = 25) {
  const { rows } = await db.query(
    `SELECT r.*, u.full_name AS triggered_by_name
       FROM backup_runs r
       LEFT JOIN users u ON u.id = r.triggered_by
      WHERE r.kind = $1 ORDER BY r.started_at DESC LIMIT $2`,
    [kind, limit]
  );
  return rows;
}

async function recordRun({ kind, trigger, status, filePath, fileSize, error, triggeredBy, startedAt }) {
  const { rows } = await db.query(
    `INSERT INTO backup_runs (kind, trigger, status, file_path, file_size, error, triggered_by, started_at, finished_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, NOW()) RETURNING *`,
    [kind, trigger, status, filePath || null, fileSize || null, error || null, triggeredBy || null, startedAt || new Date()]
  );
  return rows[0];
}

// Streams pg_dump's stdout straight through gzip into destGzPath — the plain
// dump is never written to disk uncompressed, so a large database backup
// never needs 2x its size in free disk space (dump + separately-gzipped copy)
// at once, only the final compressed size.
function runPgDumpGzip(destGzPath) {
  return new Promise((resolve, reject) => {
    const args = [...pgConnArgs(), '--no-owner', '--no-privileges'];
    const proc = spawn('pg_dump', args, { env: pgEnv() });
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('error', (e) => reject(new Error(`pg_dump unavailable: ${e.message}`)));

    const closeCode = new Promise((res) => proc.on('close', res));
    const streamDone = pipeline(
      proc.stdout,
      zlib.createGzip({ level: zlib.constants.Z_BEST_COMPRESSION }),
      fs.createWriteStream(destGzPath, { mode: 0o600 })
    );

    Promise.all([closeCode, streamDone])
      .then(([code]) => {
        if (code === 0) resolve();
        else reject(new Error(`pg_dump exited ${code}: ${stderr.trim().slice(0, 800)}`));
      })
      .catch(reject);
  });
}

function runPsqlRestore(filePath, { dropFirst }) {
  return new Promise((resolve, reject) => {
    const sql = dropFirst
      ? `DROP SCHEMA public CASCADE; CREATE SCHEMA public; \\i ${filePath.replace(/\\/g, '/')}`
      : `\\i ${filePath.replace(/\\/g, '/')}`;
    const args = [
      ...pgConnArgs(),
      '-v', 'ON_ERROR_STOP=1',
      '-c', sql,
    ];
    const proc = spawn('psql', args, { env: pgEnv() });
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('error', (e) => reject(new Error(`psql unavailable: ${e.message}`)));
    proc.on('close', (code) => {
      if (code === 0) return resolve(stderr.trim());
      reject(new Error(`psql exited ${code}: ${stderr.trim().slice(0, 1200)}`));
    });
  });
}

async function pruneOldFiles(dir, retainDays) {
  if (!retainDays || retainDays <= 0) return;
  const cutoff = Date.now() - retainDays * 86400000;
  let entries;
  try { entries = await fsp.readdir(dir); } catch { return; }
  for (const name of entries) {
    if (!BACKUP_NAME_RE.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const st = await fsp.stat(full);
      if (st.mtimeMs < cutoff) await fsp.unlink(full);
    } catch { /* ignore */ }
  }
}

async function runPgBackup({ trigger, userId, downloadTo }) {
  const settings = await getSettings('pg');
  const dir = downloadTo ? path.dirname(downloadTo) : (settings?.directory || '/backups/postgres');
  const stamp = nowStamp();
  const name = settings?.file_naming === 'overwrite'
    ? `inventory_${dbName()}.sql`
    : `inventory_${dbName()}_${stamp}.sql`;
  const filePath = `${downloadTo || path.join(dir, name)}.gz`;
  const partial = partialPath(filePath);

  const startedAt = new Date();
  try {
    await ensureDir(dir);
    await assertWritable(dir);              // fail now, with the reason, not after a long pg_dump
    await runPgDumpGzip(partial);
    await moveIntoPlace(partial, filePath);
    const st = await fsp.stat(filePath);
    await pruneOldFiles(dir, settings?.retain_days);
    await removeStalePartials(dir);
    await recordRun({
      kind: 'pg', trigger, status: 'ok',
      filePath, fileSize: st.size, triggeredBy: userId, startedAt,
    });
    return { filePath, fileSize: st.size, fileName: path.basename(filePath) };
  } catch (e0) {
    const e = await explainFsError(e0, { dir, file: filePath });
    // eslint-disable-next-line no-console
    console.error('[backup] pg backup failed:', e.stack || e);
    try {
      await recordRun({
        kind: 'pg', trigger, status: 'error',
        filePath, error: e?.message || String(e), triggeredBy: userId, startedAt,
      });
    } catch (recordErr) {
      // eslint-disable-next-line no-console
      console.error('[backup] failed to record error run:', recordErr.stack || recordErr);
    }
    // Only this run's own temp file is removed - never a finished backup at the final name.
    await fsp.unlink(partial).catch(() => {});
    throw e;
  }
}

function csvEscape(v) {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

function decryptPasswordColumns(row) {
  const out = { ...row };
  for (const [encCol, plainCol] of Object.entries(PASSWORD_COLUMNS)) {
    if (!(encCol in out)) continue;
    out[plainCol] = decryptSafe(out[encCol]);
    delete out[encCol];
  }
  return out;
}

// Reverse of decryptPasswordColumns, for CSV restore: a CSV produced by this
// export carries plaintext under asset_password/idrac_password, but the
// table only has the *_encrypted columns to insert into. An older CSV
// (from before this behavior existed) may still carry the raw ciphertext
// column directly — left untouched, since it's already in the right shape.
function encryptPasswordColumnsForRestore(row) {
  const out = { ...row };
  for (const [encCol, plainCol] of Object.entries(PASSWORD_COLUMNS)) {
    if (!(plainCol in out)) continue;
    out[encCol] = encrypt(out[plainCol]);
    delete out[plainCol];
  }
  return out;
}

async function fetchTableRows(table) {
  const safe = INVENTORY_TABLES.includes(table) ? table : null;
  if (!safe) throw new ApiError(400, `CSV export not allowed for table: ${table}`);
  // Decommissioned assets are left out of exports (same rule as the Report
  // Builder and Weekly Report). The PostgreSQL backup is unaffected.
  const { rows: rawRows } = await db.query(
    `SELECT * FROM ${safe}
      WHERE decommissioned_at IS NULL AND COALESCE(server_status,'') NOT ILIKE 'Decom%'
      ORDER BY created_at`);
  return rawRows.map(decryptPasswordColumns);
}

async function dumpTableToCsv(table, dir) {
  const rows = await fetchTableRows(table);
  const file = path.join(dir, `${table}_${nowStamp()}.csv`);
  let content = '';
  if (rows.length) {
    const headers = Object.keys(rows[0]);
    const lines = [headers.join(',')];
    for (const r of rows) {
      lines.push(headers.map(h => csvEscape(r[h])).join(','));
    }
    content = lines.join('\n');
  }
  // mode 0600 — this file carries decrypted plaintext credentials (see
  // PASSWORD_COLUMNS/decryptPasswordColumns above). Written under a temp name and renamed
  // into place (see partialPath).
  const partial = partialPath(file);
  try {
    await fsp.writeFile(partial, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await moveIntoPlace(partial, file);
  } catch (e) {
    await fsp.unlink(partial).catch(() => {});
    throw await explainFsError(e, { dir, file });
  }
  return { file, count: rows.length };
}

// Friendly sheet titles for the multi-table XLSX export — Excel sheet names
// are capped at 31 chars and can't contain : \ / ? * [ ], so these are also
// kept short and plain for safety.
const SHEET_LABELS = {
  assets:                'Asset Inventory',
  ext_assets:            'Extended Inventory',
  beijing_assets:        'Beijing Asset List',
  physical_esxi_servers: 'Physical & ESXi',
};

// Builds a single .xlsx workbook with one worksheet per selected table, for
// the "Export Selected CSVs Now" button when more than one table is picked
// — a real download the browser can save, instead of the previous behavior
// of silently writing files to the server's export directory with no way
// to actually get them.
async function buildXlsxExport(targets) {
  const workbook = new ExcelJS.Workbook();
  for (const table of targets) {
    const rows = await fetchTableRows(table);
    const sheet = workbook.addWorksheet(SHEET_LABELS[table] || table);
    if (!rows.length) continue;
    const headers = Object.keys(rows[0]);
    sheet.columns = headers.map(h => ({ header: h, key: h, width: 18 }));
    for (const r of rows) {
      const flat = {};
      for (const h of headers) {
        const v = r[h];
        flat[h] = v !== null && typeof v === 'object' ? JSON.stringify(v) : v;
      }
      sheet.addRow(flat);
    }
    sheet.getRow(1).font = { bold: true };
  }
  return workbook.xlsx.writeBuffer();
}

async function runCsvExport({ trigger, userId, targets }) {
  const settings = await getSettings('csv');
  const dir = settings?.directory || '/backups/csv';
  const list = (targets && targets.length ? targets : settings?.csv_targets || INVENTORY_TABLES)
    .filter(t => INVENTORY_TABLES.includes(t));
  if (!list.length) throw new ApiError(400, 'No CSV targets selected');

  const startedAt = new Date();
  const exported = [];
  try {
    await ensureDir(dir);
    await assertWritable(dir);
    for (const t of list) exported.push(await dumpTableToCsv(t, dir));
    await pruneOldFiles(dir, settings?.retain_days);
    await removeStalePartials(dir);
    const totalBytes = (await Promise.all(exported.map(e => fsp.stat(e.file)))).reduce((s, x) => s + x.size, 0);
    await recordRun({
      kind: 'csv', trigger, status: 'ok',
      filePath: exported.map(e => path.basename(e.file)).join('; '),
      fileSize: totalBytes, triggeredBy: userId, startedAt,
    });
    return { files: exported, targets: list };
  } catch (e) {
    await recordRun({
      kind: 'csv', trigger, status: 'error',
      error: e.message, triggeredBy: userId, startedAt,
    });
    throw e;
  }
}

async function restoreFromDump(filePath, { dropFirst, userId }) {
  const startedAt = new Date();
  try {
    await runPsqlRestore(filePath, { dropFirst });
    await recordRun({
      kind: 'pg', trigger: 'manual', status: 'ok',
      filePath: `restore:${path.basename(filePath)}`,
      triggeredBy: userId, startedAt,
    });
    return { ok: true };
  } catch (e) {
    await recordRun({
      kind: 'pg', trigger: 'manual', status: 'error',
      filePath: `restore:${path.basename(filePath)}`,
      error: e.message, triggeredBy: userId, startedAt,
    });
    throw e;
  }
}

// ---------------------------------------------------------------------
// CSV restore — per-inventory, by date.
// Files in the configured csv directory follow the naming convention
// "<table>_YYYYMMDD-HHMMSS.csv". This function discovers them and groups
// them by table so the UI can offer a date picker.
// ---------------------------------------------------------------------
async function listCsvFiles({ table }) {
  const settings = await getSettings('csv');
  const dir = settings?.directory || '/backups/csv';
  let entries = [];
  try { entries = await fsp.readdir(dir); } catch { return { dir, files: [] }; }
  const out = [];
  for (const name of entries) {
    if (!name.endsWith('.csv')) continue;
    const m = name.match(/^(assets|beijing_assets|ext_assets|physical_esxi_servers)_(\d{8})-(\d{6})\.csv$/);
    if (!m) continue;
    const [, tbl, ymd, hms] = m;
    if (table && table !== tbl) continue;
    const iso = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}T${hms.slice(0, 2)}:${hms.slice(2, 4)}:${hms.slice(4, 6)}`;
    let size = 0;
    try { size = (await fsp.stat(path.join(dir, name))).size; } catch {}
    out.push({ filename: name, table: tbl, takenAt: iso, size });
  }
  out.sort((a, b) => b.takenAt.localeCompare(a.takenAt));
  return { dir, files: out };
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else {
      if (ch === ',') { out.push(cur); cur = ''; }
      else if (ch === '"') q = true;
      else cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function coerceCsvValue(v) {
  if (v === '' || v === 'NULL') return null;
  if (v === 'true' || v === 'TRUE')  return true;
  if (v === 'false' || v === 'FALSE') return false;
  return v;
}

async function restoreTableFromCsv({ table, buffer, mode, userId }) {
  if (!INVENTORY_TABLES.includes(table)) {
    throw new ApiError(400, `Restore not allowed for table: ${table}`);
  }
  const text = buffer.toString('utf8').replace(/^﻿/, '');
  const lines = text.split(/\r?\n/).filter(l => l.length > 0);
  if (!lines.length) throw new ApiError(400, 'CSV file is empty');

  const headers = parseCsvLine(lines[0]);
  // Validate column names to prevent SQL injection via crafted CSV headers
  const safeColRe = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
  for (const h of headers) {
    if (h && !safeColRe.test(h)) throw new ApiError(400, `Invalid column name in CSV: "${h}"`);
  }
  const rows = lines.slice(1).map(parseCsvLine).map(cols => {
    const obj = {};
    headers.forEach((h, i) => { obj[h] = coerceCsvValue(cols[i] ?? ''); });
    return encryptPasswordColumnsForRestore(obj);
  });

  const startedAt = new Date();
  const client = await db.getClient();
  let inserted = 0;
  let skipped = 0;
  try {
    await client.query('BEGIN');
    if (mode === 'replace') {
      await client.query(`TRUNCATE TABLE ${table} RESTART IDENTITY CASCADE`);
    }
    for (const row of rows) {
      // Drop columns the live schema doesn't have (defensive: schema may have evolved).
      const cols = Object.keys(row).filter(c => row[c] !== undefined);
      if (!cols.length) continue;
      const vals = cols.map(c => row[c]);
      const placeholders = cols.map((_, i) => `$${i + 1}`).join(',');
      if (mode === 'merge') {
        // Guard each row with a SAVEPOINT. In Postgres, once any statement in a
        // transaction errors, the whole transaction is "aborted" and every later
        // statement -- including all subsequent rows' INSERTs and the final
        // COMMIT -- is rejected or silently turned into a no-op ROLLBACK. Without
        // a savepoint, a single row collision (e.g. a unique-constraint hit on
        // ip_address/asset_tag that the ON CONFLICT (id) target doesn't cover)
        // would silently discard the entire import while still reporting success.
        await client.query('SAVEPOINT row_sp');
        try {
          const updates = cols.filter(c => c !== 'id').map(c => `${c} = EXCLUDED.${c}`).join(',');
          await client.query(
            `INSERT INTO ${table} (${cols.join(',')}) VALUES (${placeholders})
             ON CONFLICT (id) DO UPDATE SET ${updates || 'id = ' + table + '.id'}`,
            vals
          );
          await client.query('RELEASE SAVEPOINT row_sp');
          inserted++;
        } catch (e) {
          skipped++;
          try { await client.query('ROLLBACK TO SAVEPOINT row_sp'); } catch {}
          try { await client.query('RELEASE SAVEPOINT row_sp'); } catch {}
        }
      } else {
        try {
          await client.query(
            `INSERT INTO ${table} (${cols.join(',')}) VALUES (${placeholders})`,
            vals
          );
          inserted++;
        } catch (e) {
          skipped++;
          await client.query('ROLLBACK');
          throw new ApiError(500, `Row failed in replace mode (transaction aborted): ${e.message}`);
        }
      }
    }
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    await recordRun({
      kind: 'csv', trigger: 'manual', status: 'error',
      filePath: `restore:${table}`, error: e.message, triggeredBy: userId, startedAt,
    });
    throw e;
  } finally {
    client.release();
  }
  await recordRun({
    kind: 'csv', trigger: 'manual', status: 'ok',
    filePath: `restore:${table}`, fileSize: buffer.length, triggeredBy: userId, startedAt,
  });
  return { table, mode, totalRows: rows.length, inserted, skipped };
}

async function restoreTableFromHistoricalFile({ table, filename, mode, userId }) {
  const settings = await getSettings('csv');
  const dir = settings?.directory || '/backups/csv';
  const filePath = path.join(dir, filename);
  if (!filePath.startsWith(path.resolve(dir))) {
    throw new ApiError(400, 'Invalid file path');
  }
  if (!filename.endsWith('.csv')) throw new ApiError(400, 'Not a CSV file');
  if (!filename.startsWith(`${table}_`)) throw new ApiError(400, 'File does not belong to the selected inventory');
  let buf;
  try { buf = await fsp.readFile(filePath); }
  catch { throw new ApiError(404, 'Backup file not found'); }
  return restoreTableFromCsv({ table, buffer: buf, mode, userId });
}

module.exports = {
  INVENTORY_TABLES,
  getSettings, updateSettings, listRuns,
  runPgBackup, runCsvExport, restoreFromDump,
  listCsvFiles, restoreTableFromCsv, restoreTableFromHistoricalFile,
  buildXlsxExport,
};
