import { useEffect, useState } from 'react';
import { Alert, Button, Card, Skeleton, Space, Tag } from 'antd';
import type { AnalysisSnapshot } from '../../core/quant';

interface ChainNode { nodeId: string; nodeName: string; tier: 'upstream' | 'midstream' | 'downstream'; roleLevel?: string; stockCodes: string[] }
interface ChainInfo { status: string; chainId?: string; chainName?: string; nodeId?: string; nodeName?: string; roleLevel?: string | null; peerStockCodes?: string[] }
interface ChainDetails { status: string; chainName?: string; nodes?: ChainNode[] }

export function IndustryChainTab({ snapshot }: { snapshot: AnalysisSnapshot }) {
  const [state, setState] = useState<'loading' | 'ok' | 'fail'>('loading');
  const [info, setInfo] = useState<ChainInfo | null>(null);
  const [details, setDetails] = useState<ChainDetails | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let alive = true;
    setState('loading');
    (async () => {
      const code = (snapshot.stockCode ?? '').replace(/^(sh|sz|bj)/i, '');
      if (!code) { if (alive) { setInfo(null); setState('ok'); } return; }
      const first = await fetch(`/api/quant/chain/stock/${encodeURIComponent(code)}`);
      if (!first.ok) throw new Error('节点查询失败');
      const chain: ChainInfo = (await first.json()).data;
      if (chain.status !== 'available' || !chain.chainId) { if (alive) { setInfo(chain); setDetails(null); setState('ok'); } return; }
      const second = await fetch(`/api/quant/chain/${encodeURIComponent(chain.chainId)}`);
      if (!second.ok) throw new Error('拓扑查询失败');
      const topology: ChainDetails = (await second.json()).data;
      if (alive) { setInfo(chain); setDetails(topology); setState('ok'); }
    })().catch(() => { if (alive) setState('fail'); });
    return () => { alive = false; };
  }, [snapshot.stockCode, retry]);
  if (state === 'loading') return <Skeleton active paragraph={{ rows: 4 }} />;
  if (state === 'fail') return <Alert type="error" title="产业链拓扑加载失败" action={<Button onClick={() => setRetry((v) => v + 1)}>重试</Button>} />;
  if (!info?.chainId || !details?.nodes?.length) return <Alert type="info" title="当前个股暂无产业链拓扑" description={snapshot.chainNodeId ? `旧快照节点：${snapshot.chainNodeId}。完整拓扑待刷新。` : '未命中静态赛道字典'} />;
  const labels = { upstream: '上游原料', midstream: '中游制造', downstream: '下游终端' };
  return <div>
    <h3>{details.chainName ?? info.chainName}</h3>
    {snapshot.chainNodeId && !('chainId' in snapshot) && <Alert type="info" title="旧快照缺少 chainId；以下为实时字典查询结果" style={{ marginBottom: 12 }} />}
    <Space align="start" wrap style={{ width: '100%' }}>
      {(['upstream', 'midstream', 'downstream'] as const).map((tier) => <Card key={tier} title={labels[tier]} size="small" style={{ minWidth: 190, background: '#1a1f2c' }}>
        {details.nodes!.filter((n) => n.tier === tier).map((node) => <div key={node.nodeId} style={{ marginBottom: 9, padding: 7, border: node.nodeId === info.nodeId ? '1px solid #9f7aea' : '1px solid #2d3748', borderRadius: 5 }}>
          <b>{node.nodeName}</b> {node.nodeId === info.nodeId && <Tag color="purple">当前股票</Tag>}
          <div style={{ fontSize: 12, color: '#9aa5b8' }}>{node.roleLevel ? ({ leader: '链主龙头', core_supplier: '核心供应商', supporting: '普通配套', unknown: '产业链节点' }[node.roleLevel] ?? '产业链节点') : '产业链节点'}</div>
          {node.nodeId === info.nodeId && <div style={{ fontSize: 12 }}>同节点可比：{info.peerStockCodes?.join('、') || '暂无'}</div>}
        </div>)}
      </Card>)}
    </Space>
  </div>;
}
