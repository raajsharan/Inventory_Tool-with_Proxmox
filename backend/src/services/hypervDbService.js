/**
 * hypervDbService.js
 * ------------------
 * All PostgreSQL operations for Microsoft Hyper-V discovery data.
 */

const db     = require('../config/db');
const crypto = require('../utils/crypto');
const wsHub  = require('./wsHub');
const { carryForwardOs } = require('../utils/osInfo');

// ---------------------------------------------------------------------------
// Hosts
// ---------------------------------------------------------------------------

async function listHosts() {
  const { rows } = await db.query(
    `SELECT id, host, display_name, username, port, use_ssl, verify_ssl,
            interval_minutes, scheduler_enabled, last_discovery_at, last_vm_count,
            is_running, last_status, last_error, last_attempt_at,
            hardware_model, cpu_cores, cpu_usage_pct,
            memory_total_mb, memory_used_mb, disk_total_gb, disk_used_gb, uptime_seconds,
            created_at, updated_at
     FROM hyperv_hosts ORDER BY host`
  );
  return rows;
}

async function getHostById(id) {
  const { rows } = await db.query('SELECT * FROM hyperv_hosts WHERE id = $1', [id]);
  return rows[0] || null;
}

async function upsertHost({ host, displayName, username, password, port, useSSL, verifySSL, intervalMinutes, schedulerEnabled }) {
  const passwordEnc = password ? crypto.encrypt(password) : null;
  const { rows } = await db.query(
    `INSERT INTO hyperv_hosts
       (host, display_name, username, password_encrypted, port, use_ssl, verify_ssl, interval_minutes, scheduler_enabled)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (host) DO UPDATE SET
       display_name       = COALESCE(EXCLUDED.display_name, hyperv_hosts.display_name),
       username           = EXCLUDED.username,
       password_encrypted = COALESCE(EXCLUDED.password_encrypted, hyperv_hosts.password_encrypted),
       port               = EXCLUDED.port,
       use_ssl            = EXCLUDED.use_ssl,
       verify_ssl         = EXCLUDED.verify_ssl,
       interval_minutes   = EXCLUDED.interval_minutes,
       scheduler_enabled  = EXCLUDED.scheduler_enabled,
       updated_at         = NOW()
     RETURNING id, host, display_name, username, port, use_ssl, verify_ssl,
               interval_minutes, scheduler_enabled, last_discovery_at, last_vm_count, is_running`,
    [host, displayName || null, username, passwordEnc, port || 5985, !!useSSL, !!verifySSL, intervalMinutes || 60, !!schedulerEnabled]
  );
  return rows[0];
}

async function updateHostById(id, fields) {
  const { host, displayName, username, password, port, useSSL, verifySSL, intervalMinutes, schedulerEnabled } = fields;
  const passwordEnc = password ? crypto.encrypt(password) : null;
  const { rows } = await db.query(
    `UPDATE hyperv_hosts SET
       host               = COALESCE($2, host),
       display_name       = COALESCE($3, display_name),
       username           = COALESCE($4, username),
       password_encrypted = COALESCE($5, password_encrypted),
       port               = COALESCE($6, port),
       use_ssl            = COALESCE($7, use_ssl),
       verify_ssl         = COALESCE($8, verify_ssl),
       interval_minutes   = COALESCE($9, interval_minutes),
       scheduler_enabled  = COALESCE($10, scheduler_enabled),
       updated_at         = NOW()
     WHERE id = $1
     RETURNING id, host, display_name, username, port, use_ssl, verify_ssl,
               interval_minutes, scheduler_enabled, last_discovery_at, last_vm_count, is_running`,
    [id, host || null, displayName || null, username || null, passwordEnc,
     port || null, useSSL !== undefined ? !!useSSL : null,
     verifySSL !== undefined ? !!verifySSL : null,
     intervalMinutes || null, schedulerEnabled !== undefined ? !!schedulerEnabled : null]
  );
  return rows[0] || null;
}

