import { useEffect, useState } from 'react';
import { Alert, Button, Card, Skeleton, Space, Tag } from 'antd';
import type { AnalysisSnapshot } from '../../core/quant';

interface ChainNode { nodeId: string; nodeName: string; tier: 'upstream' | 'midstream' | 'downstream'; roleLevel?: string; stockCodes: string[] }
interface ChainInfo {
  status: string;
  chainId?: string;
  chainName?: string;
  parentChainId?: string | null;
  parentChainName?: string | null;
  nodeId?: string;
  nodeName?: string;
  roleLevel?: string | null;
  peerStockCodes?: string[];
}
interface ChainDetails {
  status: string;
  chainName?: string;
  parentChainId?: string | null;
  parentChainName?: string | null;
  subChains?: { chainId: string; chainName: string }[];
  nodes?: ChainNode[];
}

export function IndustryChainTab({ snapshot }: { snapshot: AnalysisSnapshot }) {
  const isLegacy = Boolean(snapshot.chainNodeId && !('chainId' in snapshot && (snapshot as any).chainId));
  const [state, setState] = useState<'loading' | 'ok' | 'fail'>('loading');
  const [info, setInfo] = useState<ChainInfo | null>(null);
  const [details, setDetails] = useState<ChainDetails | null>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let alive = true;
    // 旧快照严格保留历史单节点语义，不发起实时补查避免破坏不可变快照
    if (isLegacy) {
      setState('ok');
      return;
    }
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
  }, [snapshot.stockCode, retry, isLegacy]);

  // 旧快照严格展示历史单节点卡片与完整拓扑待刷新提示
  if (isLegacy) {
    return <div>
      <Alert
        type="info"
        showIcon
        title="完整拓扑待刷新"
        description="当前为历史快照，仅记录当时单个产业链节点。重新运行 AI 分析以生成最新三段式产业链拓扑。"
        style={{ marginBottom: 12 }}
      />
      <Card title="产业链节点记录（历史快照）" size="small" style={{ maxWidth: 360, background: '#1a1f2c' }}>
        <div style={{ padding: 6 }}>
          <b>节点：{snapshot.chainNodeId}</b>
          <div style={{ fontSize: 12, color: '#9aa5b8', marginTop: 4 }}>层级定位：产业链节点（完整三段式拓扑待刷新）</div>
        </div>
      </Card>
    </div>;
  }

  if (state === 'loading') return <Skeleton active paragraph={{ rows: 4 }} />;
  if (state === 'fail') return <Alert type="error" title="产业链拓扑加载失败" action={<Button onClick={() => setRetry((v) => v + 1)}>重试</Button>} />;
  if (!info?.chainId || !details?.nodes?.length) return <Alert type="info" title="当前个股暂无产业链拓扑" description="未命中静态赛道字典" />;
  const labels = { upstream: '上游原料', midstream: '中游制造', downstream: '下游终端' };
  const parentName = details.parentChainName ?? info.parentChainName;
  return <div>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
      <h3 style={{ margin: 0 }}>{details.chainName ?? info.chainName}</h3>
      {parentName && <Tag color="blue">母赛道：{parentName}</Tag>}
    </div>
    {details.subChains && details.subChains.length > 0 && (
      <div style={{ fontSize: 12, color: '#9aa5b8', marginBottom: 8 }}>
        关联细分专题赛道：{details.subChains.map((s) => s.chainName).join('、')}
      </div>
    )}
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
