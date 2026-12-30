/**
 * hypervService.js
 * ----------------
 * Connects to Hyper-V hosts via WinRM by shelling out to PowerShell (pwsh),
 * which handles the Negotiate/Kerberos/NTLM/CredSSP handshake natively.
 *
 * A previous version of this file hand-rolled the WS-Management SOAP
 * protocol directly over HTTP with a custom NTLM implementation. That only
 * ever worked against hosts configured for bare NTLM or Basic auth — the
 * out-of-the-box `Enable-PSRemoting -Force` configuration on modern Windows
 * hosts advertises "Negotiate, Kerberos, CredSSP" (SPNEGO-wrapped), which a
 * bare "Authorization: NTLM ..." header doesn't satisfy, and reimplementing
 * SPNEGO/Kerberos from scratch in Node.js isn't worth it when PowerShell's
 * own WSMan client already does this correctly.
 *
 * Requires PowerShell (pwsh) installed on this server:
 *   https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-linux
 *
 * Also requires the native WSMan client library (pwsh on Linux doesn't ship
 * with WinRM/PSRemoting support out of the box):
 *   sudo pwsh -Command "Set-PSRepository -Name PSGallery -InstallationPolicy Trusted; Install-Module -Name PSWSMan -Scope AllUsers -Force; Install-WSMan"
 *
 * If hosts are authenticated with local accounts (e.g. ".\Administrator")
 * rather than domain/Kerberos accounts, NTLM is used under Negotiate — the
 * Linux WSMan client needs the separate `gss-ntlmssp` GSSAPI plugin for
 * that, since Linux's GSSAPI stack (MIT Kerberos/Heimdal) doesn't include
 * NTLM support by default:
 *   sudo apt install gssntlmssp
 * Without it, connections to non-domain-joined hosts using local admin
 * credentials fail even though PSWSMan itself is correctly installed.
 *
 * On the target Hyper-V host, WinRM must be enabled:
 *   Enable-PSRemoting -Force
 */

const { spawn } = require('child_process');
const { isBlank, normalizeOsFamily } = require('../utils/osInfo');

// ── PowerShell discovery script (runs ON the remote Hyper-V host) ────────────

const DISCOVERY_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'

# Guest OS facts via Hyper-V's KVP data exchange (the integration service that
# runs inside the guest and publishes OSName / OSVersion / OSBuildNumber ...).
# Read from the HOST's WMI (root\\virtualization\\v2), so it needs no DNS
# resolution of the VM name, no DCOM to the guest, and works for Linux guests
# running hv_kvp_daemon as well as Windows. Only meaningful for running VMs.
function Get-GuestKvp([string]$vmId) {
  $items = @{}
  try {
    $cs  = Get-CimInstance -Namespace 'root\\virtualization\\v2' -ClassName Msvm_ComputerSystem -Filter ("Name='" + $vmId + "'") -ErrorAction Stop
    $kvp = Get-CimAssociatedInstance -InputObject $cs -ResultClassName Msvm_KvpExchangeComponent -ErrorAction Stop
    foreach ($raw in @($kvp.GuestIntrinsicExchangeItems)) {
      $xml = [xml]$raw
      $n = $xml.SelectSingleNode("/INSTANCE/PROPERTY[@NAME='Name']/VALUE")
      $d = $xml.SelectSingleNode("/INSTANCE/PROPERTY[@NAME='Data']/VALUE")
      if ($n -and $d) { $items[$n.InnerText] = $d.InnerText }
    }
  } catch {}
  return $items
}

