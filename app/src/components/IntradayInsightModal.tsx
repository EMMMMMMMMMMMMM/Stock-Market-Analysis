import { useEffect, useState } from 'react';
import { Alert, Button, Modal, Popover, Skeleton, Space } from 'antd';
import { fetchMinutesStream, type MinutesStreamResponse } from '../api/market';
import { computeIntradayMetrics } from '../core/intradayInsight';
import IntradayChartSVG from './IntradayChartSVG';

interface Props { code: string; date: string | null; onClose: () => void }

export default function IntradayInsightModal({ code, date, onClose }: Props) {
  const [result, setResult] = useState<MinutesStreamResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!date) return;
    let alive = true;
    setLoading(true); setResult(null); setExpanded(false);
    fetchMinutesStream(code, date).then((v) => { if (alive) setResult(v); })
      .catch((e) => { if (alive) setResult({ ok: false, code, date, items: [], source: null, granularity: null, cacheHit: false, prevClose: null, reason: String(e), retryable: true }); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [code, date, retry]);
  const metrics = result?.ok ? computeIntradayMetrics(result.items) : null;
  return <Modal title={`${date ?? ''} 分时总结`} open={!!date} onCancel={onClose} footer={null} width={800}>
    {loading ? <Skeleton active paragraph={{ rows: 5 }} /> : result?.ok && metrics ? <>
      <Space wrap style={{ marginBottom: 10 }}>
        <span className="tag tag-sm tag-neutral">{result.source}</span>
        <span className="tag tag-sm tag-neutral">{result.granularity}</span>
        <span className="tag tag-sm tag-accent">缓存：{result.cacheHit ? '命中' : '未命中'}</span>
      </Space>
      <Popover content={<div>{metrics.summary.map((s) => <p key={s}>{s}</p>)}</div>} title="分时结构摘要" trigger="hover">
        <Button>查看摘要</Button>
      </Popover>
      <Button onClick={() => setExpanded((v) => !v)} style={{ marginLeft: 8 }}>{expanded ? '收起详情' : '展开详情'}</Button>
      <div style={{ marginTop: 12 }}>{metrics.summary.join('；')}</div>
      {expanded && <div style={{ marginTop: 16 }}><IntradayChartSVG data={result.items} code={code} height={380} /></div>}
    </> : <Alert type="error" showIcon title={result?.reason ?? '分时数据不可用'} action={<Button onClick={() => setRetry((n) => n + 1)}>重试</Button>} />}
  </Modal>;
}
