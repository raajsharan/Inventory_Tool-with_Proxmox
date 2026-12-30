/**
 * osInfo.js
 * ---------
 * Shared guest-OS helpers for the VMware / Proxmox / Hyper-V discovery
 * services, so all three report the same three fields with the same meaning:
 *
 *   os_type    — OS family: "Windows", "Linux", "macOS", "Solaris", "FreeBSD", "Other"
 *   os_version — human-readable OS name/version, e.g. "Windows Server 2019 Standard",
 *                "Ubuntu 20.04.6 LTS"
 *   os_build   — Windows: build number (e.g. "17763")
 *                Linux:   kernel release (e.g. "5.4.0-42-generic")
 *
 * Discovery also sets a transient `os_detected` flag (never stored) saying
 * whether the values came from the live guest (guest agent / KVP / VMware
 * Tools) rather than static VM config. carryForwardOs() uses it to keep the
 * last known values for VMs that are powered off or whose agent is silent.
 */

'use strict';

// "Nothing usable" — VMware historically stores the literal 'Not Available'.
function isBlank(v) {
  if (v == null) return true;
  return /^(|not available|unknown|n\/a)$/i.test(String(v).trim());
}

const clean = (v) => (isBlank(v) ? null : String(v).trim());

function classifyFamily(s) {
  s = String(s || '').toLowerCase();
  if (!s.trim()) return null;
  if (/darwin|mac\s?os|os\s?x/.test(s))                                   return 'macOS';
  if (/solaris/.test(s))                                                  return 'Solaris';
  if (/freebsd/.test(s))                                                  return 'FreeBSD';
  if (/mswindows|windows|\bwin(xp|nt|net|vista|longhorn|2000|me|95|98|31)/.test(s)) return 'Windows';
  if (/linux|ubuntu|debian|centos|rhel|red\s?hat|sles|suse|fedora|photon|coreos|flatcar|almalinux|rocky|alpine|gentoo|mandriva|mandrake|asianux|kylin/.test(s)) return 'Linux';
  return null;
}

/**
 * Map any mix of vendor hints (VMware guestFamily / guestId / identity family,
 * Proxmox ostype / agent id, Hyper-V OS name ...) to a single OS family.
 * Hints are tried in order; the first one that classifies wins. Returns
 * 'Other' when hints were given but none is recognisable, null when none given.
 */
function normalizeOsFamily(...hints) {
  let any = false;
  for (const h of hints) {
    if (isBlank(h)) continue;
    any = true;
    const fam = classifyFamily(h);
    if (fam) return fam;
  }
  return any ? 'Other' : null;
}

/**
 * Parse VMware Tools' `guestinfo.detailed.data` string, e.g.
 *   architecture='X86' bitness='64' buildNumber='17763' distroName='Windows Server 2019 Standard'
 *   distroVersion='10.0.17763' familyName='Windows Server 2019' kernelVersion='17763'
 *   prettyName='Windows Server 2019 Standard'
 * Returns { os_type, os_version, os_build } (any may be null) or null if it
 * contains nothing usable.
 */
function parseGuestinfoDetailed(raw) {
  if (isBlank(raw)) return null;
  const d = {};
  for (const m of String(raw).matchAll(/(\w+)='([^']*)'/g)) d[m[1]] = m[2];
  if (!Object.keys(d).length) return null;

  const os_type = normalizeOsFamily(d.familyName, d.distroName, d.prettyName);
  const os_version = clean(d.prettyName)
    || clean([d.distroName, d.distroVersion].filter(v => !isBlank(v)).join(' '));

  let os_build = null;
  if (os_type === 'Windows') {
    // distroVersion on Windows is "10.0.17763" — the build is its last segment.
    const tail = String(d.distroVersion || '').match(/(\d+)$/);
    os_build = clean(d.buildNumber) || clean(d.kernelVersion) || (tail ? tail[1] : null);
  } else {
    os_build = clean(d.kernelVersion);
  }
  if (!os_version && !os_build) return null;
  return { os_type, os_version, os_build };
}

/**
 * Keep last known OS values for VMs whose live guest data wasn't available
 * this run (powered off, no guest agent / Tools / integration services).
 *
 *  - vm.os_detected === false: reuse the previous run's os_type/os_version/
 *    os_build, provided the previous row carries real detected data (it has a
 *    build) or the current row has no version at all, and the OS family hasn't
 *    changed (a different family means the VM was reinstalled).
 *  - vm.os_detected === true but no build: reuse the previous build only if
 *    the OS version string is unchanged.
 *
 * prevRows are rows from the host's previous successful run. keyFn must give
 * a stable per-VM key; keys that are ambiguous in prevRows are ignored.
 * Mutates vms and returns the number of VMs filled in.
 */
function carryForwardOs(vms, prevRows, keyFn) {
  const prev = new Map();
  const ambiguous = new Set();
  for (const r of prevRows || []) {
    const k = keyFn(r);
    if (k == null) continue;
    if (prev.has(k)) ambiguous.add(k); else prev.set(k, r);
  }
  for (const k of ambiguous) prev.delete(k);

  let filled = 0;
  for (const vm of vms) {
    const k = keyFn(vm);
    const p = k == null ? null : prev.get(k);
    if (!p || (isBlank(p.os_version) && isBlank(p.os_build))) continue;

    if (!vm.os_detected) {
      if (!isBlank(vm.os_type) && !isBlank(p.os_type) && vm.os_type !== p.os_type) continue;
      if (isBlank(p.os_build) && !isBlank(vm.os_version)) continue;   // prev was only a static label
      vm.os_type    = isBlank(vm.os_type) ? p.os_type : vm.os_type;
      vm.os_version = p.os_version;
      vm.os_build   = p.os_build;
      filled++;
    } else if (isBlank(vm.os_build) && !isBlank(p.os_build) && vm.os_version === p.os_version) {
      vm.os_build = p.os_build;
      filled++;
    }
  }
  return filled;
}

/**
 * Windows guests report the registry ProductName, which Microsoft never
 * updated for Windows 11 ("Windows 10 Enterprise" on build 22631) nor, on the
 * first releases, for Windows Server 2025 ("Windows Server 2022 Datacenter" on
 * build 26100). The build number is authoritative — Windows 10 tops out at
 * 19045, Windows 11 starts at 22000, Server 2022 is 20348 and Server 2025 is
 * 26100 — so correct the name from it. Anything that isn't a purely numeric
 * Windows build (Linux kernels, blanks) is returned untouched.
 */
function correctWindowsProductName(version, build) {
  if (isBlank(version) || isBlank(build)) return version;
  const b = String(build).trim();
  if (!/^\d+$/.test(b)) return version;
  const n = parseInt(b, 10);
  if (n >= 26100 && /^Windows Server 2022\b/i.test(version)) return version.replace(/^Windows Server 2022\b/i, 'Windows Server 2025');
  if (n >= 22000 && /^Windows 10\b/i.test(version))          return version.replace(/^Windows 10\b/i, 'Windows 11');
  return version;
}

module.exports = { isBlank, normalizeOsFamily, parseGuestinfoDetailed, carryForwardOs, correctWindowsProductName };
