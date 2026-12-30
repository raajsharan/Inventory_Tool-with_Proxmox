const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ExcelJS = require('exceljs');
const svc = require('../src/services/macLookupService');

async function xlsx(fill) {
  const wb = new ExcelJS.Workbook();
  fill(wb.addWorksheet('Sheet1'));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

test('xlsx: plain header-in-row-1 file parses (Cisco-dotted MACs too)', async () => {
  const buf = await xlsx(ws => {
    ws.addRow(['IP Address', 'LAN Segment', 'MAC Address']);
    ws.addRow(['10.0.0.1', '10.0.0.0/24', '0050.569d.1836']);
    ws.addRow(['10.0.0.2', '10.0.0.0/24', 'aa:bb:cc:dd:ee:ff']);
  });
  const { rows, meta } = await svc.parseFile(buf, 't.xlsx');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].mac_norm, '0050569d1836');
  assert.equal(rows[0].ip_address, '10.0.0.1');
  assert.equal(meta.cols_detected.mac, 'MAC Address');
});

test('xlsx: header below a title / blank rows is found (used to crash on null headers)', async () => {
  const buf = await xlsx(ws => {
    ws.getCell('A3').value = 'MAC Address';  ws.getCell('B3').value = 'IP Address';
    ws.getCell('A4').value = 'aa:bb:cc:dd:ee:01'; ws.getCell('B4').value = '10.0.0.1';
    ws.getCell('A5').value = 'aa:bb:cc:dd:ee:02'; ws.getCell('B5').value = '10.0.0.2';
  });
  const { rows } = await svc.parseFile(buf, 't.xlsx');
  assert.deepEqual(rows.map(r => r.ip_address), ['10.0.0.1', '10.0.0.2']);

  const titled = await xlsx(ws => {
    ws.addRow(['Network export 2026']);
    ws.addRow(['MAC Address', 'IP Address']);
    ws.addRow(['aa:bb:cc:dd:ee:03', '10.0.0.3']);
  });
  const t = await svc.parseFile(titled, 't.xlsx');
  assert.equal(t.rows.length, 1);
  assert.equal(t.rows[0].ip_address, '10.0.0.3');
});

test('xlsx: formula, hyperlink and rich-text cells are read as text, not "[object Object]"', async () => {
  const buf = await xlsx(ws => {
    ws.addRow(['MAC Address', 'IP Address']);
    ws.addRow([{ text: 'aa:bb:cc:dd:ee:01', hyperlink: 'http://x' }, { formula: '"10.0.0."&1', result: '10.0.0.1' }]);
    ws.addRow([{ richText: [{ text: 'aa:bb:cc:dd:' }, { text: 'ee:02' }] }, '10.0.0.2']);
    ws.addRow([{ formula: 'A2', result: 'aa:bb:cc:dd:ee:03' }, '10.0.0.3']);
  });
  const { rows } = await svc.parseFile(buf, 't.xlsx');
  assert.deepEqual(rows.map(r => [r.mac_norm, r.ip_address]), [
    ['aabbccddee01', '10.0.0.1'],
    ['aabbccddee02', '10.0.0.2'],
    ['aabbccddee03', '10.0.0.3'],
  ]);
});

test('xlsx: a file that is not an .xlsx zip gets an actionable message', async () => {
  const csvAsXlsx = Buffer.from('MAC Address,IP Address\naa:bb:cc:dd:ee:01,10.0.0.1\n');
  await assert.rejects(() => svc.parseFile(csvAsXlsx, 'mapping.xlsx'), /not an \.xlsx workbook.*Save As/s);
  const legacyXls = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);
  await assert.rejects(() => svc.parseFile(legacyXls, 'old.xls'), /not an \.xlsx workbook/);
});

test('csv parsing is unchanged', async () => {
  const { rows } = await svc.parseFile(Buffer.from('MAC Address,IP Address\naa:bb:cc:dd:ee:01,10.0.0.1\n'), 'm.csv');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ip_address, '10.0.0.1');
});

// ---- saveFile: fs is patched so nothing is written under backend/data ----

function patchFs(overrides) {
  const orig = {};
  for (const k of Object.keys(overrides)) { orig[k] = fs[k]; fs[k] = overrides[k]; }
  return () => { for (const k of Object.keys(orig)) fs[k] = orig[k]; };
}

test('saveFile: a refused write becomes a 503 that names the cause (not a bare 500)', async () => {
  const restore = patchFs({
    mkdirSync: () => {},
    writeFileSync: () => { const e = new Error("EACCES: permission denied, open '/opt/inventory/backend/data/mac_mappings/x.json.tmp'"); e.code = 'EACCES'; throw e; },
    unlinkSync: () => {},
  });
  try {
    await assert.rejects(() => svc.saveFile([], { filename: 'a.xlsx' }), (e) => {
      assert.equal(e.status, 503);                       // error handler passes 503 messages through
      assert.equal(e.code, 'EACCES');
      assert.match(e.message, /^Could not store the uploaded mapping file/);
      assert.match(e.message, /EACCES/);
      return true;
    });
  } finally { restore(); }
});

test('saveFile: a non-filesystem error is left as a plain error', async () => {
  const restore = patchFs({ mkdirSync: () => {}, writeFileSync: () => { throw new TypeError('boom'); }, unlinkSync: () => {} });
  try {
    await assert.rejects(() => svc.saveFile([], {}), (e) => e instanceof TypeError && e.status === undefined && e.message === 'boom');
  } finally { restore(); }
});

test('saveFile: success writes a temp file then renames it into place', async () => {
  const calls = [];
  const restore = patchFs({
    mkdirSync: () => {},
    writeFileSync: (p) => { calls.push(['write', p]); },
    renameSync: (a, b) => { calls.push(['rename', a, b]); },
  });
  try {
    const id = await svc.saveFile([{ mac_norm: 'aabbccddee01' }], { filename: 'a.xlsx', row_count: 1 });
    assert.match(id, /^[0-9]{15}_[0-9a-f]{6}$/);
    assert.equal(calls[0][0], 'write');
    assert.ok(calls[0][1].endsWith('.json.tmp'));
    assert.equal(calls[1][0], 'rename');
    assert.equal(calls[1][1], calls[0][1]);
    assert.ok(calls[1][2].endsWith(`${id}.json`));
  } finally { restore(); }
});
