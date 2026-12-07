import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Alert, App, Badge, Button, Card, Col, Descriptions, Divider, Form, Input,
  InputNumber, Modal, Progress, Row, Select, Space, Spin, Statistic,
  Table, Tag, Tooltip, Typography,
} from 'antd';
import {
  CheckCircleFilled, CloseCircleFilled, CloudDownloadOutlined,
  ExclamationCircleFilled, FileSearchOutlined, InfoCircleOutlined,
  PlayCircleOutlined, QuestionCircleOutlined, ReloadOutlined,
  SafetyCertificateOutlined, SearchOutlined, SettingOutlined,
  ThunderboltOutlined, WarningFilled, WindowsOutlined,
} from '@ant-design/icons';
import api from '../../api/client';
import { useAuth } from '../../context/AuthContext.jsx';
import { DASH_CSS, StatCard } from '../../components/DashboardStatCard.jsx';

// ── constants ─────────────────────────────────────────────────────────────────
const WIN_METHOD_OPTIONS = [
  { value: 'ansible', label: 'Ansible',    description: 'Default. Playbook over WinRM: copy the installer, install, verify the service, clean up' },
  { value: 'auto',     label: 'Auto',      description: 'Try Ansible → WinRM → WMI → PsExec → SSH until one succeeds' },
  { value: 'winrm',   label: 'WinRM',       description: 'PowerShell Remoting via Invoke-Command' },
  { value: 'wmi',     label: 'WMI',         description: 'Win32_Process.Create via WMI (async)' },
  { value: 'psexec',  label: 'PsExec',      description: 'Sysinternals PsExec remote execution' },
  { value: 'ssh',     label: 'SSH',         description: 'OpenSSH — SFTP upload + exec' },
];

const WIN_METHOD_COLORS = {
  auto: 'purple', ansible: 'green', winrm: 'geekblue', wmi: 'volcano', psexec: 'orange', ssh: 'blue', ssh_bash: 'cyan',
};

const SOURCE_COLOR = {
  'MSL Assets':      'blue',
  'Beijing Assets':  'purple',
  'Ext. Assets':     'cyan',
  'Physical Servers':'orange',
};
const ALL_SOURCES = ['MSL Assets', 'Beijing Assets', 'Ext. Assets', 'Physical Servers'];

const SVC_META = {
  running:    { color: 'success',    label: 'Running',   icon: <CheckCircleFilled /> },
  exited:     { color: 'warning',    label: 'Exited',    icon: <ExclamationCircleFilled /> },
  inactive:   { color: 'default',    label: 'Inactive',  icon: <CloseCircleFilled /> },
  stopped:    { color: 'default',    label: 'Stopped',   icon: <CloseCircleFilled /> },
  paused:     { color: 'warning',    label: 'Paused',    icon: <ExclamationCircleFilled /> },
  activating: { color: 'processing', label: 'Starting…', icon: null },
  stopping:   { color: 'processing', label: 'Stopping…', icon: null },
  failed:     { color: 'error',      label: 'Failed',    icon: <CloseCircleFilled /> },
  not_found:  { color: 'default',    label: 'Not Found', icon: <QuestionCircleOutlined /> },
  unknown:    { color: 'default',    label: 'Unknown',   icon: <QuestionCircleOutlined /> },
};

const OS_META = {
  windows: {
    serviceName: 'ManageEngine UEMS - Agent',
    binaryPath:  'C:\\Program Files (x86)\\ManageEngine\\UEMS_Agent\\bin\\dcagentservice.exe',
  },
  linux: {
    serviceName: 'dcservice.service',
    binaryPath:  '/usr/local/manageengine/uems_agent/bin/dcservice',
  },
};

const isWindows = (t) => /windows/i.test(t || '');
const getOsMeta = (t) => isWindows(t) ? OS_META.windows : OS_META.linux;
const complianceColor = (p) => p >= 90 ? '#52c41a' : p >= 70 ? '#faad14' : '#ff4d4f';
const vmKey = (v) => `${v.ip_address}||${v.source}`;

