import { Select, Tooltip } from 'antd';
import { fundOptions, quoteOptions } from '../../api/dataSources';
import { useSourceStatus } from '../../hooks/useSourceStatus';
import type { useDetailSources } from '../../hooks/useDetailSources';

export default function DataSourceSelector({ selection, canUseSina, supportsFunds, actualQuote, actualFund }: { selection: ReturnType<typeof useDetailSources>; canUseSina: boolean; supportsFunds: boolean; actualQuote?: string; actualFund?: string }) {
  const status = useSourceStatus(actualQuote, actualFund);
  const isolated = status.data ? Object.entries(status.data.channels).flatMap(([key, channel]) => channel.providers.filter(p => p.isolated).map(p => `${key === 'quotes' ? '报价' : '资金'}：${p.label}`)) : [];
  const active = (key: 'quotes' | 'funds') => {
    if (key === 'funds' && !supportsFunds) return '此品种不支持';
    const provider = status.data?.channels[key].providers.find(p => p.id === status.data?.channels[key].active);
    return provider?.isolated ? '暂无可用来源' : key === 'funds' && provider?.id === 'sina' && !canUseSina ? '按此品种可用来源选择' : provider?.label;
  };
  return <div className="detail-source-selector" aria-label="数据源选择">
    <div className="detail-source-controls">
      <label>报价来源 <Select aria-label="报价来源" value={selection.quoteSource} options={quoteOptions} onChange={selection.setQuoteSource} size="small" /></label>
      <label>资金来源 <Select aria-label="资金来源" disabled={!supportsFunds} value={selection.fundSource} options={fundOptions.map(p => ({ ...p, disabled: p.value === 'sina' && !canUseSina }))} onChange={selection.setFundSource} size="small" /></label>
      <Tooltip title="连续第3次失败后，本次服务自动跳过故障接口；手动指定来源失败时可切回自动。"><span className="detail-meta">连续失败 3 次自动切换</span></Tooltip>
    </div>
    <div className="detail-meta" role="status">{status.state === 'loading' ? '来源状态加载中…' : status.state === 'fail' ? <><span>来源状态获取失败</span> <button className="ghost-btn" onClick={status.retry}>重试状态</button></> : <>本次服务自动优先：报价 {active('quotes')} · 资金 {active('funds')}{isolated.length > 0 && <span className="detail-source-isolated"> · 已隔离 {isolated.join('、')}</span>}</>}</div>
  </div>;
}