$vms = Get-VM | ForEach-Object {
  $vm = $_
  $adapters = Get-VMNetworkAdapter -VM $vm
  $ips  = @($adapters | ForEach-Object { $_.IPAddresses } | Where-Object { $_ -match '^\\d' })
  $macs = @($adapters | ForEach-Object { $_.MacAddress })
  $snaps  = @(Get-VMSnapshot -VM $vm)
  $oldest = if ($snaps.Count -gt 0) { ($snaps | Sort-Object CreationTime | Select-Object -First 1).CreationTime.ToString('o') } else { $null }
  $disks  = @(Get-VMHardDiskDrive -VM $vm)
  $diskGB = 0
  foreach ($d in $disks) { try { $diskGB += (Get-VHD -Path $d.Path).FileSize / 1GB } catch {} }
  $osName = ''
  $osVersion = ''
  $osBuild = ''
  $osSource = ''
  $hostName = ''
  # Only query the guest OS over the network for running VMs — a WMI call
  # to a powered-off VM's hostname has nothing to respond and hangs until a
  # slow RPC/DCOM timeout, which for several off VMs in a row can blow past
  # the whole session's operation timeout and abort discovery partway
  # through (silently dropping every VM after the one that was mid-timeout).
  if ($vm.State.ToString() -eq 'Running') {
    $kv = Get-GuestKvp $vm.VMId.ToString()
    if ($kv['OSName']) {
      $osName = $kv['OSName']; $osVersion = $kv['OSVersion']; $osBuild = $kv['OSBuildNumber']; $osSource = 'kvp'
    } else {
      # No integration services data — Windows guests can still be asked over
      # WMI by VM name (the original method; Linux has no WMI to answer).
      try { $info = Get-WmiObject -Class Win32_OperatingSystem -ComputerName $vm.VMName -ErrorAction Stop; $osName = $info.Caption; $osVersion = $info.Version; $osBuild = $info.BuildNumber; $osSource = 'wmi' } catch {}
    }
    try { $cs = Get-WmiObject -Class Win32_ComputerSystem -ComputerName $vm.VMName -ErrorAction Stop; $hostName = $cs.Name } catch {}
  }
  [PSCustomObject]@{
    VmId           = $vm.VMId.ToString()
    Name           = $vm.VMName
    HostName       = $hostName
    State          = $vm.State.ToString()
    Generation     = $vm.Generation
    CpuCount       = $vm.ProcessorCount
    MemoryMB       = [math]::Round($vm.MemoryStartup / 1MB)
    MemoryType     = if ($vm.DynamicMemoryEnabled) { 'Dynamic' } else { 'Static' }
    DiskGB         = [math]::Round($diskGB, 2)
    IPs            = $ips
    MacAddresses   = $macs
    OsName         = $osName
    OsVersion      = $osVersion
    OsBuild        = $osBuild
    OsSource       = $osSource
    UptimeSeconds  = [math]::Round($vm.Uptime.TotalSeconds)
    SnapshotCount  = $snaps.Count
    SnapshotOldest = $oldest
  }
}
# Return the raw collection — do NOT ConvertTo-Json here. The outer wrapper
# script (buildWrapperScript) already serializes whatever this scriptblock
# returns via Invoke-Command; converting to JSON here too double-encodes it
# into a JSON string of a JSON string, which JSON.parse() on the Node side
# then unwraps into a single opaque string (not the VM array), collapsing
# every discovered VM into one blank record.
@($vms)
`;

// A Linux kernel release (as opposed to a distro version like "20.04").
const KERNEL_LIKE_RE = /-(generic|azure|amd64|aws|gcp|kvm|lowlatency|oem|pve)\b|\.el\d|\.fc\d|\.x86_64$/i;

/**
 * Turn the raw guest-OS strings the PowerShell script returns into the three
 * standard fields (see utils/osInfo.js). `source` says where they came from:
 *   'kvp' — Hyper-V KVP data exchange. Windows publishes OSName
 *           "Windows Server 2019 Standard", OSVersion "10.0.17763",
 *           OSBuildNumber "17763". Linux (hv_kvp_daemon) publishes the distro
 *           as OSName and the kernel release as OSBuildNumber; what it puts in
 *           OSVersion varies by kernel/distro (sometimes the kernel again).
 *   'wmi' — Win32_OperatingSystem of a Windows guest (Caption/Version/BuildNumber).
 *   ''    — nothing reachable (VM off, or no integration services).
 */
function normalizeGuestOs({ name, version, build, source }) {
  const s = (v) => (isBlank(v) ? '' : String(v).trim());
  name = s(name); version = s(version); build = s(build);
  if (!name && !build) return { os_name: null, os_type: 'Unknown', os_version: null, os_build: null };

  let family = normalizeOsFamily(name);
  if (source === 'wmi') family = 'Windows';                              // only Windows answers WMI
  else if (source === 'kvp' && family === 'Other') family = 'Linux';     // only Linux/FreeBSD run a KVP daemon

  if (family === 'Windows') {
    const tail = version.match(/(\d+)$/);                                // "10.0.17763" -> 17763
    return { os_name: name, os_type: family, os_version: name,
             os_build: build || (tail ? tail[1] : null) };
  }

  // Linux / other: "<distro> <distro version>", unless OSVersion is really the
  // kernel release or is already part of the name.
  const versionIsKernel = version && (version === build || KERNEL_LIKE_RE.test(version));
  const parts = [name];
  if (version && !versionIsKernel && !name.includes(version)) parts.push(version);
  return { os_name: name, os_type: family || 'Unknown', os_version: parts.join(' ') || null,
           os_build: build || (versionIsKernel ? version : null) || null };
}

function parseVMs(raw) {
  const text = raw.trim();
  if (!text || text === '[]') return [];
  try {
    const parsed = JSON.parse(text);
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    return arr.map(v => {
      const os = normalizeGuestOs({ name: v.OsName, version: v.OsVersion, build: v.OsBuild, source: v.OsSource });
      return {
        vm_id:           v.VmId          || '',
        name:            v.Name          || '',
        hostname:        v.HostName      || null,
        state:           v.State         || '',
        generation:      v.Generation    || null,
        cpu_count:       v.CpuCount      || null,
        memory_mb:       v.MemoryMB      || null,
        memory_type:     v.MemoryType    || null,
        disk_gb:         v.DiskGB        || null,
        ips:             Array.isArray(v.IPs) ? v.IPs : (v.IPs ? [v.IPs] : []),
        mac_addresses:   Array.isArray(v.MacAddresses) ? v.MacAddresses : (v.MacAddresses ? [v.MacAddresses] : []),
        os_name:         os.os_name,
        os_type:         os.os_type,
        os_version:      os.os_version,
        os_build:        os.os_build,
        os_detected:     !!v.OsSource,
        uptime_seconds:  v.UptimeSeconds || null,
        is_template:     false,
        snapshot_count:  v.SnapshotCount || 0,
        snapshot_oldest: v.SnapshotOldest || null,
      };
    });
  } catch (e) {
    throw new Error(`Failed to parse VM JSON from PowerShell: ${e.message}\nOutput: ${text.slice(0, 500)}`);
  }
}

// ── Host hardware telemetry (CPU/RAM/disk/uptime) via CIM/WMI ────────────────
// Unlike VMware/Proxmox, a hyperv_hosts row is always exactly one physical
// server (no vCenter/PDM-style manager-of-many concept here), so this is a
// straight 1:1 — no per-node breakdown needed.

const HOST_STATS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$cs    = Get-CimInstance Win32_ComputerSystem
$os    = Get-CimInstance Win32_OperatingSystem
$cpu   = @(Get-CimInstance Win32_Processor)
$disks = @(Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3")

$cpuCores = ($cpu | Measure-Object -Property NumberOfCores -Sum).Sum
$cpuLoad  = if ($cpu.Count -gt 0) { ($cpu | Measure-Object -Property LoadPercentage -Average).Average } else { $null }
$memTotalMB = if ($os.TotalVisibleMemorySize) { [math]::Round($os.TotalVisibleMemorySize / 1024) } else { $null }
$memFreeMB  = if ($os.FreePhysicalMemory)     { [math]::Round($os.FreePhysicalMemory / 1024) }     else { $null }
$memUsedMB  = if ($memTotalMB -ne $null -and $memFreeMB -ne $null) { $memTotalMB - $memFreeMB } else { $null }
$diskTotalBytes = ($disks | Measure-Object -Property Size -Sum).Sum
$diskFreeBytes  = ($disks | Measure-Object -Property FreeSpace -Sum).Sum
$diskTotalGB = if ($diskTotalBytes) { [math]::Round($diskTotalBytes / 1GB, 1) } else { $null }
$diskUsedGB  = if ($diskTotalBytes) { [math]::Round(($diskTotalBytes - $diskFreeBytes) / 1GB, 1) } else { $null }
$uptimeSec   = if ($os.LastBootUpTime) { [math]::Round(((Get-Date) - $os.LastBootUpTime).TotalSeconds) } else { $null }

[PSCustomObject]@{
  Model         = $cs.Model
  CpuCores      = $cpuCores
  CpuUsagePct   = if ($cpuLoad -ne $null) { [math]::Round($cpuLoad, 1) } else { $null }
  MemoryTotalMB = $memTotalMB
  MemoryUsedMB  = $memUsedMB
  DiskTotalGB   = $diskTotalGB
  DiskUsedGB    = $diskUsedGB
  UptimeSeconds = $uptimeSec
}
`;