async function deleteHost(id) {
  const { rowCount } = await db.query('DELETE FROM hyperv_hosts WHERE id = $1', [id]);
  return rowCount > 0;
}

async function setHostRunning(id, running) {
  await db.query('UPDATE hyperv_hosts SET is_running = $2, updated_at = NOW() WHERE id = $1', [id, running]);
}

async function setLastDiscovery(id, vmCount) {
  await db.query(
    `UPDATE hyperv_hosts
        SET last_discovery_at = NOW(), last_vm_count = $2, is_running = FALSE,
            last_status = 'success', last_error = NULL, last_attempt_at = NOW(),
            discovery_fail_count = 0, updated_at = NOW()
      WHERE id = $1`,
    [id, vmCount]
  );
  wsHub.broadcastAlertsChanged();
}

// Returns the new consecutive-failure count, so the caller can tier the
// Teams alert (1st = Warning, 2nd+ = Critical).
async function setLastDiscoveryFailed(id, errorMessage) {
  const { rows } = await db.query(
    `UPDATE hyperv_hosts
        SET is_running = FALSE, last_status = 'error', last_error = $2,
            last_attempt_at = NOW(), discovery_fail_count = discovery_fail_count + 1,
            updated_at = NOW()
      WHERE id = $1
      RETURNING discovery_fail_count`,
    [id, errorMessage]
  );
  wsHub.broadcastAlertsChanged();
  return rows[0]?.discovery_fail_count || 1;
}

function getDecryptedPassword(host) {
  return host.password_encrypted ? crypto.decrypt(host.password_encrypted) : null;
}

// Best-effort hardware telemetry — called alongside a successful discovery
// run, never blocking it on failure.
async function setHostStats(id, stats) {
  if (!stats) return;
  await db.query(
    `UPDATE hyperv_hosts
        SET hardware_model  = $2, cpu_cores = $3, cpu_usage_pct = $4,
            memory_total_mb = $5, memory_used_mb = $6,
            disk_total_gb   = $7, disk_used_gb = $8, uptime_seconds = $9
      WHERE id = $1`,
    [
      id, stats.hardware_model, stats.cpu_cores, stats.cpu_usage_pct,
      stats.memory_total_mb, stats.memory_used_mb,
      stats.disk_total_gb, stats.disk_used_gb, stats.uptime_seconds,
    ]
  );
}

// ---------------------------------------------------------------------------
// Discovery runs
// ---------------------------------------------------------------------------

async function startRun(hostId, sourceHost) {
  const { rows } = await db.query(
    `INSERT INTO hyperv_discovery_runs (host_id, source_host, status) VALUES ($1, $2, 'running') RETURNING id`,
    [hostId, sourceHost]
  );
  return rows[0].id;
}

async function finishRun(runId, vmCount) {
  await db.query(
    `UPDATE hyperv_discovery_runs SET status = 'success', vm_count = $2 WHERE id = $1`,
    [runId, vmCount]
  );
}

async function failRun(runId, errorMessage) {
  await db.query(
    `UPDATE hyperv_discovery_runs SET status = 'error', error_message = $2 WHERE id = $1`,
    [runId, errorMessage]
  );
}

async function getRunHistory(hostId, limit = 20) {
  const params = [limit];
  let where = '';
  if (hostId) { params.unshift(hostId); where = 'WHERE r.host_id = $1'; }
  const { rows } = await db.query(
    `SELECT r.id, r.source_host, r.vm_count, r.status, r.error_message, r.run_at, h.host, h.display_name
     FROM hyperv_discovery_runs r
     JOIN hyperv_hosts h ON h.id = r.host_id
     ${where}
     ORDER BY r.run_at DESC LIMIT $${params.length}`,
    params
  );
  return rows;
}

// ---------------------------------------------------------------------------
// VM records
// ---------------------------------------------------------------------------

