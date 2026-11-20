import { useEffect, useState } from 'react';
import { Alert, Button, Card, Skeleton, Space } from 'antd';
import type { AnalysisSnapshot } from '../../core/quant';
import { fetchSector } from '../../api/market';
import { getChain, getChainAsync } from '../../core/sector';
import { lookupName } from '../../core/dict';
import { SectorLink } from '../SectorLink';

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

export function IndustryChainTab({ snapshot, stockName: propStockName, industryName }: { snapshot: AnalysisSnapshot; stockName?: string; industryName?: string | null }) {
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
      if (chain.status === 'available' && chain.chainId) {
        const second = await fetch(`/api/quant/chain/${encodeURIComponent(chain.chainId)}`);
        if (!second.ok) throw new Error('拓扑查询失败');
        const topology: ChainDetails = (await second.json()).data;
        if (alive) { setInfo(chain); setDetails(topology); setState('ok'); }
        return;
      }

      // 智能降级链路：未命中服务端静态赛道字典时，联动真实行业/概念及扩展核心产业链知识库
      try {
        let concepts: string[] = industryName ? [industryName] : [];
        let matchedTopic = '';
        let sectorFetchFailed = false;
        try {
          const sec = await fetchSector(code);
          if (sec.industry) concepts.push(sec.industry);
          if (sec.concepts?.length) concepts.push(...sec.concepts);
        } catch {
          sectorFetchFailed = true;
        }

        // 若为 ETF 或概念未取到，根据实际传入名称或字典匹配赛道
        const stockName = propStockName || lookupName(code) || (snapshot as any).stockName || code;
        const TOPIC_KEYS = ['人工智能', '算力', '半导体', '芯片', '动力电池', '新能源车', '机器人', '消费电子', '创新药', '光伏', '低空经济', '白酒', '证券', '银行'];
        for (const topic of TOPIC_KEYS) {
          if (stockName.includes(topic) || concepts.some((c) => c.includes(topic))) {
            matchedTopic = topic;
            break;
          }
        }
        if (matchedTopic && !concepts.includes(matchedTopic)) {
          concepts.unshift(matchedTopic);
        }

        let chainNodes = getChain(concepts);
        if (chainNodes.length === 0 && concepts.length > 0) {
          const res = await getChainAsync(concepts);
          chainNodes = res.chain;
        }

        if (chainNodes && chainNodes.length > 0) {
          const nodes: ChainNode[] = [];
          for (const cn of chainNodes) {
            const tier: 'upstream' | 'midstream' | 'downstream' = cn.stage.includes('上')
              ? 'upstream'
              : cn.stage.includes('中')
                ? 'midstream'
                : 'downstream';
            for (const item of cn.items) {
              nodes.push({
                nodeId: `n_${tier}_${item}`,
                nodeName: item,
                tier,
                // 拓扑节点为环节分类，客观呈现为产业链节点，不虚构为企业核心供应商
                roleLevel: undefined,
                stockCodes: [],
              });
            }
          }
          const chainTitle = matchedTopic || concepts[0] || '核心赛道';
          if (alive) {
            setInfo({
              status: 'available',
              chainId: `chain_${code}`,
              chainName: `${chainTitle} 产业链`,
              nodeName: stockName,
              peerStockCodes: concepts.slice(0, 4),
            });
            setDetails({
              status: 'available',
              chainName: `${chainTitle} 产业链`,
              nodes,
            });
            setState('ok');
          }
          return;
        }
        if (sectorFetchFailed && concepts.length === 0) {
          if (alive) setState('fail');
          return;
        }
      } catch {
        if (alive) setState('fail');
        return;
      }

      if (alive) {
        setInfo(chain);
        setDetails(null);
        setState('ok');
      }
    })().catch(() => { if (alive) setState('fail'); });
    return () => { alive = false; };
  }, [snapshot.stockCode, propStockName, industryName, retry, isLegacy]);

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
      {parentName && <span className="tag tag-sm tag-accent">母赛道：{parentName}</span>}
    </div>
    {details.subChains && details.subChains.length > 0 && (
      <div style={{ fontSize: 12, color: '#9aa5b8', marginBottom: 8 }}>
        关联细分专题赛道：{details.subChains.map((s) => s.chainName).join('、')}
      </div>
    )}
    <div style={{ fontSize: 12, color: '#8b93a7', marginBottom: 8 }}>
      注：点击环节可查看对应实时板块行情，当前实时行情不写入或修改历史快照。
    </div>
    <Space align="start" wrap style={{ width: '100%' }}>
      {(['upstream', 'midstream', 'downstream'] as const).map((tier) => <Card key={tier} title={labels[tier]} size="small" style={{ minWidth: 190, background: '#1a1f2c' }}>
        {details.nodes!.filter((n) => n.tier === tier).map((node) => <div key={node.nodeId} style={{ marginBottom: 9, padding: 7, border: node.nodeId === info.nodeId ? '1px solid #9f7aea' : '1px solid #2d3748', borderRadius: 5 }}>
          <b><SectorLink name={node.nodeName} /></b> {node.nodeId === info.nodeId && <span className="tag tag-sm tag-warn">当前股票</span>}
          <div style={{ fontSize: 12, color: '#9aa5b8' }}>{node.roleLevel ? ({ leader: '链主龙头', core_supplier: '核心供应商', supporting: '普通配套', unknown: '产业链节点' }[node.roleLevel] ?? '产业链节点') : '产业链节点'}</div>
          {node.nodeId === info.nodeId && <div style={{ fontSize: 12 }}>同节点可比：{info.peerStockCodes?.join('、') || '暂无'}</div>}
        </div>)}
      </Card>)}
    </Space>
  </div>;
}
