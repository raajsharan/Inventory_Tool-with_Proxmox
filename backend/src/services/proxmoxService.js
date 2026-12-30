/**
 * proxmoxService.js
 * -----------------
 * Connects to Proxmox VE (port 8006) and Proxmox Datacenter Manager / PDM (port 8007)
 * via the Proxmox REST API.  Collects VMs (QEMU/KVM) and containers (LXC):
 * name, node, status, IPs, OS, CPU/memory, disk, snapshots, tags, pool.
 *
 * Auth supports:
 *  - Ticket (password): POST /api2/json/access/ticket → PVEAuthCookie
 *  - API Token: Authorization: PVEAPIToken=user@realm!tokenid=secret (no session needed)
 */

const https = require('https');
const { isBlank, normalizeOsFamily, correctWindowsProductName } = require('../utils/osInfo');

class ProxmoxAuthError extends Error {}
class ProxmoxConnectionError extends Error {}

// ---------------------------------------------------------------------------
// Low-level HTTPS helper
// ---------------------------------------------------------------------------

function makeAgent(verifySSL) {
  return new https.Agent({ rejectUnauthorized: !!verifySSL });
}

function httpsReq({ hostname, port, path, method = 'GET', headers = {}, body, bodyType, verifySSL }) {
  return new Promise((resolve, reject) => {
    const agent = makeAgent(verifySSL);
    let bodyBuf = null;
    let contentType = 'application/json';

    if (body) {
      if (bodyType === 'form') {
        const str = new URLSearchParams(body).toString();
        bodyBuf = Buffer.from(str);
        contentType = 'application/x-www-form-urlencoded';
      } else {
        bodyBuf = Buffer.from(JSON.stringify(body));
      }
    }

    const req = https.request(
      {
        hostname, port, path, method, agent,
        // Passed here (socket-creation time) rather than via req.setTimeout()
        // after the fact — that only reliably applies once a socket is
        // already connected, so a hung DNS lookup or TCP handshake (e.g. a
        // firewall silently dropping packets) would never trip it, leaving
        // the request to hang until an upstream reverse proxy times out
        // instead (surfacing as an opaque 504 with no useful message).
        timeout: 10000,
        headers: {
          ...(bodyBuf ? { 'Content-Type': contentType, 'Content-Length': bodyBuf.length } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', err =>
      reject(new ProxmoxConnectionError(`Cannot reach ${hostname}:${port} — ${err.message}`))
    );
    req.on('timeout', () => req.destroy(new ProxmoxConnectionError(`Timed out reaching ${hostname}:${port} after 10s`)));
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function parseData(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed?.data !== undefined ? parsed.data : parsed;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Authenticated GET helpers
// ---------------------------------------------------------------------------

async function getWithTicket(hostname, port, path, ticket, verifySSL) {
  const { status, body } = await httpsReq({
    hostname, port, path, method: 'GET',
    headers: { Cookie: `PVEAuthCookie=${ticket}` },
    verifySSL,
  });
  if (status === 401 || status === 403) throw new ProxmoxAuthError(`Unauthorized at ${path}`);
  if (status >= 400) {
    console.warn(`[proxmox] GET ${path} on ${hostname}:${port} returned HTTP ${status}`);
    return null;
  }
  return parseData(body);
}

async function getWithToken(hostname, port, path, tokenId, tokenSecret, verifySSL) {
  const { status, body } = await httpsReq({
    hostname, port, path, method: 'GET',
    headers: { Authorization: `PVEAPIToken=${tokenId}=${tokenSecret}` },
    verifySSL,
  });
  if (status === 401 || status === 403) throw new ProxmoxAuthError(`Unauthorized at ${path}`);
  if (status >= 400) {
    console.warn(`[proxmox] GET ${path} on ${hostname}:${port} returned HTTP ${status}`);
    return null;
  }
  return parseData(body);
}

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

async function createTicket(hostname, port, username, realm, password, verifySSL) {
  const { status, body } = await httpsReq({
    hostname, port,
    path: '/api2/json/access/ticket',
    method: 'POST',
    body: { username: `${username}@${realm}`, password },
    bodyType: 'form',
    verifySSL,
  });
  if (status === 401) throw new ProxmoxAuthError(`Invalid credentials for ${username}@${realm}@${hostname}`);
  if (status !== 200) throw new ProxmoxConnectionError(`Failed to authenticate: HTTP ${status}`);
  const data = parseData(body);
  if (!data?.ticket) throw new ProxmoxAuthError('No ticket returned from Proxmox');
  return data.ticket;
}

// ---------------------------------------------------------------------------
// IP/MAC/disk extraction helpers
// ---------------------------------------------------------------------------

function extractQemuIPs(agentNet) {
  if (!agentNet) return ['Not Available'];
  const ifaces = agentNet.result || (Array.isArray(agentNet) ? agentNet : []);
  const ips = new Set();
  for (const iface of ifaces) {
    if ((iface.name || '') === 'lo') continue;
    for (const addr of (iface['ip-addresses'] || [])) {
      const ip = addr['ip-address'];
      if (ip && !ip.startsWith('127.') && !ip.startsWith('169.254') &&
          !ip.startsWith('fe80') && ip !== '::1') {
        ips.add(ip);
      }
    }
  }
  return ips.size ? [...ips] : ['Not Available'];
}

function extractLxcIPs(config) {
  if (!config) return ['Not Available'];
  const ips = new Set();
  for (const key of Object.keys(config)) {
    if (!key.startsWith('net')) continue;
    const val = config[key];
    if (typeof val !== 'string') continue;
    // net0 = name=eth0,bridge=vmbr0,ip=192.168.1.5/24,...
    const m = val.match(/(?:^|,)ip=([^,/]+)/);
    if (m && m[1] !== 'dhcp' && m[1] !== 'manual' && m[1] !== 'static') {
      ips.add(m[1]);
    }
  }
  return ips.size ? [...ips] : ['Not Available'];
}

function extractQemuHostname(agentHost) {
  const name = agentHost?.result?.['host-name'];
  return name && typeof name === 'string' ? name : null;
}

function extractNetMacs(config) {
  if (!config) return [];
  const macs = new Set();
  const macRe = /[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}/;
  for (const key of Object.keys(config)) {
    if (!key.startsWith('net')) continue;
    const val = config[key];
    if (typeof val !== 'string') continue;
    // QEMU:  net0: virtio=AA:BB:CC:DD:EE:FF,bridge=vmbr0,firewall=1
    // LXC:   net0: name=eth0,bridge=vmbr0,hwaddr=AA:BB:CC:DD:EE:FF,ip=192.168.1.5/24,...
    const m = val.match(macRe);
    if (m) macs.add(m[0].toUpperCase());
  }
  return [...macs];
}

function estimateQemuDiskGb(config) {
  if (!config) return null;
  for (const key of Object.keys(config)) {
    if (!/^(scsi|virtio|sata|ide|efidisk|tpmstate)\d+$/.test(key)) continue;
    const val = config[key];
    if (typeof val !== 'string') continue;
    const m = val.match(/size=(\d+(?:\.\d+)?)([KMGT]?)/i);
    if (!m) continue;
    const n = parseFloat(m[1]);
    const u = (m[2] || 'G').toUpperCase();
    if (u === 'G') return Math.round(n * 100) / 100;
    if (u === 'T') return Math.round(n * 1024 * 100) / 100;
    if (u === 'M') return Math.round(n / 1024 * 100) / 100;
  }
  return null;
}

function estimateLxcDiskGb(config) {
  if (!config?.rootfs || typeof config.rootfs !== 'string') return null;
  const m = config.rootfs.match(/size=(\d+(?:\.\d+)?)([KMGT]?)/i);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const u = (m[2] || 'G').toUpperCase();
  if (u === 'G') return Math.round(n * 100) / 100;
  if (u === 'T') return Math.round(n * 1024 * 100) / 100;
  return null;
}

function processSnapshots(snaps) {
  const filtered = Array.isArray(snaps) ? snaps.filter(s => s.name !== 'current') : [];
  if (!filtered.length) return { snapshot_count: 0, snapshot_oldest: null };
  let oldest = null;
  for (const s of filtered) {
    const t = s.snaptime ? new Date(s.snaptime * 1000) : null;
    if (t && (!oldest || t < oldest)) oldest = t;
  }
  return {
    snapshot_count: filtered.length,
    snapshot_oldest: oldest ? oldest.toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : null,
  };
}

function parseTags(tagStr) {
  if (!tagStr) return [];
  return tagStr.split(/[;,]/).map(t => t.trim()).filter(Boolean);
}

// Labels for the VM's *configured* guest-OS type (the "Guest OS" picker in the
// Proxmox UI). That's what the admin chose, not what's installed — it's only
// the fallback when the QEMU guest agent can't tell us the real OS. win10 and
// win11 cover the server releases too, as in the Proxmox UI.
const OS_TYPE_MAP = {
  l24: 'Linux 2.4', l26: 'Linux', wxp: 'Windows XP',
  w2k: 'Windows 2000', w2k3: 'Windows Server 2003', w2k8: 'Windows Server 2008',
  wvista: 'Windows Vista', win7: 'Windows 7', win8: 'Windows 8',
  win10: 'Windows 10/2016/2019', win11: 'Windows 11/2022/2025', solaris: 'Solaris', other: 'Other',
};

// ostype -> OS family. Proxmox's own codes (l26, win10, w2k8 ...) don't match
// the generic classifier, so the Linux/Windows families are handled here.
function familyFromConfigOstype(ostype) {
  if (!ostype) return null;
  if (/^l2[46]$/.test(ostype)) return 'Linux';
  if (/^(win|w2k|wvista|wxp)/.test(ostype)) return 'Windows';
  return normalizeOsFamily(ostype);
}

// LXC "ostype" is the container's distro.
const LXC_DISTRO_LABELS = {
  ubuntu: 'Ubuntu', debian: 'Debian', devuan: 'Devuan', centos: 'CentOS', fedora: 'Fedora',
  opensuse: 'openSUSE', archlinux: 'Arch Linux', alpine: 'Alpine Linux', gentoo: 'Gentoo',
  nixos: 'NixOS', unmanaged: null,
};

// QEMU guest agent `get-osinfo` result, e.g.
//   Windows: { id:'mswindows', name:'Microsoft Windows', 'pretty-name':'Windows Server 2019 Standard',
//              'kernel-release':'17763', 'kernel-version':'10.0', ... }
//   Linux:   { id:'ubuntu', name:'Ubuntu', 'pretty-name':'Ubuntu 20.04.1 LTS',
//              'kernel-release':'5.4.0-42-generic', ... }
// kernel-release is the build number on Windows and the kernel release on Linux.
function parseAgentOsInfo(info) {
  const r = info?.result;
  if (!r || typeof r !== 'object') return null;
  const str = (v) => (isBlank(v) ? null : String(v).trim());
  const osBuild   = str(r['kernel-release']);
  // The agent echoes the registry ProductName, which still says "Windows 10"
  // on Windows 11 — the build number settles it.
  const osVersion = correctWindowsProductName(
    str(r['pretty-name']) || str([r.name, r.version].filter(v => !isBlank(v)).join(' ')),
    osBuild
  );
  if (!osVersion && !osBuild) return null;
  return {
    os_type:    normalizeOsFamily(r.id, r.name, r['pretty-name']),
    os_version: osVersion,
    os_build:   osBuild,
  };
}

// node `status.kversion` is e.g. "Linux 6.8.12-4-pve #1 SMP PREEMPT_DYNAMIC PMX 6.8.12-4 (...)".
function kernelRelease(kversion) {
  if (!kversion) return null;
  const m = String(kversion).match(/^\S+\s+(\S+)/);
  return m ? m[1] : String(kversion).trim() || null;
}

// ---------------------------------------------------------------------------
// Node hardware/network extraction helpers
// ---------------------------------------------------------------------------

// Proxmox's /nodes/{node}/network endpoint reflects /etc/network/interfaces
// config, not live link state, and rarely exposes a physical NIC's MAC
// (only interfaces with an explicit "hwaddress" override do). Best-effort:
// prefer the management bridge (vmbr0) if active and addressed, else the
// first active+addressed interface found.
function parseNodeNetwork(ifaces) {
  if (!Array.isArray(ifaces)) return { ip: null, mac: null };
  const candidates = ifaces.filter(i => i.active && i.address);
  const primary = candidates.find(i => i.iface === 'vmbr0') || candidates[0];
  return {
    ip:  primary?.address || null,
    mac: primary?.hwaddress || primary?.mac || null,
  };
}

function parseNodeStatus(status) {
  if (!status) return {};
  const cpu = status.cpuinfo || {};
  const mem  = status.memory || {};
  const disk = status.rootfs || {};
  return {
    cpu_model:      cpu.model || null,
    cpu_cores:      cpu.cores   ? Number(cpu.cores)   : null,
    cpu_sockets:    cpu.sockets ? Number(cpu.sockets) : null,
    // status.cpu is a 0-1 fraction of current usage across all cores —
    // unrelated to cpuinfo (capacity); Proxmox reports both separately.
    cpu_usage_pct:  status.cpu != null ? Math.round(Number(status.cpu) * 1000) / 10 : null,
    memory_mb:      mem.total ? Math.round(mem.total / 1048576) : null,
    memory_used_mb: mem.used  ? Math.round(mem.used  / 1048576) : null,
    disk_total_gb:  disk.total ? Math.round(disk.total / 1073741824 * 10) / 10 : null,
    disk_used_gb:   disk.used  ? Math.round(disk.used  / 1073741824 * 10) / 10 : null,
    uptime_seconds: status.uptime || 0,
    os_version:     status.pveversion || null,
    kernel_version: status.kversion || null,
  };
}

// ---------------------------------------------------------------------------
// Main discovery — Proxmox VE (ticket or token)
// ---------------------------------------------------------------------------

async function discoverVE(hostname, port, getter, verifySSL) {
  const nodes = await getter('/api2/json/nodes');
  if (!Array.isArray(nodes)) throw new Error('Could not retrieve nodes from Proxmox');

  const CONCURRENCY = 10;
  const inventory = [];
  const nodesOut = [];

  // Proxmox's entry-point host proxies /nodes/{node}/... requests to
  // other cluster members transparently — querying every node's qemu/lxc
  // lists through the single configured connection is reliable in
  // practice (confirmed against real multi-node clusters), so there's no
  // need to open a second, separate connection per node. An earlier
  // attempt to "optimize" this by connecting directly to each node's own
  // name caused false-empty discovery runs on standalone hosts whose
  // node name isn't a resolvable network address.
  for (const nodeInfo of nodes) {
    const node = nodeInfo.node;
    if (!node) continue;

    const [qemuList, lxcList, nodeStatus, nodeNetwork] = await Promise.all([
      getter(`/api2/json/nodes/${node}/qemu`).then(r => Array.isArray(r) ? r : []),
      getter(`/api2/json/nodes/${node}/lxc`).then(r => Array.isArray(r) ? r : []),
      getter(`/api2/json/nodes/${node}/status`).catch(() => null),
      getter(`/api2/json/nodes/${node}/network`).catch(() => null),
    ]);
    if (qemuList.length === 0 && lxcList.length === 0) {
      console.warn(`[proxmox] node ${node} returned 0 QEMU VMs and 0 LXC containers — check server logs above for a swallowed HTTP error if VMs are expected`);
    }
    let nodeSnapshotCount = 0;
    // LXC containers share the node's kernel — that IS their kernel release.
    const nodeKernel = kernelRelease(parseNodeStatus(nodeStatus).kernel_version);

    // QEMU VMs
    for (let i = 0; i < qemuList.length; i += CONCURRENCY) {
      const batch = qemuList.slice(i, i + CONCURRENCY);
      const results = await Promise.all(batch.map(async (vm) => {
        try {
          const vmid = vm.vmid;
          const base  = `/api2/json/nodes/${node}/qemu/${vmid}`;
          const [config, snaps, agentNet, agentHost] = await Promise.all([
            getter(`${base}/config`),
            getter(`${base}/snapshot`),
            // Requires QEMU guest agent installed+enabled in the guest AND
            // "QEMU Guest Agent" ticked in the VM's Options — best-effort,
            // silently unavailable on VMs without it. A 500 ("agent not
            // running") is already logged by getWithTicket/getWithToken; a
            // thrown auth error (403 — the API user lacking VM.Monitor) was
            // previously swallowed with no trace at all, so log it here too.
            vm.status === 'running'
              ? getter(`${base}/agent/network-get-interfaces`).catch(err => {
                  console.warn(`[proxmox] agent/network-get-interfaces failed for VM ${vmid}@${node}: ${err.message}`);
                  return null;
                })
              : null,
            vm.status === 'running'
              ? getter(`${base}/agent/get-host-name`).catch(err => {
                  console.warn(`[proxmox] agent/get-host-name failed for VM ${vmid}@${node}: ${err.message}`);
                  return null;
                })
              : null,
          ]);
          const { snapshot_count, snapshot_oldest } = processSnapshots(snaps);

          // Real guest OS (name/version/build) needs the guest agent. Only ask
          // when the agent already answered one of the calls above — a VM
          // without a working agent would otherwise cost an extra failing
          // request (and a log line) every run.
          let guestOs = null;
          if (vm.status === 'running' && (agentHost?.result || agentNet?.result)) {
            const osInfo = await getter(`${base}/agent/get-osinfo`).catch(err => {
              console.warn(`[proxmox] agent/get-osinfo failed for VM ${vmid}@${node}: ${err.message}`);
              return null;
            });
            guestOs = parseAgentOsInfo(osInfo);
          }
          // Fallback: the VM's *configured* OS type (what the admin picked).
          const cfgFamily = familyFromConfigOstype(config?.ostype);
          const cfgLabel  = OS_TYPE_MAP[config?.ostype];

          return {
            vmid,
            name:            vm.name || `VM-${vmid}`,
            hostname:        extractQemuHostname(agentHost),
            vm_type:         'qemu',
            node,
            status:          vm.status || 'stopped',
            cpu_count:       config?.cores ? (config.cores * (config.sockets || 1)) : (vm.cpus || null),
            memory_mb:       config?.memory || (vm.maxmem ? Math.round(vm.maxmem / 1048576) : null),
            disk_gb:         estimateQemuDiskGb(config),
            ips:             extractQemuIPs(agentNet),
            macs:            extractNetMacs(config),
            os_type:         guestOs?.os_type || cfgFamily,
            os_version:      guestOs?.os_version || (cfgLabel && cfgLabel !== cfgFamily ? cfgLabel : null),
            os_build:        guestOs?.os_build || null,
            os_detected:     !!guestOs,
            uptime_seconds:  vm.uptime || 0,
            is_template:     !!(vm.template || config?.template),
            snapshot_count,
            snapshot_oldest,
            tags:            parseTags(config?.tags || vm.tags),
            pool:            vm.pool || null,
            cluster:         null,
          };
        } catch (err) {
          console.warn(`[proxmox] skipping QEMU ${vm.vmid}@${node}: ${err.message}`);
          return null;
        }
      }));
      for (const r of results) if (r) { inventory.push(r); nodeSnapshotCount += r.snapshot_count || 0; }
    }

    // LXC containers
    for (let i = 0; i < lxcList.length; i += CONCURRENCY) {
      const batch = lxcList.slice(i, i + CONCURRENCY);
      const results = await Promise.all(batch.map(async (ct) => {
        try {
          const vmid = ct.vmid;
          const base  = `/api2/json/nodes/${node}/lxc/${vmid}`;
          const [config, snaps] = await Promise.all([
            getter(`${base}/config`),
            getter(`${base}/snapshot`),
          ]);
          const { snapshot_count, snapshot_oldest } = processSnapshots(snaps);
          return {
            vmid,
            name:            ct.name || `CT-${vmid}`,
            hostname:        config?.hostname || null,
            vm_type:         'lxc',
            node,
            status:          ct.status || 'stopped',
            cpu_count:       config?.cores || ct.cpus || null,
            memory_mb:       config?.memory || (ct.maxmem ? Math.round(ct.maxmem / 1048576) : null),
            disk_gb:         estimateLxcDiskGb(config),
            ips:             extractLxcIPs(config),
            macs:            extractNetMacs(config),
            // Containers are always Linux. The API only exposes the distro
            // (no release), so os_version is the distro name; the kernel is
            // the node's.
            os_type:         'Linux',
            os_version:      LXC_DISTRO_LABELS[config?.ostype] ?? (config?.ostype || null),
            os_build:        nodeKernel,
            os_detected:     false,
            uptime_seconds:  ct.uptime || 0,
            is_template:     !!(ct.template || config?.template),
            snapshot_count,
            snapshot_oldest,
            tags:            parseTags(config?.tags || ct.tags),
            pool:            ct.pool || null,
            cluster:         null,
          };
        } catch (err) {
          console.warn(`[proxmox] skipping LXC ${ct.vmid}@${node}: ${err.message}`);
          return null;
        }
      }));
      for (const r of results) if (r) { inventory.push(r); nodeSnapshotCount += r.snapshot_count || 0; }
    }

    const netInfo    = parseNodeNetwork(nodeNetwork);
    const statusInfo = parseNodeStatus(nodeStatus);
    nodesOut.push({
      node,
      status:         nodeInfo.status || 'unknown',
      ip_address:     netInfo.ip,
      mac_address:    netInfo.mac,
      os_type:        'Proxmox VE',
      os_version:     statusInfo.os_version || null,
      kernel_version: statusInfo.kernel_version || null,
      cpu_model:      statusInfo.cpu_model || null,
      cpu_cores:      statusInfo.cpu_cores || null,
      cpu_sockets:    statusInfo.cpu_sockets || null,
      cpu_usage_pct:  statusInfo.cpu_usage_pct ?? null,
      memory_mb:      statusInfo.memory_mb || (nodeInfo.maxmem ? Math.round(nodeInfo.maxmem / 1048576) : null),
      memory_used_mb: statusInfo.memory_used_mb ?? null,
      disk_total_gb:  statusInfo.disk_total_gb ?? null,
      disk_used_gb:   statusInfo.disk_used_gb ?? null,
      uptime_seconds: statusInfo.uptime_seconds || nodeInfo.uptime || 0,
      vm_count:       qemuList.length + lxcList.length,
      snapshot_count: nodeSnapshotCount,
    });
  }

  return { vms: inventory, nodes: nodesOut };
}

// ---------------------------------------------------------------------------
// PDM discovery — tries aggregated PDM endpoints; falls back to VE style
// ---------------------------------------------------------------------------

async function discoverPDM(hostname, port, getter) {
  // PDM exposes aggregated cluster resources; try that first
  const resources = await getter('/api2/json/resources/vms').catch(() => null);
  if (Array.isArray(resources) && resources.length > 0) {
    // PDM's aggregated endpoint has no per-node hardware/network detail —
    // that's only available by querying each remote's own VE API directly.
    const vms = resources.map(vm => ({
      vmid:            vm.vmid,
      name:            vm.name || `VM-${vm.vmid}`,
      vm_type:         vm.type || 'qemu',
      node:            vm.node,
      status:          vm.status || 'stopped',
      cpu_count:       vm.cpus || null,
      memory_mb:       vm.maxmem ? Math.round(vm.maxmem / 1048576) : null,
      disk_gb:         vm.maxdisk ? Math.round(vm.maxdisk / 1073741824 * 100) / 100 : null,
      ips:             ['Not Available'],
      macs:            [],
      // PDM's aggregated resources endpoint carries no guest OS data.
      os_type:         null,
      os_version:      null,
      os_build:        null,
      os_detected:     false,
      uptime_seconds:  vm.uptime || 0,
      is_template:     !!vm.template,
      snapshot_count:  0,
      snapshot_oldest: null,
      tags:            parseTags(vm.tags),
      pool:            vm.pool || null,
      cluster:         vm.remote || vm.cluster || null,
    }));
    return { vms, nodes: [] };
  }
  // Fallback: treat PDM like a VE node
  return discoverVE(hostname, port, getter, false);
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

// Builds an authenticated getter for a given host — either a token-based
// getter (stateless) or a ticket-based one (re-authenticates once on 401).
// Shared by the entry-point connection and by discoverVE's per-node direct
// connection attempts, so both go through the same auth/retry logic.
async function makeGetter(host, port, username, realm, password, verifySSL, tokenId = null, tokenSecret = null) {
  if (tokenId && tokenSecret) {
    return path => getWithToken(host, port, path, tokenId, tokenSecret, verifySSL);
  }
  let ticket = await createTicket(host, port, username, realm, password, verifySSL);
  return async (path) => {
    try {
      return await getWithTicket(host, port, path, ticket, verifySSL);
    } catch (e) {
      if (!(e instanceof ProxmoxAuthError)) throw e;
      ticket = await createTicket(host, port, username, realm, password, verifySSL);
      return await getWithTicket(host, port, path, ticket, verifySSL);
    }
  };
}

async function discover(host, port, username, realm, password, verifySSL, hostType = 've', tokenId = null, tokenSecret = null) {
  const getter = await makeGetter(host, port, username, realm, password, verifySSL, tokenId, tokenSecret);

  if (hostType === 'pdm') return discoverPDM(host, port, getter);
  return discoverVE(host, port, getter, verifySSL);
}

module.exports = { discover, ProxmoxAuthError, ProxmoxConnectionError };