// Powered-off VMs (and ones without integration services) report no live
// guest OS data — keep what the host's previous successful run knew about
// them. Keyed by the VM's GUID. Best-effort: a failure here must never block
// saving the discovery results.
async function carryForwardLastKnownOs(runId, hostId, vms) {
  try {
    const { rows } = await db.query(
      `SELECT vm_id, os_type, os_version, os_build
         FROM hyperv_discovered_vms
        WHERE run_id = (SELECT id FROM hyperv_discovery_runs
                         WHERE host_id = $1 AND status = 'success' AND id <> $2
                         ORDER BY run_at DESC LIMIT 1)`,
      [hostId, runId]
    );
    carryForwardOs(vms, rows, v => v.vm_id || null);
    // os_name (the legacy OS caption column) follows os_version when carried forward.
    for (const v of vms) if (!v.os_name && v.os_version) v.os_name = v.os_version;
  } catch (e) {
    console.warn('[hyperv] last-known OS carry-forward skipped:', e.message);
  }
}

async function saveVMs(runId, hostId, sourceHost, vms) {
  if (!vms.length) return;
  await carryForwardLastKnownOs(runId, hostId, vms);
  const values = [];
  const params = [];
  let i = 1;
  for (const vm of vms) {
    values.push(
      `($${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++})`
    );
    params.push(
      runId, hostId, sourceHost,
      vm.vm_id, vm.name, vm.hostname, vm.state, vm.generation,
      vm.cpu_count, vm.memory_mb, vm.memory_type, vm.disk_gb,
      vm.ips, vm.mac_addresses, vm.os_name, vm.os_type, vm.os_version || null, vm.os_build || null,
      vm.uptime_seconds, vm.is_template,
      vm.snapshot_count, vm.snapshot_oldest || null,
      vm.cluster || null
    );
  }
  await db.query(
    `INSERT INTO hyperv_discovered_vms
       (run_id, host_id, source_host,
        vm_id, name, hostname, state, generation,
        cpu_count, memory_mb, memory_type, disk_gb,
        ips, mac_addresses, os_name, os_type, os_version, os_build,
        uptime_seconds, is_template,
        snapshot_count, snapshot_oldest, cluster)
     VALUES ${values.join(',')}`,
    params
  );
}

async function getLatestVMs(hostId) {
  const params = [];
  let where = '';
  // Inside the CTE this filters hyperv_discovery_runs directly (no "v"
  // alias in scope there — that belongs to the outer query).
  if (hostId) { params.push(hostId); where = 'AND host_id = $1'; }
  const { rows } = await db.query(
    `WITH latest_runs AS (
       SELECT DISTINCT ON (host_id) id AS run_id, host_id
       FROM hyperv_discovery_runs
       WHERE status = 'success' ${where}
       ORDER BY host_id, run_at DESC
     )
     SELECT v.*
     FROM hyperv_discovered_vms v
     JOIN latest_runs lr ON lr.run_id = v.run_id AND lr.host_id = v.host_id
     ORDER BY v.source_host, v.name`,
    params
  );
  return rows;
}

