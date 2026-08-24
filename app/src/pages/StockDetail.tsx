import { useParams } from 'react-router-dom';
import KLineChart from '../components/KLineChart';
import { genKLine, genSignals } from '../mock/data';

/** 个股详情 · 全景视图（P0-3 完整实现；当前先验证 G2 蜡烛图 + B/S 信号渲染） */
export default function StockDetail() {
  const { code = '600519' } = useParams();
  const k = genKLine(code, 120, 50);
  const signals = genSignals(k);

  return (
    <div className="page-wrap">
      <div className="page-title">
        {code} · 个股详情
        <span className="tag tag-accent" style={{ marginLeft: 8 }}>G2 蜡烛图验证</span>
      </div>
      <div className="page-sub">日/周/月/年周期切换、指标解读、板块归属、消息面等待 P0-3 实现</div>
      <div className="panel" style={{ marginTop: 16, padding: 12 }}>
        <KLineChart data={k} signals={signals} height={460} />
      </div>
    </div>
  );
}
