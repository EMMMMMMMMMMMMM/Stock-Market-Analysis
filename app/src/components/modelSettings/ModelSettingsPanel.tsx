import { useEffect, useState } from 'react';
import { Alert, Button, Card, Input, Skeleton, Space, Typography, Upload } from 'antd';
import { modelSettingsRequest, readEncryptedBackup, type ModelStatus } from '../../api/modelSettings';
const { Paragraph, Text } = Typography;
export default function ModelSettingsPanel() {
  const [status, setStatus] = useState<ModelStatus | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [password, setPassword] = useState('');
  const [bundle, setBundle] = useState<unknown>();
  const load = async () => {
    setLoading(true); setError('');
    try { setStatus(await modelSettingsRequest<ModelStatus>()); }
    catch (e) { setError(e instanceof Error ? e.message : '状态读取失败'); }
    finally { setLoading(false); }
  };
  useEffect(() => { void load(); }, []);
  const run = async (action: () => Promise<void>) => {
    setBusy(true); setError(''); setNotice('');
    try { await action(); }
    catch (e) { setError(e instanceof Error ? e.message : '操作失败，请重试'); }
    finally { setBusy(false); }
  };
  const save = () => {
    const value = apiKey; setApiKey('');
    void run(async () => { await modelSettingsRequest('', 'PUT', { apiKey: value }); await load(); setNotice('密钥已保存到本机系统钥匙串'); });
  };
  const exportBundle = () => {
    const value = password; setPassword('');
    void run(async () => {
      const encrypted = await modelSettingsRequest('/export', 'POST', { password: value });
      const url = URL.createObjectURL(new Blob([JSON.stringify(encrypted)], { type: 'application/json' }));
      const link = document.createElement('a'); link.href = url; link.download = 'stockradar-deepseek.encrypted.json'; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000); setNotice('已导出加密备份，请单独保管口令');
    });
  };
  const importBundle = () => {
    const value = password, encrypted = bundle; setPassword(''); setBundle(undefined);
    void run(async () => { await modelSettingsRequest('/import', 'POST', { password: value, bundle: encrypted }); await load(); setNotice('已导入本机系统钥匙串'); });
  };
  return <Card title="模型设置与安全迁移" style={{ maxWidth: 820, margin: '24px auto' }}>
    <Paragraph>当前模型：DeepSeek V4.1 Flash · high。回答由本机服务流式转发；已保存密钥不会回显。</Paragraph>
    {loading ? <Skeleton active /> : <>
      {status && <Paragraph><Text strong>{status.configured ? '已配置' : '未配置'}</Text> · {status.supported ? 'macOS 系统钥匙串' : `暂不支持此平台的安全存储：${status.platform}`}</Paragraph>}
      {!status && <Button onClick={() => void load()}>重试读取状态</Button>}
      {status?.supported && <Space orientation="vertical" style={{ width: '100%' }} size="middle">
        <Input.Password aria-label="DeepSeek API Key" placeholder="输入新的 DeepSeek API Key" autoComplete="new-password" value={apiKey} onChange={e => setApiKey(e.target.value)} disabled={busy} />
        <Space>
          <Button type="primary" disabled={busy || !apiKey} onClick={save}>保存或更换密钥</Button>
          <Button disabled={busy || !status.configured} onClick={() => void run(async () => { await modelSettingsRequest('/test', 'POST', {}); setNotice('连接成功，账户支持 deepseek-flash / high'); })}>测试连接</Button>
          <Button disabled={busy} onClick={() => void load()}>刷新状态</Button>
        </Space>
        <Paragraph>换浏览器无需迁移。换电脑可重新输入密钥，或将加密备份导入新电脑。备份口令至少12字符，不会保存；请与备份文件分开保管。目前两端服务均需 macOS。</Paragraph>
        <Input.Password aria-label="备份口令" placeholder="独立备份口令（至少12字符）" autoComplete="new-password" value={password} onChange={e => setPassword(e.target.value)} disabled={busy} />
        <Space wrap>
          <Button disabled={busy || !status.configured || password.length < 12} onClick={exportBundle}>导出加密备份</Button>
          <Upload showUploadList={false} accept=".json" disabled={busy} beforeUpload={file => {
            void run(async () => { setBundle(await readEncryptedBackup(file)); setNotice('加密文件已载入，请输入备份口令后导入'); }); return false;
          }}><Button disabled={busy}>选择加密备份</Button></Upload>
          <Button disabled={busy || !bundle || password.length < 12} onClick={importBundle}>导入到本机</Button>
        </Space>
      </Space>}
    </>}
    {busy && <Paragraph aria-live="polite">正在处理，请稍候…</Paragraph>}
    {error && <Alert type="error" title={error} showIcon style={{ marginTop: 16 }} />}
    {notice && <Alert type="success" title={notice} showIcon style={{ marginTop: 16 }} />}
  </Card>;
}