// Used by the Custom Topology Builder's "pick a Physical & ESXi Server ->
// auto-list its VMs" flow — see the matching comment in
// vmwareDbService.getVMsByEsxiIp. hyperv_hosts.host is the connection
// string used as source_host on every VM row, so no separate lookup is
// needed beyond filtering by it directly.
async function getVMsByHostIp(ip) {
  const vms = await getLatestVMs();
  return vms.filter(v => v.source_host === ip);
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

async function getDashboardStats() {
  const vms = await getLatestVMs();
  const stats = { total: 0, running: 0, stopped: 0, saved: 0, paused: 0, templates: 0, gen1: 0, gen2: 0 };
  const byHost = {};
  const byOS   = {};

  for (const vm of vms) {
    if (vm.is_template) { stats.templates++; continue; }
    stats.total++;
    const st = (vm.state || '').toLowerCase();
    if (st === 'running') stats.running++;
    else if (st === 'off') stats.stopped++;
    else if (st === 'saved') stats.saved++;
    else if (st === 'paused') stats.paused++;
    if (vm.generation === 1) stats.gen1++;
    if (vm.generation === 2) stats.gen2++;

    const h = vm.source_host || 'Unknown';
    if (!byHost[h]) byHost[h] = { host: h, total: 0, running: 0, stopped: 0 };
    byHost[h].total++;
    if (st === 'running') byHost[h].running++;
    if (st === 'off')     byHost[h].stopped++;

    const os = vm.os_type || 'Unknown';
    byOS[os] = (byOS[os] || 0) + 1;
  }

  return {
    stats,
    byHost: Object.values(byHost).sort((a, b) => b.total - a.total),
    byOS:   Object.entries(byOS).sort((a, b) => b[1] - a[1]).map(([os, count]) => ({ os, count })),
  };
}

// Hyper-V has no cluster/node tier — each hyperv_hosts entry is a standalone
// hypervisor, so unlike VMware (vCenter -> ESXi host) or Proxmox (host ->
// node) this is a single-tier grouping straight from source_host to VMs.
async function getHostTopology() {
  const vms = await getLatestVMs();
  const byHost = {};
  for (const vm of vms) {
    if (vm.is_template) continue;
    const h = vm.source_host || 'Unknown';
    if (!byHost[h]) byHost[h] = { host: h, vm_count: 0, running: 0, stopped: 0, saved: 0, paused: 0, vms: [] };
    const s = byHost[h];
    s.vm_count++;
    const st = (vm.state || '').toLowerCase();
    if (st === 'running') s.running++;
    else if (st === 'off') s.stopped++;
    else if (st === 'saved') s.saved++;
    else if (st === 'paused') s.paused++;
    // Carried straight from the already-fetched VM row — powers the
    // "hover a host to see its VMs" tooltip on the Topology of Sites page
    // without a second query.
    s.vms.push({ name: vm.name, hostname: vm.hostname || null, ips: vm.ips || [], state: vm.state });
  }
  return Object.values(byHost).sort((a, b) => a.host.localeCompare(b.host));
}

// ---------------------------------------------------------------------------
// Drift
// ---------------------------------------------------------------------------

async function getDrift() {
  const { rows: runRows } = await db.query(
    `SELECT DISTINCT ON (host_id)
            host_id,
            id     AS current_run_id,
            run_at AS current_at,
            (SELECT id FROM hyperv_discovery_runs r2
             WHERE r2.host_id = r1.host_id AND r2.status = 'success' AND r2.id <> r1.id
             ORDER BY r2.run_at DESC LIMIT 1) AS previous_run_id
     FROM hyperv_discovery_runs r1
     WHERE status = 'success'
     ORDER BY host_id, run_at DESC`
  );

  const diffable = runRows.filter(r => r.previous_run_id);
  if (!diffable.length) return [];

  // One query for every VM row needed across all hosts, instead of two
  // per host in a loop — avoids an N+1 query pattern that scaled linearly
  // with host count.
  const runIds = [...new Set(diffable.flatMap(r => [r.current_run_id, r.previous_run_id]))];
  const { rows: allVms } = await db.query(
    'SELECT * FROM hyperv_discovered_vms WHERE run_id = ANY($1::int[])', [runIds]
  );
  const vmsByRun = new Map();
  for (const vm of allVms) {
    if (!vmsByRun.has(vm.run_id)) vmsByRun.set(vm.run_id, []);
    vmsByRun.get(vm.run_id).push(vm);
  }

  const results = [];
  for (const run of diffable) {
    const curr = vmsByRun.get(run.current_run_id)  || [];
    const prev = vmsByRun.get(run.previous_run_id) || [];
    const key       = v => v.vm_id || v.name;
    const currByKey = Object.fromEntries(curr.map(v => [key(v), v]));
    const prevByKey = Object.fromEntries(prev.map(v => [key(v), v]));
    const added   = curr.filter(v => !prevByKey[key(v)]);
    const removed = prev.filter(v => !currByKey[key(v)]);
    const changed = curr
      .filter(v => {
        const p = prevByKey[key(v)];
        return p && (v.state !== p.state || JSON.stringify(v.ips) !== JSON.stringify(p.ips));
      })
      .map(v => ({ ...v, prev_state: prevByKey[key(v)].state, prev_ips: prevByKey[key(v)].ips }));

    results.push({
      host: curr[0]?.source_host || String(run.host_id),
      current_at: run.current_at,
      added, removed, changed,
      summary: { added: added.length, removed: removed.length, changed: changed.length },
    });
  }
  return results;
}

// Full VM-level added/removed/changed detail for every consecutive pair of
// successful runs per host within the last `days` days — not just the
// latest pair, like getDrift. Mirrors vmwareDbService's getDriftActivity.
async function getDriftActivity(days = 7) {
  const { rows: runRows } = await db.query(
    `SELECT host_id, id AS run_id, run_at
       FROM hyperv_discovery_runs
      WHERE status = 'success' AND run_at >= NOW() - INTERVAL '1 day' * ($1 + 1)
      ORDER BY host_id, run_at ASC`,
    [days]
  );
  if (!runRows.length) return [];

  // Cap runs considered per host — each run stores a full VM snapshot (not
  // a delta), so a host polled far more often than the default interval
  // could otherwise balloon the fetch below into hundreds of thousands of
  // rows and exhaust memory. Runs are already ordered oldest-first, so
  // slicing keeps the most recent ones.
  const MAX_RUNS_PER_HOST = 200;
  const runsByHost = new Map();
  for (const r of runRows) {
    if (!runsByHost.has(r.host_id)) runsByHost.set(r.host_id, []);
    runsByHost.get(r.host_id).push(r);
  }
  for (const [hostId, runs] of runsByHost) {
    if (runs.length > MAX_RUNS_PER_HOST) runsByHost.set(hostId, runs.slice(-MAX_RUNS_PER_HOST));
  }

  const runIds = [...runsByHost.values()].flat().map(r => r.run_id);
  const { rows: allVms } = await db.query(
    'SELECT * FROM hyperv_discovered_vms WHERE run_id = ANY($1::int[])', [runIds]
  );
  const vmsByRun = new Map();
  for (const vm of allVms) {
    if (!vmsByRun.has(vm.run_id)) vmsByRun.set(vm.run_id, []);
    vmsByRun.get(vm.run_id).push(vm);
  }

  const key = v => v.vm_id || v.name;
  const cutoff = new Date(Date.now() - days * 86400000);
  const results = [];

  for (const runs of runsByHost.values()) {
    for (let i = 1; i < runs.length; i++) {
      const prev = runs[i - 1];
      const curr = runs[i];
      if (new Date(curr.run_at) < cutoff) continue;

      const currVms = vmsByRun.get(curr.run_id) || [];
      const prevVms = vmsByRun.get(prev.run_id) || [];
      const currByKey = Object.fromEntries(currVms.map(v => [key(v), v]));
      const prevByKey = Object.fromEntries(prevVms.map(v => [key(v), v]));

      const added   = currVms.filter(v => !prevByKey[key(v)]);
      const removed = prevVms.filter(v => !currByKey[key(v)]);
      const changed = currVms.filter(v => {
        const p = prevByKey[key(v)];
        return p && (v.state !== p.state || JSON.stringify(v.ips) !== JSON.stringify(p.ips));
      }).map(v => ({ ...v, prev_state: prevByKey[key(v)].state, prev_ips: prevByKey[key(v)].ips }));

      if (!added.length && !removed.length && !changed.length) continue;

      results.push({
        host:       currVms[0]?.source_host || prevVms[0]?.source_host || String(curr.host_id),
        current_at: curr.run_at,
        added, removed, changed,
        summary: { added: added.length, removed: removed.length, changed: changed.length },
      });
    }
  }

  results.sort((a, b) => new Date(b.current_at) - new Date(a.current_at));
  return results;
}

// Day-by-day added/removed/changed counts across all hosts for the last
// `days` days, zero-filled for days with no runs. Mirrors vmwareDbService's
// getDriftHistory.
async function getDriftHistory(days = 7) {
  const { rows: runRows } = await db.query(
    `SELECT host_id, id AS run_id, run_at
       FROM hyperv_discovery_runs
      WHERE status = 'success' AND run_at >= NOW() - INTERVAL '1 day' * ($1 + 1)
      ORDER BY host_id, run_at ASC`,
    [days]
  );

  const vmsByRun = new Map();
  if (runRows.length) {
    const runIds = runRows.map(r => r.run_id);
    const { rows: vmRows } = await db.query(
      'SELECT run_id, vm_id, name, state, ips FROM hyperv_discovered_vms WHERE run_id = ANY($1::int[])',
      [runIds]
    );
    for (const v of vmRows) {
      if (!vmsByRun.has(v.run_id)) vmsByRun.set(v.run_id, new Map());
      vmsByRun.get(v.run_id).set(v.vm_id || v.name, v);
    }
  }

  const runsByHost = new Map();
  for (const r of runRows) {
    if (!runsByHost.has(r.host_id)) runsByHost.set(r.host_id, []);
    runsByHost.get(r.host_id).push(r);
  }

  const cutoff = new Date(Date.now() - days * 86400000);
  const dailyMap = new Map();

  for (const runs of runsByHost.values()) {
    for (let i = 1; i < runs.length; i++) {
      const prev = runs[i - 1];
      const curr = runs[i];
      if (new Date(curr.run_at) < cutoff) continue;

      const prevVms = vmsByRun.get(prev.run_id) || new Map();
      const currVms = vmsByRun.get(curr.run_id) || new Map();

      let added = 0, removed = 0, changed = 0;
      for (const [key, vm] of currVms) {
        const p = prevVms.get(key);
        if (!p) { added++; continue; }
        if (vm.state !== p.state || JSON.stringify(vm.ips) !== JSON.stringify(p.ips)) changed++;
      }
      for (const key of prevVms.keys()) {
        if (!currVms.has(key)) removed++;
      }

      const dateKey = new Date(curr.run_at).toISOString().slice(0, 10);
      const bucket = dailyMap.get(dateKey) || { added: 0, removed: 0, changed: 0 };
      bucket.added += added;
      bucket.removed += removed;
      bucket.changed += changed;
      dailyMap.set(dateKey, bucket);
    }
  }

  const result = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000);
    const dateKey = d.toISOString().slice(0, 10);
    const bucket = dailyMap.get(dateKey) || { added: 0, removed: 0, changed: 0 };
    result.push({ date: dateKey, ...bucket });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Stale VMs
// ---------------------------------------------------------------------------

async function getStaleVMs() {
  const vms    = await getLatestVMs();
  const drift  = await getDrift();
  const removed = drift.flatMap(d => d.removed);
  const noNet   = vms.filter(v => !v.is_template && (v.state || '').toLowerCase() === 'running' &&
                                  (!v.ips || v.ips.length === 0));
  const stopped = vms.filter(v => !v.is_template && (v.state || '').toLowerCase() === 'off');
  const saved   = vms.filter(v => !v.is_template && (v.state || '').toLowerCase() === 'saved');
  return { removed, noNetwork: noNet, stopped, saved, total: vms.length };
}

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

async function getSnapshotVMs() {
  const vms = await getLatestVMs();
  return vms
    .filter(v => v.snapshot_count > 0)
    .map(v => ({
      name:        v.name,
      source_host: v.source_host,
      state:       v.state,
      count:       v.snapshot_count,
      oldest:      v.snapshot_oldest || '—',
    }))
    .sort((a, b) => b.count - a.count);
}

module.exports = {
  listHosts, getHostById, upsertHost, updateHostById, deleteHost,
  setHostRunning, setLastDiscovery, setLastDiscoveryFailed, setHostStats, getDecryptedPassword,
  startRun, finishRun, failRun, getRunHistory,
  saveVMs, getLatestVMs, getVMsByHostIp,
  getDashboardStats, getHostTopology, getDrift, getDriftActivity, getDriftHistory, getStaleVMs, getSnapshotVMs,
};
