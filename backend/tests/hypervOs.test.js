const test = require('node:test');
const assert = require('node:assert/strict');
const { parseVMs, normalizeGuestOs, DISCOVERY_SCRIPT } = require('../src/services/hypervService');

test('Windows via KVP: build from OSBuildNumber, version is the OS name', () => {
  assert.deepEqual(
    normalizeGuestOs({ name: 'Windows Server 2019 Standard', version: '10.0.17763', build: '17763', source: 'kvp' }),
    { os_name: 'Windows Server 2019 Standard', os_type: 'Windows', os_version: 'Windows Server 2019 Standard', os_build: '17763' });
});

test('Windows: build falls back to the tail of the dotted version', () => {
  const r = normalizeGuestOs({ name: 'Windows 11 Pro', version: '10.0.22631', build: '', source: 'kvp' });
  assert.equal(r.os_build, '22631');
});

test('Windows via WMI: always Windows, even if the caption were odd', () => {
  const r = normalizeGuestOs({ name: 'Microsoft Windows Server 2016 Datacenter', version: '10.0.14393', build: '14393', source: 'wmi' });
  assert.deepEqual([r.os_type, r.os_build], ['Windows', '14393']);
});

test('Linux via KVP: distro + distro version, kernel as build', () => {
  const r = normalizeGuestOs({ name: 'Ubuntu', version: '20.04', build: '5.4.0-42-generic', source: 'kvp' });
  assert.deepEqual([r.os_type, r.os_version, r.os_build], ['Linux', 'Ubuntu 20.04', '5.4.0-42-generic']);
});

test('Linux via KVP: OSVersion that merely repeats the kernel is not shown as the OS version', () => {
  const same = normalizeGuestOs({ name: 'Ubuntu', version: '5.4.0-42-generic', build: '5.4.0-42-generic', source: 'kvp' });
  assert.deepEqual([same.os_version, same.os_build], ['Ubuntu', '5.4.0-42-generic']);

  const kernelOnlyInVersion = normalizeGuestOs({ name: 'CentOS Linux', version: '3.10.0-1160.el7.x86_64', build: '', source: 'kvp' });
  assert.deepEqual([kernelOnlyInVersion.os_version, kernelOnlyInVersion.os_build], ['CentOS Linux', '3.10.0-1160.el7.x86_64']);
});

test('Linux via KVP: version already contained in the name is not duplicated', () => {
  const r = normalizeGuestOs({ name: 'Ubuntu 20.04.6 LTS', version: '20.04', build: '5.15.0-91-generic', source: 'kvp' });
  assert.equal(r.os_version, 'Ubuntu 20.04.6 LTS');
});

test('KVP distro we do not recognise is still Linux (only Linux/FreeBSD run a KVP daemon)', () => {
  const r = normalizeGuestOs({ name: 'Zorin OS', version: '17', build: '6.5.0-generic', source: 'kvp' });
  assert.equal(r.os_type, 'Linux');
});

test('nothing reachable -> Unknown with null version/build', () => {
  assert.deepEqual(normalizeGuestOs({ name: '', version: '', build: '', source: '' }),
    { os_name: null, os_type: 'Unknown', os_version: null, os_build: null });
});

test('parseVMs maps the script output (incl. os_detected flag)', () => {
  const raw = JSON.stringify([
    { VmId: 'a', Name: 'win', State: 'Running', OsName: 'Windows Server 2019 Standard', OsVersion: '10.0.17763', OsBuild: '17763', OsSource: 'kvp' },
    { VmId: 'b', Name: 'off', State: 'Off', OsName: '', OsVersion: '', OsBuild: '', OsSource: '' },
  ]);
  const [w, o] = parseVMs(raw);
  assert.deepEqual([w.os_type, w.os_version, w.os_build, w.os_detected], ['Windows', 'Windows Server 2019 Standard', '17763', true]);
  assert.deepEqual([o.os_type, o.os_version, o.os_build, o.os_detected], ['Unknown', null, null, false]);
});

test('the PowerShell script still asks for the KVP data and returns the OS fields', () => {
  for (const needle of ['Msvm_KvpExchangeComponent', 'GuestIntrinsicExchangeItems', 'OSBuildNumber', 'OsBuild', 'OsVersion', 'OsSource']) {
    assert.ok(DISCOVERY_SCRIPT.includes(needle), `script should contain ${needle}`);
  }
  // template-literal escaping: the namespace must reach PowerShell with single backslashes
  assert.ok(DISCOVERY_SCRIPT.includes('root\\virtualization\\v2'));
});
