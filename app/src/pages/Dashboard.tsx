import { useNavigate } from 'react-router-dom';
import {
  OVERSEAS, FX_COMMODITY, A_SHARE_STATS, OVERNIGHT_NEWS, CALENDAR, LIMIT_TIERS,
  type OverseasItem, type NewsItem,
} from '../mock/dashboard';

/** 涨跌幅着色：红涨绿跌 */
function pctClass(v: number) { return v >= 0 ? 'up' : 'down'; }
function pctText(v: number) { return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`; }

/** 行情小卡片（外盘/汇率商品通用） */
function QuoteCard({ item }: { item: OverseasItem }) {
  return (
    <div className="q-card">
      <div className="q-name">{item.name}</div>
      <div className={`num q-value ${pctClass(item.changePct)}`}>{item.value}</div>
      <div className={`num q-pct ${pctClass(item.changePct)}`}>{pctText(item.changePct)}</div>
    </div>
  );
}

/** 要闻情感标签 */
function SentimentTag({ s }: { s: NewsItem['sentiment'] }) {
  if (s === 'bull') return <span className="tag tag-up">利多</span>;
  if (s === 'bear') return <span className="tag tag-down">利空</span>;
  return <span className="tag tag-accent">中性</span>;
}

/** 今日看板 · 隔夜数据汇总 */
export default function Dashboard() {
  const navigate = useNavigate();

  return (
    <div className="page-wrap">
      <div className="dash-head">
        <div>
          <div className="page-title">今日看板 · 隔夜数据汇总</div>
          <div className="page-sub">2026-08-24 周一 · 盘前必读（模拟数据）</div>
        </div>
        <button className="ghost-btn" onClick={() => navigate('/alerts')}>查看今日预警 →</button>
      </div>

      {/* 昨日 A 股回顾：六格指标 */}
      <div className="stat-grid">
        {A_SHARE_STATS.map((s) => (
          <div className="panel stat-card" key={s.label}>
            <div className="stat-label">{s.label}</div>
            <div className={`num stat-value ${s.trend}`}>{s.value}</div>
          </div>
        ))}
      </div>

      {/* 外盘 + 汇率商品 两栏 */}
      <div className="dash-grid-2">
        <section className="panel sec">
          <div className="sec-title">隔夜外盘行情</div>
          <div className="q-grid">
            {OVERSEAS.map((i) => <QuoteCard key={i.name} item={i} />)}
          </div>
        </section>
        <section className="panel sec">
          <div className="sec-title">汇率与大宗商品</div>
          <div className="q-grid">
            {FX_COMMODITY.map((i) => <QuoteCard key={i.name} item={i} />)}
          </div>
        </section>
      </div>

      {/* 要闻 + 日历 两栏 */}
      <div className="dash-grid-2">
        <section className="panel sec">
          <div className="sec-title">隔夜要闻速览</div>
          <ul className="news-list">
            {OVERNIGHT_NEWS.map((n) => (
              <li key={n.time} className="news-item" style={{ alignItems: 'flex-start' }}>
                <span className="num news-time">{n.time}</span>
                <SentimentTag s={n.sentiment} />
                <span className="news-body">
                  {n.link ? (
                    <a className="news-title news-link" href={n.link} target="_blank" rel="noreferrer">{n.title}</a>
                  ) : (
                    <span className="news-title">{n.title}</span>
                  )}
                  <span className="tag tag-sector">{n.sector}</span>
                </span>
              </li>
            ))}
          </ul>
        </section>
        <section className="panel sec">
          <div className="sec-title">今日财经日历</div>
          <table className="mini-table">
            <thead>
              <tr><th>时间</th><th>事件</th><th>前值</th><th>预期</th></tr>
            </thead>
            <tbody>
              {CALENDAR.map((c) => (
                <tr key={c.time + c.event}>
                  <td className="num">{c.time}</td>
                  <td>{c.event}</td>
                  <td className="num">{c.prev}</td>
                  {/* 预期列按利好红/利空绿着色 */}
                  <td className={`num ${c.impact === 'bull' ? 'up' : c.impact === 'bear' ? 'down' : ''}`}>
                    {c.forecast}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="tier-row">
            {LIMIT_TIERS.map((t) => (
              <div className="tier-chip" key={t.tier}>
                <span className="tier-name">{t.tier}</span>
                <span className="num tier-count">{t.count} 家</span>
                <span className="tier-top">{t.top}</span>
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* 金十数据汇总占位（P1 接入真实爬取） */}
      <section className="panel sec jin10">
        <div className="sec-title">金十数据汇总 · 7×24 快讯流</div>
        <div className="placeholder-box">
          <span className="ph-icon">📡</span>
          <p>P1 阶段接入：Python 爬取金十快讯 + 财经日历聚合</p>
          <p className="ph-sub">当前展示上方汇总区，真实数据源开发中</p>
        </div>
      </section>
    </div>
  );
}