// ── component ─────────────────────────────────────────────────────────────────
export default function SoftwareStatus() {
  const { user, canManageAgents } = useAuth();
  const { message, modal } = App.useApp();
  const isAdmin = ['admin', 'superadmin'].includes(user?.role);
  // Install/Reinstall specifically also open up to users granted
  // can_manage_agents (Administration > Password & Page Control) — Install
  // Configuration stays admin-only, matching the backend routes.
  const canInstall = isAdmin || canManageAgents;

  const [data, setData]                 = useState(null);
  const [loading, setLoading]           = useState(true);
  const [installConfig, setInstallConfig] = useState({});
  const [locConfigMap, setLocConfigMap] = useState({});   // location → effective merged config
  const [expanded, setExpanded]         = useState([]);
  // per-VM selected install method (Windows only); default = global config method or 'auto'
  const [methodMap, setMethodMap]       = useState({});

  // verify state per VM
  const [verifyMap, setVerifyMap] = useState({});

  // install state per VM: idle | loading | done
  const [installMap, setInstallMap] = useState({});

  // reinstall (OTP-authorized uninstall, then install) state per VM: idle | loading | done
  const [reinstallMap, setReinstallMap] = useState({});
  // OTP prompt modal — opened by the Reinstall button, collects the OTP the
  // admin fetched from Endpoint Central for this specific device.
  const [otpPrompt, setOtpPrompt] = useState({ open: false, vm: null, otp: '' });
  // combined uninstall+install output modal
  const [reinstallDetail, setReinstallDetail] = useState({ open: false, vm: null, result: null });

  // credential modal (shared for verify + install)

  // verify detail modal
  const [verifyDetail, setVerifyDetail] = useState({ open: false, vm: null, result: null });

  // install output modal
  const [installDetail, setInstallDetail] = useState({ open: false, vm: null, result: null });

  // filters
  const [filterLocations, setFilterLocations] = useState([]);
  const [filterStatus,    setFilterStatus]    = useState('all');
  const [filterSources,   setFilterSources]   = useState([]);
  const [search,          setSearch]          = useState('');

  // ── data loading ────────────────────────────────────────────────────────────
  const load = useCallback(async () => {
    setLoading(true);
    try {
      // Load config separately — its failure must not blank the status data.
      const [statusRes, cfgRes, locsRes] = await Promise.allSettled([
        api.get('/software-status'),
        api.get('/software-status/install-config'),
        api.get('/software-status/install-config/locations'),
      ]);
      if (statusRes.status === 'fulfilled') {
        setData(statusRes.value.data);
      } else {
        setData(null);
        message.error(statusRes.reason?.response?.data?.error || 'Failed to load software status');
      }
      setInstallConfig(cfgRes.status === 'fulfilled' ? (cfgRes.value.data || {}) : {});

      // Per-location effective configs (override merged over default) so the
      // Install button enables for locations with their own installer files.
      if (locsRes.status === 'fulfilled') {
        const withOverride = (locsRes.value.data.locations || []).filter(l => l.has_override);
        const cfgs = await Promise.allSettled(withOverride.map(l =>
          api.get('/software-status/install-config', { params: { location: l.location, merged: true } })
            .then(r => [l.location, r.data])
        ));
        const map = {};
        for (const c of cfgs) if (c.status === 'fulfilled') map[c.value[0]] = c.value[1];
        setLocConfigMap(map);
      } else {
        setLocConfigMap({});
      }
    } finally { setLoading(false); }
  }, []); // eslint-disable-line

  useEffect(() => { load(); }, [load]);

  // ── helpers ─────────────────────────────────────────────────────────────────
  const patchMap = (setMap, key, patch) =>
    setMap(prev => ({ ...prev, [key]: { ...prev[key], ...patch } }));

  // Effective config for a VM — its location override (merged over the
  // default) when one exists, otherwise the default config.
  const cfgFor = (vm) => (vm?.location && locConfigMap[vm.location]) || installConfig;

  const configReady = (vm) => {
    const cfg = cfgFor(vm);
    const win = isWindows(vm?.os_type);
    const fp  = win ? cfg.windows_file_path : cfg.linux_file_path;
    const cmd = win ? cfg.windows_cmd       : cfg.linux_cmd;
    return !!(fp || cmd);
  };

  // ── verify ──────────────────────────────────────────────────────────────────
  // Credentials come exclusively from the asset record — no manual entry.
  const missingCredsError = (vm, r) => {
    const what = !r.has_username ? 'username and password' : 'password';
    return `No stored ${what} for ${vm.vm_name || vm.ip_address} — update the asset record to enable this action.`;
  };

  const runVerify = useCallback(async (vm) => {
    const key = vmKey(vm);
    patchMap(setVerifyMap, key, { state: 'loading', result: null });
    try {
      const { data: r } = await api.post('/software-status/verify', {
        ip_address: vm.ip_address, source: vm.source, port: 22,
      });
      if (r.needs_credentials) {
        const err = missingCredsError(vm, r);
        message.warning(err);
        patchMap(setVerifyMap, key, { state: 'done', result: { connected: false, error: err } });
      } else {
        patchMap(setVerifyMap, key, { state: 'done', result: r });
        // A reachable live check disagreed with the stored record, and the
        // backend already corrected it (softwareStatusController.verify) —
        // reload so the Installed badge, counts, and compliance % catch up
        // instead of reading stale until the next manual refresh.
        if (r.corrected) {
          message.info(
            `${vm.vm_name || vm.ip_address}: live check confirmed ManageEngine Agent is ${r.corrected.to ? 'running' : 'not running'} — record updated to match.`
          );
          load();
        }
      }
    } catch (e) {
      patchMap(setVerifyMap, key, {
        state: 'done',
        result: { connected: false, error: e.response?.data?.error || e.message },
      });
    }
  }, [load]); // eslint-disable-line

  // ── install ─────────────────────────────────────────────────────────────────
  // Credentials come exclusively from the asset record — no manual entry.
  const runInstall = useCallback(async (vm, overrides = {}) => {
    const key    = vmKey(vm);
    const win    = isWindows(vm.os_type);
    const method = overrides.method || methodMap[key] || cfgFor(vm).windows_method || 'ansible';

    patchMap(setInstallMap, key, { state: 'loading', result: null, method });
    try {
      // Start the install as a background job and poll for it — one long HTTP
      // request gets cut off (504) by gateways well before a slow install ends.
      const { data: started } = await api.post('/software-status/install-async', {
        ip_address: vm.ip_address, source: vm.source, port: 22,
        windows_method_override: win ? method : undefined,
      });
      let r = null;
      const deadline = Date.now() + 20 * 60 * 1000;
      while (!r) {
        await new Promise((res) => setTimeout(res, 3000));
        if (Date.now() > deadline) throw new Error('Timed out waiting for the install to finish — check the install log.');
        const { data: s } = await api.get(`/software-status/install-status/${started.job_id}`);
        if (s.state === 'done') r = s.result;
      }
      if (r.needs_credentials) {
        const err = missingCredsError(vm, r);
        message.warning(err);
        patchMap(setInstallMap, key, { state: 'done', result: { connected: false, error: err } });
      } else {
        patchMap(setInstallMap, key, { state: 'done', result: r });
        if (!r.skipped) setInstallDetail({ open: true, vm, result: r });
      }
    } catch (e) {
      const err = e.response?.data?.error || e.message;
      patchMap(setInstallMap, key, { state: 'done', result: { connected: false, error: err } });
      setInstallDetail({ open: true, vm, result: { connected: false, error: err } });
    }
  }, [methodMap, installConfig, locConfigMap]); // eslint-disable-line

  // ── reinstall (OTP-authorized uninstall, then install) ─────────────────────────
  // Linux only — see softwareStatusController.reinstall. Credentials come
  // exclusively from the asset record; only the OTP is manually entered,
  // fetched by the admin from Endpoint Central for this specific device.
  const runReinstall = useCallback(async (vm, otp) => {
    const key = vmKey(vm);
    patchMap(setReinstallMap, key, { state: 'loading', result: null });
    try {
      // Background job + polling: uninstall + install outlasts a gateway's
      // request timeout (504), so one long request can't be used.
      const { data: started } = await api.post('/software-status/reinstall-async', {
        ip_address: vm.ip_address, source: vm.source, port: 22, otp,
      });
      let r = null;
      const deadline = Date.now() + 30 * 60 * 1000;
      while (!r) {
        await new Promise((res) => setTimeout(res, 3000));
        if (Date.now() > deadline) throw new Error('Timed out waiting for the reinstall to finish — check the install log.');
        const { data: s } = await api.get(`/software-status/install-status/${started.job_id}`);
        if (s.state === 'done') r = s.result;
      }
      if (r.needs_credentials) {
        const err = missingCredsError(vm, r);
        message.warning(err);
        patchMap(setReinstallMap, key, { state: 'done', result: { uninstall: { connected: false, error: err }, install: null } });
      } else {
        patchMap(setReinstallMap, key, { state: 'done', result: r });
        setReinstallDetail({ open: true, vm, result: r });
      }
    } catch (e) {
      const err = e.response?.data?.error || e.message;
      const result = { uninstall: { connected: false, error: err }, install: null };
      patchMap(setReinstallMap, key, { state: 'done', result });
      setReinstallDetail({ open: true, vm, result });
    }
  }, []); // eslint-disable-line

  function openOtpPrompt(vm) {
    setOtpPrompt({ open: true, vm, otp: '' });
  }
  function confirmOtpPrompt() {
    const { vm, otp } = otpPrompt;
    if (!otp.trim()) return;
    setOtpPrompt({ open: false, vm: null, otp: '' });
    runReinstall(vm, otp.trim());
  }

  // ── filtered data ────────────────────────────────────────────────────────────
  const locationOptions = useMemo(
    () => (data?.locations || []).map(r => ({ label: r.location, value: r.location })),
    [data],
  );

  const filteredLocations = useMemo(() => {
    if (!data) return [];
    return data.locations
      .filter(r => !filterLocations.length || filterLocations.includes(r.location))
      .map(r => {
        const vms = (r.vms || []).filter(v => {
          if (filterStatus === 'installed'     && !v.me_installed) return false;
          if (filterStatus === 'not_installed' && v.me_installed)  return false;
          if (filterSources.length && !filterSources.includes(v.source)) return false;
          if (search) {
            const q = search.toLowerCase();
            return [v.vm_name, v.os_hostname, v.ip_address, v.os_type]
              .some(f => (f || '').toLowerCase().includes(q));
          }
          return true;
        });
        // Tag each VM with its location so per-location installer configs apply.
        const locatedVms     = vms.map(v => ({ ...v, location: r.location }));
        const installed      = locatedVms.filter(v =>  v.me_installed).length;
        const not_installed  = locatedVms.filter(v => !v.me_installed).length;
        const total          = locatedVms.length;
        const compliance_pct = total ? Math.round((installed / total) * 1000) / 10 : 0;
        return { ...r, vms: locatedVms, total, installed, not_installed, compliance_pct };
      })
      .filter(r => r.total > 0);
  }, [data, filterLocations, filterStatus, filterSources, search]);

  const overall = useMemo(() => {
    const o = filteredLocations.reduce(
      (a, r) => { a.total += r.total; a.installed += r.installed; a.not_installed += r.not_installed; return a; },
      { total: 0, installed: 0, not_installed: 0 },
    );
    o.compliance_pct = o.total ? Math.round((o.installed / o.total) * 1000) / 10 : 0;
    return o;
  }, [filteredLocations]);

  const hasFilters = filterLocations.length || filterStatus !== 'all' || filterSources.length || search;

  // ── VM row columns ───────────────────────────────────────────────────────────
  const vmColumns = [
    { title: 'VM Name',  dataIndex: 'vm_name',    width: 160, render: v => v || '—' },
    { title: 'Hostname', dataIndex: 'os_hostname', width: 160, render: v => v || '—' },
    {
      title: 'IP Address', dataIndex: 'ip_address', width: 135,
      render: v => <Typography.Text code style={{ fontSize: 12 }}>{v || '—'}</Typography.Text>,
    },
    {
      title: 'OS', dataIndex: 'os_type', width: 130,
      render: t => (
        <Tooltip title={t || 'Unknown'}>
          <Tag icon={isWindows(t) ? <WindowsOutlined /> : null}
            color={isWindows(t) ? 'blue' : 'default'}
            style={{ maxWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {t || 'Unknown'}
          </Tag>
        </Tooltip>
      ),
    },
    { title: 'Source', dataIndex: 'source', width: 130,
      render: v => <Tag color={SOURCE_COLOR[v] || 'default'}>{v}</Tag> },
    {
      title: 'Record', dataIndex: 'me_installed', width: 115, align: 'center',
      render: v => v
        ? <Tag icon={<CheckCircleFilled />} color="success">Installed</Tag>
        : <Tag icon={<CloseCircleFilled />} color="error">Not Installed</Tag>,
    },
    {
      title: (
        <Space>
          Live Check
          <Tooltip title="SSH: checks service status + binary file">
            <InfoCircleOutlined style={{ color: '#8c8c8c' }} />
          </Tooltip>
        </Space>
      ),
      width: 260,
      render: (_, vm) => {
        const vs = verifyMap[vmKey(vm)] || { state: 'idle' };
        const r  = vs.result;
        if (vs.state === 'loading') return <Spin size="small" />;
        if (vs.state === 'done' && r) {
          if (!r.connected) {
            // Distinguish "host is actually down" (ping failed too) from
            // "host is up but WinRM/SSH couldn't connect" (wrong
            // credentials, closed port, firewall) — the latter used to be
            // mislabeled "Unreachable", which reads as the host being down.
            const pingedOk = r.ping?.reachable;
            return (
              <Space wrap size={4}>
                <Tooltip title={pingedOk ? `Host responds to ping, but the agent check couldn't connect: ${r.error || 'no response'}` : (r.error || 'No ping response')}>
                  <Tag color={pingedOk ? 'warning' : 'error'} icon={<ExclamationCircleFilled />}>
                    {pingedOk ? 'Agent check failed (host is up)' : 'Unreachable'}
                  </Tag>
                </Tooltip>
                <Button size="small" icon={<ReloadOutlined />} onClick={() => runVerify(vm)} />
              </Space>
            );
          }
          if (r.restricted_shell) {
            return (
              <Space wrap size={4}>
                <Tooltip title={r.restricted_reason}>
                  <Tag color="warning" icon={<ExclamationCircleFilled />}>Restricted shell — can't check</Tag>
                </Tooltip>
                <Button size="small" type="link" style={{ padding: 0 }}
                  onClick={() => setVerifyDetail({ open: true, vm, result: r })}>Details</Button>
                <Button size="small" icon={<ReloadOutlined />} onClick={() => runVerify(vm)} />
              </Space>
            );
          }
          const svc  = r.service || {};
          const file = r.file   || {};
          const sm   = SVC_META[svc.status] || SVC_META.unknown;
          return (
            <Space wrap size={4}>
              <Tooltip title={`Service: ${svc.name || ''}`}>
                <Tag icon={<PlayCircleOutlined />} color={sm.color}>{sm.label}</Tag>
              </Tooltip>
              <Tooltip title={file.path || ''}>
                <Tag icon={<FileSearchOutlined />} color={file.exists ? 'success' : 'default'}>
                  {file.exists ? 'Binary ✓' : 'Binary ✗'}
                </Tag>
              </Tooltip>
              <Button size="small" type="link" style={{ padding: 0 }}
                onClick={() => setVerifyDetail({ open: true, vm, result: r })}>Details</Button>
              <Button size="small" icon={<ReloadOutlined />} onClick={() => runVerify(vm)} />
            </Space>
          );
        }
        return (
          <Button size="small" icon={<ThunderboltOutlined />} onClick={() => runVerify(vm)}>
            Verify
          </Button>
        );
      },
    },
    ...(canInstall ? [{
      title: (
        <Space>
          Install
          <Tooltip title="Select method then click Install. 'Try All' auto-tries every method until one succeeds.">
            <InfoCircleOutlined style={{ color: '#8c8c8c' }} />
          </Tooltip>
        </Space>
      ),
      width: 230,
      render: (_, vm) => {
        const key    = vmKey(vm);
        const is     = installMap[key] || { state: 'idle' };
        const ok     = configReady(vm);
        const win    = isWindows(vm.os_type);
        const method = methodMap[key] || cfgFor(vm).windows_method || 'ansible';

        let installContent;
        if (is.state === 'loading') {
          const label = WIN_METHOD_OPTIONS.find(o => o.value === (is.method || method))?.label || method;
          installContent = <Space size={4}><Spin size="small" /><Typography.Text type="secondary" style={{ fontSize: 11 }}>Installing via {label}…</Typography.Text></Space>;
        } else if (is.state === 'done' && is.result) {
          if (is.result.skipped) {
            installContent = (
              <Space size={4} wrap>
                <Tag color="blue">Skipped</Tag>
                <Typography.Text type="secondary" style={{ fontSize: 11 }}>{is.result.reason || 'Already installed'}</Typography.Text>
                <Button size="small" icon={<ReloadOutlined />} onClick={() => runInstall(vm)} />
              </Space>
            );
          } else {
            const success = is.result.connected && is.result.exitCode === 0;
            const usedMethod = is.result.succeeded_method || is.result.method || method;
            installContent = (
              <Space size={4} wrap>
                <Tag color={success ? 'success' : 'warning'}>
                  {success ? 'Done' : is.result.connected ? 'Check output' : 'Failed'}
                </Tag>
                {usedMethod && <Tag color={WIN_METHOD_COLORS[usedMethod] || 'default'} style={{ fontSize: 10 }}>{usedMethod}</Tag>}
                <Button size="small" type="link" style={{ padding: 0 }}
                  onClick={() => setInstallDetail({ open: true, vm, result: is.result })}>Output</Button>
                <Button size="small" icon={<ReloadOutlined />} onClick={() => runInstall(vm)} />
              </Space>
            );
          }
        } else {
          installContent = (
            <Space.Compact size="small">
              {win && (
                <Select
                  size="small"
                  value={method}
                  onChange={v => setMethodMap(prev => ({ ...prev, [key]: v }))}
                  popupMatchSelectWidth={false}
                  style={{ width: 88 }}
                  options={WIN_METHOD_OPTIONS.map(o => ({
                    value: o.value,
                    label: (
                      <Tooltip title={o.description} placement="left">
                        <span>{o.label}</span>
                      </Tooltip>
                    ),
                  }))}
                />
              )}
              <Tooltip title={!ok ? 'No installer configured — go to Admin → Install Configuration' : undefined}>
                <Button
                  size="small" type="primary" icon={<CloudDownloadOutlined />}
                  disabled={!ok}
                  onClick={() => runInstall(vm)}
                >
                  {win ? 'Install' : 'Install (SSH)'}
                </Button>
              </Tooltip>
            </Space.Compact>
          );
        }

        // Reinstall (OTP-authorized uninstall, then install) — Linux only,
        // see softwareStatusController.reinstall. Independent of whatever
        // the regular Install flow above is currently showing.
        const ri = reinstallMap[key] || { state: 'idle' };
        const reinstallContent = (
          ri.state === 'loading' ? (
            <Space size={4}><Spin size="small" /><Typography.Text type="secondary" style={{ fontSize: 11 }}>Reinstalling…</Typography.Text></Space>
          ) : ri.state === 'done' && ri.result ? (
            <Space size={4} wrap>
              <Tag color={ri.result.install?.connected && ri.result.install?.exitCode === 0 ? 'success' : 'warning'}>
                Reinstall: {ri.result.install?.connected && ri.result.install?.exitCode === 0 ? 'Done' : 'Check output'}
              </Tag>
              <Button size="small" type="link" style={{ padding: 0 }}
                onClick={() => setReinstallDetail({ open: true, vm, result: ri.result })}>Output</Button>
              <Button size="small" icon={<ReloadOutlined />} onClick={() => openOtpPrompt(vm)} />
            </Space>
          ) : (
            <Tooltip title="Uninstalls the agent (requires an OTP from the Endpoint Central console for this device), then installs it fresh">
              <Button size="small" icon={<ReloadOutlined />} onClick={() => openOtpPrompt(vm)}>
                Reinstall
              </Button>
            </Tooltip>
          )
        );

        return (
          <Space direction="vertical" size={4}>
            {installContent}
            {reinstallContent}
          </Space>
        );
      },
    }] : []),
  ];

  // ── location summary columns ─────────────────────────────────────────────────
  const locColumns = [
    {
      title: 'Location', dataIndex: 'location', width: 220,
      render: (v, r) => (
        <Space>
          <Typography.Text strong>{v}</Typography.Text>
          {r.not_installed > 0 && (
            <Tooltip title={`${r.not_installed} VM(s) need ME Agent`}>
              <WarningFilled style={{ color: '#faad14' }} />
            </Tooltip>
          )}
        </Space>
      ),
    },
    { title: 'Total',        dataIndex: 'total',         width: 90,  align: 'right', render: v => <strong>{v}</strong> },
    { title: 'Installed',    dataIndex: 'installed',     width: 90,  align: 'right', render: v => <span style={{ color: '#52c41a' }}>{v}</span> },
    { title: 'Not Installed',dataIndex: 'not_installed', width: 120, align: 'right', render: v => <span style={{ color: v > 0 ? '#ff4d4f' : '#8c8c8c' }}>{v}</span> },
    {
      title: 'Compliance', dataIndex: 'compliance_pct',
      render: (pct, r) => (
        <Space>
          <Progress percent={pct} size="small" strokeColor={complianceColor(pct)}
            style={{ width: 120, marginBottom: 0 }} format={() => null} />
          <Typography.Text strong style={{ color: complianceColor(pct), minWidth: 44 }}>{pct}%</Typography.Text>
          {r.not_installed > 0 && <Badge count={r.not_installed} color="#ff4d4f" />}
        </Space>
      ),
    },
    {
      title: '', width: 280, align: 'right',
      render: (_, r) => {
        const verifying  = r.vms.some(v => (verifyMap[vmKey(v)] || {}).state === 'loading');
        const installing = r.vms.some(v => (installMap[vmKey(v)] || {}).state === 'loading');
        const pendingV   = r.vms.filter(v => (verifyMap[vmKey(v)] || {}).state !== 'done').length;
        const notInst    = r.vms.filter(v => !v.me_installed);
        const pendingI   = notInst.filter(v => (installMap[vmKey(v)] || {}).state !== 'done').length;
        const anyNoCmd   = notInst.some(v => !configReady(v));

        return (
          <Space size={8}>
            <Button size="small" icon={<ThunderboltOutlined />} loading={verifying}
              onClick={async () => {
                setExpanded(p => p.includes(r.location) ? p : [...p, r.location]);
                for (const v of r.vms) await runVerify(v);
              }}>
              Verify All ({pendingV})
            </Button>
            {canInstall && (
              <Tooltip title={anyNoCmd ? 'Some VMs have no installer configured' : undefined}>
                <Button size="small" type="primary" icon={<CloudDownloadOutlined />}
                  loading={installing}
                  disabled={notInst.length === 0}
                  onClick={async () => {
                    setExpanded(p => p.includes(r.location) ? p : [...p, r.location]);
                    for (const v of notInst) await runInstall(v);
                  }}>
                  Install Missing ({pendingI})
                </Button>
              </Tooltip>
            )}
          </Space>
        );
      },
    },
  ];

  // ── render ───────────────────────────────────────────────────────────────────
  return (
    <div>
      <style>{DASH_CSS}</style>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 20 }}>
        <Space align="start">
          <SafetyCertificateOutlined style={{ fontSize: 24, color: '#1677ff', marginTop: 3 }} />
          <div>
            <Typography.Title level={4} style={{ margin: 0 }}>Software Status</Typography.Title>
            <Typography.Text type="secondary">
              ManageEngine Agent — verify &amp; install via SSH across Windows and Linux VMs
            </Typography.Text>
          </div>
        </Space>
        {isAdmin && (
          <Link to="/admin/install-config">
            <Tooltip title="Configure the credentials and method used to install the agent"><Button icon={<SettingOutlined />}>Install Configuration</Button></Tooltip>
          </Link>
        )}
      </div>

      {/* Summary cards */}
      <Row gutter={16} style={{ marginBottom: 20 }}>
        <Col xs={12} sm={6}>
          <StatCard index={0} title="Total Active VMs" value={overall.total}
            icon={<SafetyCertificateOutlined />} color="#1677ff" bg="rgba(22,119,255,0.12)" />
        </Col>
        <Col xs={12} sm={6}>
          <StatCard index={1} title="ME Installed" value={overall.installed}
            icon={<CheckCircleFilled />} color="#52c41a" bg="rgba(82,196,26,0.12)" />
        </Col>
        <Col xs={12} sm={6}>
          <StatCard index={2} title="Not Installed" value={overall.not_installed}
            icon={<CloseCircleFilled />} color={overall.not_installed > 0 ? '#ff4d4f' : '#8c8c8c'}
            bg={overall.not_installed > 0 ? 'rgba(255,77,79,0.12)' : 'rgba(140,140,140,0.14)'} />
        </Col>
        <Col xs={12} sm={6}>
          <Card size="small" className="dashcard" style={{ animationDelay: '120ms' }} bodyStyle={{ padding: '12px 16px' }}>
            <Statistic title="Overall Compliance" value={overall.compliance_pct} suffix="%"
              valueStyle={{ fontSize: 26, color: complianceColor(overall.compliance_pct) }} />
            <Progress percent={overall.compliance_pct} strokeColor={complianceColor(overall.compliance_pct)}
              showInfo={false} size="small" style={{ marginTop: 4 }} />
          </Card>
        </Col>
      </Row>

      {/* Filter bar */}
      <Card size="small" style={{ marginBottom: 16 }} bodyStyle={{ padding: '12px 16px' }}>
        <Row gutter={[12, 8]} align="middle">
          <Col xs={24} sm={7} md={5}>
            <Select mode="multiple" allowClear style={{ width: '100%' }} placeholder="Location"
              options={locationOptions} value={filterLocations} onChange={setFilterLocations} maxTagCount="responsive" />
          </Col>
          <Col xs={24} sm={5} md={4}>
            <Select style={{ width: '100%' }} value={filterStatus} onChange={setFilterStatus}
              options={[{ label: 'All', value: 'all' }, { label: 'Installed', value: 'installed' }, { label: 'Not Installed', value: 'not_installed' }]} />
          </Col>
          <Col xs={24} sm={7} md={5}>
            <Select mode="multiple" allowClear style={{ width: '100%' }} placeholder="Source"
              options={ALL_SOURCES.map(s => ({ label: s, value: s }))}
              value={filterSources} onChange={setFilterSources} maxTagCount="responsive" />
          </Col>
          <Col xs={24} sm={8} md={6}>
            <Input prefix={<SearchOutlined />} placeholder="VM / hostname / IP / OS"
              allowClear value={search} onChange={e => setSearch(e.target.value)} />
          </Col>
          <Col xs={24} sm={4} md={4} style={{ display: 'flex', gap: 8 }}>
            {hasFilters && <Button onClick={() => { setFilterLocations([]); setFilterStatus('all'); setFilterSources([]); setSearch(''); }}>Clear</Button>}
            <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>Refresh</Button>
          </Col>
        </Row>
      </Card>

      {/* Main table */}
      <Table
        rowKey="location" loading={loading} dataSource={filteredLocations}
        columns={locColumns} pagination={false} size="middle"
        expandable={{
          expandedRowKeys: expanded,
          onExpand: (open, r) => setExpanded(p => open ? [...p, r.location] : p.filter(k => k !== r.location)),
          expandedRowRender: (r) => (
            <Table
              rowKey={v => `${v.ip_address}||${v.source}`}
              dataSource={r.vms} columns={vmColumns}
              pagination={r.vms.length > 50 ? { pageSize: 50, size: 'small', showTotal: t => `${t} total` } : false}
              size="small" style={{ margin: '0 0 8px 0' }}
              scroll={{ x: 'max-content' }}
              rowClassName={v => !v.me_installed ? 'row-warning' : ''}
            />
          ),
        }}
        footer={() => (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {filteredLocations.length} location{filteredLocations.length !== 1 ? 's' : ''} · {overall.total} VMs · decommissioned excluded
          </Typography.Text>
        )}
      />

      {/* ── Verify detail modal ─────────────────────────────────────────── */}
      <Modal
        open={verifyDetail.open}
        title={<Space><FileSearchOutlined />Verify — {verifyDetail.vm?.vm_name || verifyDetail.vm?.ip_address}</Space>}
        onCancel={() => setVerifyDetail({ open: false, vm: null, result: null })}
        footer={[
          <Button key="rv" icon={<ReloadOutlined />}
            onClick={() => { setVerifyDetail(s => ({ ...s, open: false })); runVerify(verifyDetail.vm); }}>Re-verify</Button>,
          <Button key="cl" type="primary" onClick={() => setVerifyDetail({ open: false, vm: null, result: null })}>Close</Button>,
        ]}
        width={680} destroyOnClose
      >
        {verifyDetail.result && <VerifyDetail vm={verifyDetail.vm} result={verifyDetail.result} />}
      </Modal>

      {/* ── Install output modal ─────────────────────────────────────────── */}
      <Modal
        open={installDetail.open}
        title={<Space><CloudDownloadOutlined />Install Output — {installDetail.vm?.vm_name || installDetail.vm?.ip_address}</Space>}
        onCancel={() => setInstallDetail({ open: false, vm: null, result: null })}
        footer={[
          <Button key="ver" icon={<ThunderboltOutlined />}
            onClick={() => { setInstallDetail(s => ({ ...s, open: false })); runVerify(installDetail.vm); }}>
            Verify Now
          </Button>,
          <Button key="cl" type="primary" onClick={() => setInstallDetail({ open: false, vm: null, result: null })}>Close</Button>,
        ]}
        width={700} destroyOnClose
      >
        {installDetail.result && <InstallDetail vm={installDetail.vm} result={installDetail.result} />}
      </Modal>

      {/* ── Reinstall: OTP prompt ─────────────────────────────────────────── */}
      <Modal
        title={<Space><ReloadOutlined />Reinstall — {otpPrompt.vm?.vm_name || otpPrompt.vm?.ip_address}</Space>}
        open={otpPrompt.open}
        onOk={confirmOtpPrompt}
        onCancel={() => setOtpPrompt({ open: false, vm: null, otp: '' })}
        okText="Uninstall &amp; Reinstall"
        okButtonProps={{ danger: true, disabled: !otpPrompt.otp.trim() }}
        destroyOnClose
      >
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          Fetch the uninstall OTP for this device from the Endpoint Central console (Agent →
          Computers → View OTP), then enter it below. The
          agent is uninstalled first (authorized by this OTP), and only if that succeeds is it
          installed fresh again.
        </Typography.Paragraph>
        <Input
          placeholder="Enter OTP"
          value={otpPrompt.otp}
          onChange={e => setOtpPrompt(s => ({ ...s, otp: e.target.value }))}
          onPressEnter={confirmOtpPrompt}
          autoFocus
        />
      </Modal>

      {/* ── Reinstall output modal ────────────────────────────────────────── */}
      <Modal
        open={reinstallDetail.open}
        title={<Space><ReloadOutlined />Reinstall Output — {reinstallDetail.vm?.vm_name || reinstallDetail.vm?.ip_address}</Space>}
        onCancel={() => setReinstallDetail({ open: false, vm: null, result: null })}
        footer={[
          <Button key="ver" icon={<ThunderboltOutlined />}
            onClick={() => { setReinstallDetail(s => ({ ...s, open: false })); runVerify(reinstallDetail.vm); }}>
            Verify Now
          </Button>,
          <Button key="cl" type="primary" onClick={() => setReinstallDetail({ open: false, vm: null, result: null })}>Close</Button>,
        ]}
        width={700} destroyOnClose
      >
        {reinstallDetail.result && <ReinstallDetail vm={reinstallDetail.vm} result={reinstallDetail.result} />}
      </Modal>

      <style>{`
        .row-warning td { background: #fff2f0 !important; }
        .row-warning:hover td { background: #ffe7e4 !important; }
        body[data-theme="dark"] .row-warning td { background: rgba(255,77,79,0.14) !important; }
        body[data-theme="dark"] .row-warning:hover td { background: rgba(255,77,79,0.22) !important; }
      `}</style>
    </div>
  );
}

