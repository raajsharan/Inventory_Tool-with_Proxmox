const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeOsFamily, parseGuestinfoDetailed, carryForwardOs } = require('../src/utils/osInfo');

test('normalizeOsFamily maps vendor hints to a family', () => {
  assert.equal(normalizeOsFamily('WINDOWS'), 'Windows');
  assert.equal(normalizeOsFamily('windows9Server64Guest'), 'Windows');
  assert.equal(normalizeOsFamily('winXPPro64Guest'), 'Windows');
  assert.equal(normalizeOsFamily('mswindows'), 'Windows');
  assert.equal(normalizeOsFamily('LINUX'), 'Linux');
  assert.equal(normalizeOsFamily('ubuntu64Guest'), 'Linux');
  assert.equal(normalizeOsFamily('rhel8_64Guest'), 'Linux');
  assert.equal(normalizeOsFamily('vmwarePhoton64Guest'), 'Linux');
  assert.equal(normalizeOsFamily('darwin19_64Guest'), 'macOS');   // "darwin" contains "win"
  assert.equal(normalizeOsFamily('solaris11_64Guest'), 'Solaris');
  assert.equal(normalizeOsFamily('freebsd64Guest'), 'FreeBSD');
  assert.equal(normalizeOsFamily('otherGuest64'), 'Other');
});

test('normalizeOsFamily: first classifiable hint wins, blanks are skipped', () => {
  assert.equal(normalizeOsFamily('Not Available', null, 'LINUX'), 'Linux');
  assert.equal(normalizeOsFamily('otherGuestFamily', 'windows2019srv_64Guest'), 'Windows');
  assert.equal(normalizeOsFamily(null, '', 'Not Available'), null);
  assert.equal(normalizeOsFamily(), null);
});

test('parseGuestinfoDetailed: Windows gives build number', () => {
  const raw = "architecture='X86' bitness='64' buildNumber='17763' distroAddlVersion='1809' " +
    "distroName='Windows Server 2019 Standard' distroVersion='10.0.17763' familyName='Windows Server 2019' " +
    "kernelVersion='17763' prettyName='Windows Server 2019 Standard'";
  assert.deepEqual(parseGuestinfoDetailed(raw), {
    os_type: 'Windows', os_version: 'Windows Server 2019 Standard', os_build: '17763',
  });
});

test('parseGuestinfoDetailed: Windows build falls back to distroVersion tail', () => {
  const raw = "distroName='Windows 10 Pro' distroVersion='10.0.19045' familyName='Windows 10' prettyName='Windows 10 Pro'";
  assert.equal(parseGuestinfoDetailed(raw).os_build, '19045');
});

test('parseGuestinfoDetailed: Linux gives kernel release', () => {
  const raw = "architecture='X86' bitness='64' distroName='Ubuntu' distroVersion='20.04' familyName='Linux' " +
    "kernelVersion='5.4.0-42-generic' prettyName='Ubuntu 20.04.1 LTS'";
  assert.deepEqual(parseGuestinfoDetailed(raw), {
    os_type: 'Linux', os_version: 'Ubuntu 20.04.1 LTS', os_build: '5.4.0-42-generic',
  });
});

test('parseGuestinfoDetailed: unusable input', () => {
  assert.equal(parseGuestinfoDetailed(null), null);
  assert.equal(parseGuestinfoDetailed(''), null);
  assert.equal(parseGuestinfoDetailed('garbage'), null);
});

const keyFn = (v) => v.name;

test('carryForwardOs: undetected VM reuses previous detected values', () => {
  const vms = [{ name: 'a', os_detected: false, os_type: 'Windows', os_version: 'Windows 10/11', os_build: null }];
  const prev = [{ name: 'a', os_type: 'Windows', os_version: 'Windows Server 2019 Standard', os_build: '17763' }];
  assert.equal(carryForwardOs(vms, prev, keyFn), 1);
  assert.equal(vms[0].os_version, 'Windows Server 2019 Standard');
  assert.equal(vms[0].os_build, '17763');
});

test('carryForwardOs: blank current version takes previous even without a build', () => {
  const vms = [{ name: 'a', os_detected: false, os_type: null, os_version: 'Not Available', os_build: null }];
  const prev = [{ name: 'a', os_type: 'Linux', os_version: 'Debian GNU/Linux 12', os_build: null }];
  assert.equal(carryForwardOs(vms, prev, keyFn), 1);
  assert.equal(vms[0].os_type, 'Linux');
  assert.equal(vms[0].os_version, 'Debian GNU/Linux 12');
});

test('carryForwardOs: a previous static label does not overwrite a current static label', () => {
  const vms = [{ name: 'a', os_detected: false, os_type: 'Windows', os_version: 'Windows 11', os_build: null }];
  const prev = [{ name: 'a', os_type: 'Windows', os_version: 'Windows 10/11', os_build: null }];
  assert.equal(carryForwardOs(vms, prev, keyFn), 0);
  assert.equal(vms[0].os_version, 'Windows 11');
});

test('carryForwardOs: family change means reinstall — do not carry forward', () => {
  const vms = [{ name: 'a', os_detected: false, os_type: 'Linux', os_version: null, os_build: null }];
  const prev = [{ name: 'a', os_type: 'Windows', os_version: 'Windows Server 2016', os_build: '14393' }];
  assert.equal(carryForwardOs(vms, prev, keyFn), 0);
  assert.equal(vms[0].os_version, null);
});

test('carryForwardOs: detected VM never overwritten; build only filled if version unchanged', () => {
  const same = [{ name: 'a', os_detected: true, os_type: 'Linux', os_version: 'Ubuntu 22.04', os_build: null }];
  const prev = [{ name: 'a', os_type: 'Linux', os_version: 'Ubuntu 22.04', os_build: '5.15.0-91-generic' }];
  assert.equal(carryForwardOs(same, prev, keyFn), 1);
  assert.equal(same[0].os_build, '5.15.0-91-generic');

  const upgraded = [{ name: 'a', os_detected: true, os_type: 'Linux', os_version: 'Ubuntu 24.04', os_build: null }];
  assert.equal(carryForwardOs(upgraded, prev, keyFn), 0);
  assert.equal(upgraded[0].os_build, null);
});

test('carryForwardOs: ambiguous previous keys (duplicate VM names) are ignored', () => {
  const vms = [{ name: 'dup', os_detected: false, os_type: null, os_version: null, os_build: null }];
  const prev = [
    { name: 'dup', os_type: 'Linux',   os_version: 'A', os_build: '1' },
    { name: 'dup', os_type: 'Windows', os_version: 'B', os_build: '2' },
  ];
  assert.equal(carryForwardOs(vms, prev, keyFn), 0);
});
