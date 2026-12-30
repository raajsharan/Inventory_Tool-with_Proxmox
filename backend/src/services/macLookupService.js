/**
 * macLookupService.js
 * -------------------
 * Store and index MAC-to-IP mapping files uploaded by users.
 * Matching is done by normalising MACs to 12-char lowercase hex.
 */

const fs      = require('fs');
const path    = require('path');
const crypto  = require('crypto');
const ExcelJS = require('exceljs');
const { explainFsError, EXPLAINED } = require('../utils/fsDiagnostics');

const DATA_DIR = path.join(__dirname, '..', '..', 'data', 'mac_mappings');

function ensureDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// ---------------------------------------------------------------------------
// MAC normalisation
// ---------------------------------------------------------------------------

function normalizeMAC(mac) {
  if (!mac) return '';
  const hex = mac.replace(/[^0-9a-fA-F]/g, '');
  return hex.length === 12 ? hex.toLowerCase() : '';
}

// ---------------------------------------------------------------------------
// Column auto-detection
// ---------------------------------------------------------------------------

const COL_ALIASES = {
  mac:           ['mac address', 'mac_address', 'macaddress', 'mac', 'mac addr'],
  ip:            ['ip address', 'ip_address', 'ipaddress', 'ip', 'ip addr', 'mapped ip'],
  lan_segment:   ['lan segment', 'lan_segment', 'segment', 'network', 'subnet'],
  vlan_group:    ['vlan group', 'vlan_group', 'vlan', 'vlan name'],
  data_retrieved:['data retrieved', 'date retrieved', 'retrieved', 'timestamp',
                  'date', 'last updated', 'updated'],
};