// ── Verify detail panel ──────────────────────────────────────────────────────
function VerifyDetail({ vm, result }) {
  const svc    = result.service || {};
  const file   = result.file   || {};
  const sm     = SVC_META[svc.status] || SVC_META.unknown;
  const osMeta = getOsMeta(vm?.os_type || result.meta?.os_type);
  const win    = isWindows(vm?.os_type);

  const pingTag = result.ping ? (
    <Tag color={result.ping.reachable ? 'green' : 'red'}>
      Ping: {result.ping.reachable
        ? `reachable${result.ping.time_ms != null ? ` · ${result.ping.time_ms} ms` : ''}`
        : 'no response'}
    </Tag>
  ) : null;

  if (!result.connected) {
    return (
      <Space direction="vertical" style={{ width: '100%' }} size={12}>
        {pingTag && <Space>{pingTag}</Space>}
        <Alert type="error" showIcon message="Could not connect" description={result.error} />
      </Space>
    );
  }

  if (result.restricted_shell) {
    const rf = result.file;
    return (
      <Space direction="vertical" style={{ width: '100%' }} size={12}>
        <Space>{pingTag}<Tag>credentials: {result.meta?.credentials_source || 'stored'}</Tag></Space>
        <Alert
          type={rf?.exists ? 'success' : 'warning'}
          showIcon
          message={rf?.exists
            ? 'Agent binary found — but the service state is unavailable'
            : "Connected, but can't run the check — this account has a restricted shell"}
          description={rf?.exists
            ? `The account is locked to a non-interactive shell (commonly OpenSSH's ForceCommand
               internal-sftp), so the diagnostic command never ran and the service state is unknown.
               The agent's binary was found over SFTP, so the agent is installed — use an account with
               normal shell access to see whether its service is actually running.`
            : rf
              ? `The account is locked to a non-interactive shell (commonly OpenSSH's ForceCommand
                 internal-sftp), so the diagnostic command never ran. The binary wasn't found over SFTP
                 either, but that is not proof it's missing: SFTP-only accounts are usually chrooted, so
                 absolute paths can be invisible to them. Use an account with normal shell access for a
                 real Service/Binary check on this host.`
              : `SSH accepted the login and opened a command channel, but the account is locked to a
                 non-interactive shell (commonly OpenSSH's ForceCommand internal-sftp for SFTP-only
                 accounts), so the diagnostic command never actually ran. This isn't the same as the
                 agent being missing — use an account with normal shell access to get a real
                 Service/Binary check on this host.`}
        />
        {rf && (
          <Card size="small" title={<Space><FileSearchOutlined />Binary</Space>}>
            <Tag color={rf.exists ? 'success' : 'default'}
              icon={rf.exists ? <CheckCircleFilled /> : <CloseCircleFilled />}
              style={{ fontSize: 13, padding: '2px 10px' }}>
              {rf.exists ? 'Found' : 'Not Found'}
            </Tag>
            <Typography.Text type="secondary" style={{ display: 'block', marginTop: 6, fontSize: 11, wordBreak: 'break-all' }}>
              {rf.path}
            </Typography.Text>
          </Card>
        )}
        <Typography.Text type="secondary" style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase' }}>
          Raw response
        </Typography.Text>
        <TerminalBox>{result.restricted_reason}</TerminalBox>
      </Space>
    );
  }

  return (
    <Space direction="vertical" style={{ width: '100%' }} size={16}>
      <Space>
        <Tag icon={win ? <WindowsOutlined /> : null} color={win ? 'blue' : 'default'}>
          {win ? 'Windows' : 'Linux'} verification
        </Tag>
        {pingTag}
        {result.meta?.credentials_source && <Tag>credentials: {result.meta.credentials_source}</Tag>}
      </Space>
      <Row gutter={16}>
        <Col span={12}>
          <Card size="small" title={<Space><PlayCircleOutlined />Service</Space>}>
            <Tag color={sm.color} icon={sm.icon} style={{ fontSize: 13, padding: '2px 10px' }}>{sm.label}</Tag>
            <Typography.Text type="secondary" style={{ display: 'block', marginTop: 6, fontSize: 11, wordBreak: 'break-all' }}>
              {svc.status && svc.status !== 'not_found' && svc.name
                ? svc.name
                : (svc.checked?.length ? svc.checked.join(' / ') : osMeta.serviceName)}
            </Typography.Text>
          </Card>
        </Col>
        <Col span={12}>
          <Card size="small" title={<Space><FileSearchOutlined />Binary</Space>}>
            <Tag color={file.exists ? 'success' : 'default'}
              icon={file.exists ? <CheckCircleFilled /> : <CloseCircleFilled />}
              style={{ fontSize: 13, padding: '2px 10px' }}>
              {file.exists ? 'Found' : 'Not Found'}
            </Tag>
            <Typography.Text type="secondary" style={{ display: 'block', marginTop: 6, fontSize: 11, wordBreak: 'break-all' }}>
              {file.exists
                ? file.path
                : (file.checked?.length ? file.checked.join(' · ') : (file.path || osMeta.binaryPath))}
            </Typography.Text>
          </Card>
        </Col>
      </Row>
      <Alert type={result.installed ? 'success' : 'warning'} showIcon
        message={result.installed ? 'ManageEngine Agent is installed.' : 'ManageEngine Agent is not installed.'} />
      {svc.output && (
        <>
          <Typography.Text type="secondary" style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase' }}>
            {win ? 'PowerShell output' : 'systemctl output'}
          </Typography.Text>
          <TerminalBox>{svc.output}</TerminalBox>
        </>
      )}
    </Space>
  );
}