function parseHostStats(raw) {
  const text = raw.trim();
  if (!text) return null;
  try {
    const v = JSON.parse(text);
    if (!v || Array.isArray(v)) return null;
    return {
      hardware_model:  v.Model || null,
      cpu_cores:       v.CpuCores ?? null,
      cpu_usage_pct:   v.CpuUsagePct ?? null,
      memory_total_mb: v.MemoryTotalMB ?? null,
      memory_used_mb:  v.MemoryUsedMB ?? null,
      disk_total_gb:   v.DiskTotalGB ?? null,
      disk_used_gb:    v.DiskUsedGB ?? null,
      uptime_seconds:  v.UptimeSeconds ?? null,
    };
  } catch (e) {
    throw new Error(`Failed to parse host stats JSON from PowerShell: ${e.message}\nOutput: ${text.slice(0, 500)}`);
  }
}

// ── PowerShell wrapper — connects to the remote host and runs a scriptblock ──

function psSingleQuote(str) {
  // PowerShell single-quoted strings only need '' to escape a literal '
  return `'${String(str).replace(/'/g, "''")}'`;
}

function buildWrapperScript(cfg, remoteScriptEnvVar) {
  const useSSL   = !!cfg.useSSL;
  const port     = cfg.port || (useSSL ? 5986 : 5985);
  const skipCert = useSSL && !cfg.verifySSL;

  return `
$ErrorActionPreference = 'Stop'
try {
  $securePass = ConvertTo-SecureString $env:HYPERV_PASS -AsPlainText -Force
  $cred = New-Object System.Management.Automation.PSCredential($env:HYPERV_USER, $securePass)
  ${skipCert ? '$sessionOpt = New-PSSessionOption -SkipCACheck -SkipCNCheck' : '$sessionOpt = New-PSSessionOption'}
  $remoteScript = [ScriptBlock]::Create($env:${remoteScriptEnvVar})
  $icmParams = @{
    ComputerName  = ${psSingleQuote(cfg.host)}
    Port          = ${port}
    Credential    = $cred
    SessionOption = $sessionOpt
    ScriptBlock   = $remoteScript
    ErrorAction   = 'Stop'
  }
  ${useSSL ? '$icmParams.UseSSL = $true' : ''}
  $result = Invoke-Command @icmParams
  $result | ConvertTo-Json -Compress -Depth 6
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`;
}

