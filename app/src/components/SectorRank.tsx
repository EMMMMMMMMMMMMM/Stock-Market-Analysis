import { Fragment, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Segmented } from 'antd';
import { fetchSectorBoards, fetchBoardStocks, type SectorBoard, type BoardStock } from '../api/dashboard';
import type { SectorBoardQuoteResult } from '../api/sectorBoardQuotes';

/** 轮询间隔（与涨停梯队同级 300s） */
const REFRESH_MS = 300_000;

/** 涨跌幅着色：红涨绿跌 */
function pctClass(v: number) { return v >= 0 ? 'up' : 'down'; }
function pctText(v: number) { return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`; }

/**
 * 板块热度面板（今日看板）：行业/概念排行，按涨跌幅降序前 20
 * 点击板块行展开成分股联动（板块大火 → 关联个股），点击成分股/领涨股跳个股详情
 */
export default function SectorRank() {
  const navigate = useNavigate();
  const [kind, setKind] = useState<'industry' | 'concept'>('industry');
  const [boards, setBoards] = useState<SectorBoard[]>([]);
  const [status, setStatus] = useState<'loading' | 'ok' | 'fail'>('loading');
  const [source, setSource] = useState<Pick<SectorBoardQuoteResult, 'updatedAt' | 'stale'> | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [stocksMap, setStocksMap] = useState<Record<string, BoardStock[] | 'loading' | 'fail'>>({});
  const [retryToken, setRetryToken] = useState(0);

  useEffect(() => {
    let alive = true;
    const run = () => {
      setStatus('loading');
      fetchSectorBoards(kind, (nextSource) => { if (alive) setSource(nextSource); })
        .then((b) => { if (alive) { setBoards(b); setStatus('ok'); } })
        .catch(() => { if (alive) setStatus('fail'); });
    };
    run();
    const timer = setInterval(run, REFRESH_MS);
    return () => { alive = false; clearInterval(timer); };
  }, [kind, retryToken]);

  const loadStocks = (code: string) => {
    setStocksMap((m) => ({ ...m, [code]: 'loading' }));
    fetchBoardStocks(code, 8)
      .then((stocks) => setStocksMap((m) => ({ ...m, [code]: stocks })))
      .catch(() => setStocksMap((m) => ({ ...m, [code]: 'fail' })));
  };

  /** 展开板块行：拉成分股并缓存，失败后允许重试 */
  const toggleBoard = (b: SectorBoard) => {
    if (open === b.code) { setOpen(null); return; }
    setOpen(b.code);
    if (stocksMap[b.code] == null || stocksMap[b.code] === 'fail') loadStocks(b.code);
  };

  const goStock = (e: React.MouseEvent, code: string) => {
    e.stopPropagation();
    if (code) navigate(`/stock/${code}`);
  };

  return (
    <section className="panel sec">
      <div className="sec-title" style={{ display: 'flex', alignItems: 'center' }}>
        板块热度 · 今日活跃
        <Segmented
          size="small"
          options={[{ label: '行业', value: 'industry' }, { label: '概念', value: 'concept' }]}
          value={kind}
          onChange={(v) => { setKind(v as 'industry' | 'concept'); setBoards([]); setSource(null); setOpen(null); }}
          style={{ marginLeft: 12 }}
        />
        <span className={`tag ${status === 'ok' ? 'tag-accent' : status === 'loading' ? '' : 'tag-warn'}`} style={{ marginLeft: 8 }}>
          {status === 'ok' ? source?.stale ? '上次成功' : '实时' : status === 'loading' ? '加载中' : boards.length > 0 ? '更新失败' : '拉取失败'}
        </span>
      </div>
      {source?.stale && status !== 'fail' && boards.length > 0 && (
        <div className="sr-tip" style={{ marginBottom: 8 }}>东财板块接口暂不可用，显示上次成功数据（{new Date(source.updatedAt).toLocaleString('zh-CN', { hour12: false })}）。</div>
      )}
      {status === 'fail' && boards.length > 0 && (
        <div className="sr-tip" style={{ marginBottom: 8 }}>本次更新失败，保留上次成功数据{source ? `（${new Date(source.updatedAt).toLocaleString('zh-CN', { hour12: false })}）` : ''}。</div>
      )}
      {boards.length > 0 ? (
        <div className="sr-scroll">
          <table className="sr-table">
            <thead><tr><th className="num">#</th><th>板块</th><th className="num">涨跌幅</th><th className="num">涨 / 跌家数</th><th>领涨股</th></tr></thead>
            <tbody>
              {boards.map((b, i) => (
                <Fragment key={b.code}>
                  <tr className={open === b.code ? 'sr-open' : ''} onClick={() => toggleBoard(b)}>
                    <td className="num">{i + 1}</td>
                    <td>{b.name}</td>
                    <td className={`num ${pctClass(b.changePct)}`}>{pctText(b.changePct)}</td>
                    <td className="num"><span className="up">{b.upCount}</span> / <span className="down">{b.downCount}</span></td>
                    <td>
                      <span className="num sr-leader" onClick={(e) => goStock(e, b.leaderCode)}>
                        {b.leader} <span className={pctClass(b.leaderPct)}>{pctText(b.leaderPct)}</span>
                      </span>
                    </td>
                  </tr>
                  {open === b.code && (
                    <tr className="sr-stocks-row">
                      <td colSpan={5}>
                        {stocksMap[b.code] == null || stocksMap[b.code] === 'loading' ? (
                          <span className="sr-tip">成分股加载中…</span>
                        ) : stocksMap[b.code] === 'fail' ? (
                          <span className="sr-tip">成分股拉取失败 <button className="ghost-btn" onClick={(e) => { e.stopPropagation(); loadStocks(b.code); }}>重新拉取</button></span>
                        ) : (
                          <div className="sr-stocks">
                            {(stocksMap[b.code] as BoardStock[]).map((s) => (
                              <button key={s.code} className="sr-stock" onClick={(e) => goStock(e, s.code)}>
                                <span className="num">{s.code}</span>
                                <span>{s.name}</span>
                                <span className={`num ${pctClass(s.changePct)}`}>{pctText(s.changePct)}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div style={{ padding: '22px 0', textAlign: 'center', color: 'var(--text-faint)', fontSize: 13 }}>
          {status === 'loading' ? '加载中…' : status === 'fail' ? <><span>东财板块接口暂不可用</span><button className="ghost-btn" style={{ marginLeft: 8 }} onClick={() => setRetryToken((n) => n + 1)}>重新拉取</button></> : '暂无板块数据'}
        </div>
      )}
      <p className="sr-foot num">按涨跌幅降序 · 前 20 · 点击板块行展开成分股联动 · 点击个股跳详情 · 300s 自动轮询</p>
    </section>
  );
}