// ── Install detail panel ─────────────────────────────────────────────────────
function InstallDetail({ vm, result }) {
  const win     = isWindows(vm?.os_type || result.platform);
  const success = result.connected && result.exitCode === 0;
  const usedMethod = result.succeeded_method || result.method;

  if (!result.connected) {
    return (
      <Space direction="vertical" style={{ width: '100%' }} size={12}>
        <Alert type="error" showIcon message="Connection failed" description={result.error} />
        {result.tried && <TriedMethods tried={result.tried} />}
        {result.output && (
          <>
            <Typography.Text type="secondary" style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase' }}>
              Output
            </Typography.Text>
            <TerminalBox>{result.output}</TerminalBox>
          </>
        )}
      </Space>
    );
  }

  return (
    <Space direction="vertical" style={{ width: '100%' }} size={16}>
      <Space wrap>
        <Tag icon={win ? <WindowsOutlined /> : null} color={win ? 'blue' : 'default'}>
          {win ? 'Windows' : 'Linux'} install
        </Tag>
        {usedMethod && <Tag color={WIN_METHOD_COLORS[usedMethod] || 'default'}>{usedMethod}</Tag>}
        <Tag color={success ? 'success' : 'warning'}>
          Exit code: {result.exitCode ?? '—'}
        </Tag>
      </Space>

      {result.tried && <TriedMethods tried={result.tried} />}

      <Alert
        type={success ? 'success' : 'warning'} showIcon
        message={success
          ? 'Install completed successfully. Click "Verify Now" to confirm the agent is running.'
          : 'Install command finished but may have had issues. Review the output below.'}
      />
      {result.command && (
        <>
          <Typography.Text type="secondary" style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase' }}>
            Command
          </Typography.Text>
          <TerminalBox>{result.command}</TerminalBox>
        </>
      )}
      {result.output && (
        <>
          <Typography.Text type="secondary" style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase' }}>
            Output
          </Typography.Text>
          <TerminalBox>{result.output}</TerminalBox>
        </>
      )}
    </Space>
  );
}