// Strip ANSI/VT100 CSI escape sequences (e.g. \x1b[?1h / \x1b[?1l cursor-key
// mode toggles). pwsh's console host emits these even with -NonInteractive
// when the script is piped in via stdin, contaminating stdout enough to
// break JSON parsing — passing the script as -EncodedCommand avoids that
// console-host initialization in the first place, but this is kept as a
// defensive second layer in case anything else ever leaks through.
function stripAnsi(str) {
  // eslint-disable-next-line no-control-regex
  return str.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
}

function runPwsh(cfg, remoteScript) {
  return new Promise((resolve, reject) => {
    const wrapper = buildWrapperScript(cfg, 'HYPERV_SCRIPT');
    const encoded = Buffer.from(wrapper, 'utf16le').toString('base64');
    const child = spawn('pwsh', ['-NonInteractive', '-NoProfile', '-EncodedCommand', encoded], {
      env: {
        ...process.env,
        TERM:          'dumb',
        HYPERV_USER:   cfg.username || '',
        HYPERV_PASS:   cfg.password || '',
        HYPERV_SCRIPT: remoteScript,
      },
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });

    child.on('error', (e) => {
      if (e.code === 'ENOENT') {
        reject(new Error('PowerShell (pwsh) is not installed on this server. Install it and retry — see https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-linux'));
      } else {
        reject(new Error(`Failed to launch pwsh: ${e.message}`));
      }
    });

    child.on('close', (code) => {
      const cleanOut = stripAnsi(stdout).trim();
      if (code !== 0) {
        let msg = stripAnsi(stderr).trim() || `pwsh exited with code ${code}`;
        if (/no supported WSMan client library/i.test(msg)) {
          msg += ' — pwsh on Linux needs the native WSMan library installed separately. ' +
            'Run once on this server: sudo pwsh -Command "Set-PSRepository -Name PSGallery ' +
            '-InstallationPolicy Trusted; Install-Module -Name PSWSMan -Scope AllUsers -Force; Install-WSMan"';
        } else if (/gss|ntlm|negotiate/i.test(msg) && /(auth|credential|denied|failed)/i.test(msg)) {
          msg += ' — if this host uses a local account (not a domain/Kerberos account), the Linux ' +
            'WSMan client needs the gss-ntlmssp package for NTLM support. Run once on this server: ' +
            'sudo apt install gssntlmssp';
        }
        reject(new Error(msg));
      } else {
        resolve(cleanOut);
      }
    });

    child.stdin.end();
  });
}

// ── Public API ────────────────────────────────────────────────────────────────

async function testConnection(cfg) {
  try {
    const out = await runPwsh(cfg, '(Get-VM | Measure-Object).Count');
    const count = parseInt(out.trim(), 10);
    return { ok: true, vmCount: isNaN(count) ? 0 : count };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function discoverVMs(cfg) {
  const raw = await runPwsh(cfg, DISCOVERY_SCRIPT);
  return parseVMs(raw);
}

async function getHostStats(cfg) {
  const raw = await runPwsh(cfg, HOST_STATS_SCRIPT);
  return parseHostStats(raw);
}

// DISCOVERY_SCRIPT / parseVMs / normalizeGuestOs are exported for tests.
module.exports = { testConnection, discoverVMs, getHostStats, DISCOVERY_SCRIPT, parseVMs, normalizeGuestOs };