function findCol(headers, key) {
  const aliases = COL_ALIASES[key] || [];
  for (const h of headers) {
    if (aliases.includes(h.toLowerCase().trim())) return h;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function parseCSV(text) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const nonEmpty = lines.filter(l => l.trim());
  if (nonEmpty.length < 2) return [];

  function splitLine(line) {
    const fields = [];
    let cur = '', inQ = false;
    for (const ch of line) {
      if (ch === '"') { inQ = !inQ; }
      else if (ch === ',' && !inQ) { fields.push(cur.trim()); cur = ''; }
      else { cur += ch; }
    }
    fields.push(cur.trim());
    return fields;
  }

  const headers = splitLine(nonEmpty[0]);
  return nonEmpty.slice(1).map(line => {
    const vals = splitLine(line);
    const row  = {};
    headers.forEach((h, i) => { row[h] = (vals[i] || '').trim(); });
    return row;
  });
}

// ExcelJS hands back objects, not text, for formula, hyperlink and rich-text
// cells ({formula,result} / {text,hyperlink} / {richText:[...]}); String() on
// those gives "[object Object]", so a MAC column built with any of them
// silently produced zero usable rows.
function cellText(v) {
  if (v == null) return '';
  if (v instanceof Date) return String(v).trim();
  if (typeof v === 'object') {
    if ('result' in v)   return cellText(v.result);              // formula
    if ('richText' in v) return v.richText.map(t => t.text ?? '').join('').trim();
    if ('text' in v)     return cellText(v.text);                // hyperlink
    return '';                                                   // error cells etc.
  }
  return String(v).trim();
}

// .xlsx is a zip archive. Catching a wrong file here gives a message the user
// can act on instead of the zip library's "end of central directory" error.
function assertZip(buffer, filename) {
  if (buffer && buffer.length > 3 && buffer[0] === 0x50 && buffer[1] === 0x4b) return;
  throw new Error(
    `"${filename}" is not an .xlsx workbook. If it is an older .xls file (or a CSV renamed to .xlsx), ` +
    `open it in Excel and use Save As → Excel Workbook (.xlsx), or upload it as .csv`
  );
}

// Reports often have a title or blank lines above the real header, so the
// header is the first of the top rows that names a MAC column; row 1 if none.
const HEADER_SCAN_ROWS = 25;

async function parseXLSX(buffer, filename = 'file') {
  assertZip(buffer, filename);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const ws = wb.worksheets[0];
  if (!ws) return [];

  const lines = [];
  ws.eachRow((row) => { lines.push(Array.from(row.values.slice(1), cellText)); });
  if (!lines.length) return [];

  const isMacHeader = (vals) => vals.some(v => COL_ALIASES.mac.includes(v.toLowerCase()));
  let h = lines.slice(0, HEADER_SCAN_ROWS).findIndex(isMacHeader);
  if (h < 0) h = 0;

  const headers = lines[h];
  const rows = [];
  for (const vals of lines.slice(h + 1)) {
    if (vals.every(v => !v)) continue;
    const obj = {};
    headers.forEach((name, i) => { obj[name] = vals[i] || ''; });
    rows.push(obj);
  }
  return rows;
}

async function parseFile(buffer, filename) {
  let rawRows = [];
  const ext = path.extname(filename).toLowerCase();

  if (ext === '.csv') {
    rawRows = parseCSV(buffer.toString('utf-8'));
  } else if (ext === '.xlsx' || ext === '.xls') {
    rawRows = await parseXLSX(buffer, filename);
  } else {
    throw new Error(`Unsupported file type "${ext}". Use .csv or .xlsx`);
  }

  if (!rawRows.length) {
    return { rows: [], meta: { filename, row_count: 0, total_rows: 0, cols_detected: {} } };
  }

  const headers = Object.keys(rawRows[0]);
  const macCol  = findCol(headers, 'mac');
  const ipCol   = findCol(headers, 'ip');
  const lanCol  = findCol(headers, 'lan_segment');
  const vlanCol = findCol(headers, 'vlan_group');
  const dataCol = findCol(headers, 'data_retrieved');

  const normalised = [];
  for (const row of rawRows) {
    const macRaw = macCol ? (row[macCol] || '') : '';
    if (!macRaw) continue;
    const norm = normalizeMAC(macRaw);
    if (!norm) continue;
    normalised.push({
      mac_raw:        macRaw,
      mac_norm:       norm,
      ip_address:     ipCol   ? (row[ipCol]   || '') : '',
      lan_segment:    lanCol  ? (row[lanCol]  || '') : '',
      vlan_group:     vlanCol ? (row[vlanCol] || '') : '',
      data_retrieved: dataCol ? (row[dataCol] || '') : '',
    });
  }

  const meta = {
    filename,
    uploaded_at:   new Date().toISOString(),
    row_count:     normalised.length,
    total_rows:    rawRows.length,
    cols_detected: { mac: macCol, ip: ipCol, lan: lanCol, vlan: vlanCol, data: dataCol },
  };

  return { rows: normalised, meta };
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

function newFileId() {
  const ts  = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 15);
  const rnd = crypto.randomBytes(3).toString('hex');
  return `${ts}_${rnd}`;
}

// Matches the exact format produced by newFileId(): 15-digit timestamp,
// underscore, 6-char lowercase hex. Used to reject path-traversal attempts
// (e.g. "../../etc/passwd") before building a filesystem path from user input.
const FILE_ID_RE = /^[0-9]{15}_[0-9a-f]{6}$/;

function filePath(id) {
  if (typeof id !== 'string' || !FILE_ID_RE.test(id)) {
    const err = new Error('Invalid file id');
    err.status = 400;
    throw err;
  }
  return path.join(DATA_DIR, `${id}.json`);
}

// The backend runs as an unprivileged service user, so this folder being
// unwritable (wrong owner after a restore/copy, full disk, read-only mount)
// is the usual reason an otherwise valid upload fails. That used to surface as
// a bare "Internal Server Error"; now the cause and the fix are in the message
// (503 so the error handler passes it through instead of masking it).
async function saveFile(rows, meta) {
  const id      = newFileId();
  const payload = { id, ...meta, rows };
  let tmp = null;
  try {
    ensureDir();
    const dest = filePath(id);
    tmp = `${dest}.tmp`;
    // Write-then-rename so a failure can never leave a half-written mapping file behind.
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8');
    fs.renameSync(tmp, dest);
    return id;
  } catch (e) {
    if (tmp) { try { fs.unlinkSync(tmp); } catch (_) { /* nothing to clean */ } }
    await explainFsError(e, { dir: DATA_DIR });
    if (EXPLAINED.has(e.code)) {
      e.message = `Could not store the uploaded mapping file — ${e.message}`;
      e.status = 503;
    }
    throw e;
  }
}

function listFiles() {
  ensureDir();
  const files = [];
  for (const fname of fs.readdirSync(DATA_DIR)) {
    if (!fname.endsWith('.json')) continue;
    try {
      const raw  = fs.readFileSync(path.join(DATA_DIR, fname), 'utf-8');
      const data = JSON.parse(raw);
      files.push({
        id:            data.id || fname.replace('.json', ''),
        filename:      data.filename || fname,
        uploaded_at:   data.uploaded_at || '',
        row_count:     data.row_count   || 0,
        cols_detected: data.cols_detected || {},
      });
    } catch (_) { /* skip corrupt */ }
  }
  return files.sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at));
}

function loadAllRows() {
  ensureDir();
  const all = [];
  for (const fname of fs.readdirSync(DATA_DIR)) {
    if (!fname.endsWith('.json')) continue;
    try {
      const raw  = fs.readFileSync(path.join(DATA_DIR, fname), 'utf-8');
      const data = JSON.parse(raw);
      all.push(...(data.rows || []));
    } catch (_) { /* skip */ }
  }
  return all;
}

function buildIndex(rows) {
  const index = {};
  for (const r of rows) {
    const norm = r.mac_norm;
    if (norm && !index[norm]) index[norm] = r;
  }
  return index;
}

function deleteFile(id) {
  const p = filePath(id);
  if (!fs.existsSync(p)) return false;
  fs.unlinkSync(p);
  return true;
}

function clearAll() {
  ensureDir();
  let count = 0;
  for (const fname of fs.readdirSync(DATA_DIR)) {
    if (fname.endsWith('.json')) {
      fs.unlinkSync(path.join(DATA_DIR, fname));
      count++;
    }
  }
  return count;
}

module.exports = {
  normalizeMAC,
  parseFile,
  saveFile,
  listFiles,
  loadAllRows,
  buildIndex,
  deleteFile,
  clearAll,
};