// One step (uninstall or install) within the Reinstall output modal — same
// connected/exitCode/command/output shape as InstallDetail above, just
// titled and stacked rather than being the whole modal body.
function StepResult({ title, result }) {
  if (!result) return null;
  const success = result.connected && result.exitCode === 0;

  if (result.skipped) {
    return (
      <Space direction="vertical" style={{ width: '100%' }} size={8}>
        <Typography.Text strong>{title}</Typography.Text>
        <Alert type="info" showIcon message="Skipped" description={result.reason} />
      </Space>
    );
  }
  if (!result.connected) {
    return (
      <Space direction="vertical" style={{ width: '100%' }} size={8}>
        <Typography.Text strong>{title}</Typography.Text>
        <Alert type="error" showIcon message="Connection failed" description={result.error} />
        {result.output && (
          <>
            <Typography.Text type="secondary" style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase' }}>
              Output
            </Typography.Text>
            <TerminalBox>{result.output}</TerminalBox>
          </>
        )}
      </Space>
    );
  }
  return (
    <Space direction="vertical" style={{ width: '100%' }} size={8}>
      <Space wrap>
        <Typography.Text strong>{title}</Typography.Text>
        <Tag color={success ? 'success' : 'warning'}>Exit code: {result.exitCode ?? '—'}</Tag>
      </Space>
      {result.command && (
        <>
          <Typography.Text type="secondary" style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase' }}>
            Command
          </Typography.Text>
          <TerminalBox>{result.command}</TerminalBox>
        </>
      )}
      {result.output && (
        <>
          <Typography.Text type="secondary" style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase' }}>
            Output
          </Typography.Text>
          <TerminalBox>{result.output}</TerminalBox>
        </>
      )}
    </Space>
  );
}

