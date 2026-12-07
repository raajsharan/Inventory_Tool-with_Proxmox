import { useState } from 'react';
import { App, Button, Typography, Upload } from 'antd';
import { UploadOutlined } from '@ant-design/icons';
import api from '../api/client';

const { Text } = Typography;

export const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/**
 * Sends a new installer / package version to the server. The backend stores it and
 * points the matching path in the install config at it, so the next install uses the
 * new file without a manual copy or a Save.
 *
 *   url        upload endpoint, e.g. '/software-status/install-config/upload'
 *   kind       which file this is (the backend validates it against its own whitelist)
 *   accept     file-picker filter, e.g. '.bin,.sh,.run'
 *   location   optional — only sent when set (per-location configs)
 *   onUploaded called with the response; data.uploaded = { path, filename, size, sha256, ... }
 */
export default function InstallerUploadButton({ url, kind, accept, location, onUploaded }) {
  const { message } = App.useApp();
  const [pct, setPct] = useState(null); // null = idle

  const send = async (file) => {
    const fd = new FormData();
    fd.append('kind', kind);
    if (location) fd.append('location', location);
    fd.append('file', file);
    setPct(0);
    try {
      const { data } = await api.post(url, fd, {
        timeout: 0, // installers are large; the server enforces its own limits
        onUploadProgress: (e) => { if (e.total) setPct(Math.round((e.loaded / e.total) * 100)); },
      });
      message.success(`Uploaded ${data.uploaded.filename} — the install configuration now uses it`);
      onUploaded(data);
    } catch (e) {
      message.error(e.response?.data?.error || 'Upload failed');
    } finally {
      setPct(null);
    }
  };

  return (
    <Upload
      accept={accept} showUploadList={false} maxCount={1} disabled={pct != null}
      beforeUpload={(file) => { send(file); return false; }}
    >
      <Button size="small" icon={<UploadOutlined />} loading={pct != null}>
        {pct == null ? 'Upload new version' : (pct >= 100 ? 'Saving…' : `Uploading ${pct}%`)}
      </Button>
    </Upload>
  );
}

/** "Uploaded <name> · 12.3 MB · SHA-256 abcd…" line shown under an upload button. */
export function UploadedFileInfo({ info }) {
  if (!info) return null;
  return (
    <Text type="secondary" style={{ fontSize: 11, display: 'block', marginTop: 2 }}>
      Uploaded <Text code style={{ fontSize: 11 }}>{info.filename}</Text>
      {' · '}{fmtSize(info.size)}{' · SHA-256 '}
      <Text code style={{ fontSize: 11 }}>{info.sha256.slice(0, 16)}…</Text>
    </Text>
  );
}