function ReinstallDetail({ vm, result }) {
  const { uninstall, install } = result;
  return (
    <Space direction="vertical" style={{ width: '100%' }} size={20}>
      <StepResult title="1. Uninstall" result={uninstall} />
      <Divider style={{ margin: 0 }} />
      {install ? (
        <StepResult title="2. Install" result={install} />
      ) : (
        <Alert type="warning" showIcon
          message="Install step not attempted"
          description="The uninstall step didn't clearly succeed, so the install step was skipped — review the uninstall output above before retrying." />
      )}
    </Space>
  );
}

function TriedMethods({ tried }) {
  return (
    <Space wrap size={4}>
      <Typography.Text type="secondary" style={{ fontSize: 11 }}>Methods tried:</Typography.Text>
      {tried.map((t, i) => {
        const ok = t.connected && t.exitCode === 0;
        const color = ok ? 'success' : t.connected ? 'warning' : 'error';
        return (
          <Tooltip key={i} title={t.error || (ok ? 'Succeeded' : `Exit ${t.exitCode ?? 'no connection'}`)}>
            <Tag color={color} style={{ fontSize: 10 }}>
              {t.method} {ok ? '✓' : '✗'}
            </Tag>
          </Tooltip>
        );
      })}
    </Space>
  );
}

function TerminalBox({ children }) {
  return (
    <pre style={{
      background: '#1a1a2e', color: '#e0e0e0', borderRadius: 6,
      padding: '10px 14px', fontSize: 12, lineHeight: 1.6, margin: 0,
      overflowX: 'auto', maxHeight: 300, overflowY: 'auto',
      whiteSpace: 'pre-wrap', wordBreak: 'break-word',
    }}>
      {children}
    </pre>
  );
}
