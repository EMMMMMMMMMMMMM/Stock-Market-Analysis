import { Fragment, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Segmented } from 'antd';
import { PlusOutlined, SyncOutlined } from '@ant-design/icons';
import {
  fetchSectorRadarList,
  fetchSectorStocksWithRoles,
  type SectorRadarCardData,
  type SectorMemberWithRole,
} from '../api/marketPanels';
import { MAINLINE_DESC } from '../core/sectorRadar';
import { LIFECYCLE_META } from '../core/lifecycle';
import { computeThemeOverlap } from '../core/themeRadar';
import { useWatchlist } from '../stores/watchlist';
import { antd } from '../antd-static';
import type { SectorBoardQuoteResult } from '../api/sectorBoardQuotes';

/** 涨跌幅着色 */
function pctClass(v: number) { return v >= 0 ? 'up' : 'down'; }
function pctText(v: number) { return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`; }

const TABS = [
  { label: '综合强度TOP', value: 'all' },
  { label: '主线候选', value: 'mainline' },
  { label: '持续增强', value: 'persistent' },
  { label: '新启动', value: 'new_starter' },
  { label: '资金活跃', value: 'active' },
  { label: '分化/退潮', value: 'divergent' },
];

/**
 * 强势板块多维雷达面板（设计方案 v1.1 第五节、第十五节）
 * 升级原单维涨幅榜，提供综合强度、主线识别、生命周期、身位展开
 */
export default function SectorRadarPanel() {
  const navigate = useNavigate();
  const addStock = useWatchlist((s) => s.addStock);
  const [kind, setKind] = useState<'industry' | 'concept'>('industry');
  const [tab, setTab] = useState('all');
  const [boards, setBoards] = useState<SectorRadarCardData[]>([]);
  const [status, setStatus] = useState<'loading' | 'ok' | 'fail'>('loading');
  const [open, setOpen] = useState<string | null>(null);
  const [membersMap, setMembersMap] = useState<Record<string, SectorMemberWithRole[] | 'loading' | 'fail'>>({});
  const [source, setSource] = useState<Pick<SectorBoardQuoteResult, 'updatedAt' | 'stale'> | null>(null);
  const requestSeq = useRef(0);

  const openRef = useRef<string | null>(null);
  openRef.current = open;

  const load = () => {
    const seq = ++requestSeq.current;
    setStatus('loading');
    fetchSectorRadarList(kind, tab, (nextSource) => {
      if (seq === requestSeq.current) setSource(nextSource);
    })
      .then((res) => {
        if (seq !== requestSeq.current) return;
        setBoards(res);
        setStatus('ok');
        // 轮询时同步刷新已展开板块的成分股数据（解决闭包陈旧问题）
        const currentOpen = openRef.current;
        if (currentOpen) {
          fetchSectorStocksWithRoles(currentOpen, 12)
            .then((stocks) => setMembersMap((m) => ({ ...m, [currentOpen]: stocks })))
            .catch(() => setMembersMap((m) => ({ ...m, [currentOpen]: Array.isArray(m[currentOpen]) ? m[currentOpen] : 'fail' })));
        }
      })
      .catch(() => {
        if (seq !== requestSeq.current) return;
        setStatus('fail');
      });
  };

  useEffect(() => {
    load();
    const timer = setInterval(load, 60_000);
    return () => { clearInterval(timer); requestSeq.current++; };
  }, [kind, tab]);

  const loadMembers = (code: string) => {
    setMembersMap((m) => ({ ...m, [code]: 'loading' }));
    fetchSectorStocksWithRoles(code, 12)
      .then((stocks) => setMembersMap((m) => ({ ...m, [code]: stocks })))
      .catch(() => setMembersMap((m) => ({ ...m, [code]: 'fail' })));
  };

  const toggleBoard = (b: SectorRadarCardData) => {
    if (open === b.boardCode) {
      setOpen(null);
      return;
    }
    setOpen(b.boardCode);
    if (!membersMap[b.boardCode] || membersMap[b.boardCode] === 'fail') loadMembers(b.boardCode);
    // 预热拉取前排板块成员供题材重叠度分析（P2-11）
    const candidateBoards = boards
      .slice(0, 5)
      .filter((other) => other.boardCode !== b.boardCode && !membersMap[other.boardCode]);
    for (const c of candidateBoards) {
      fetchSectorStocksWithRoles(c.boardCode, 12)
        .then((stocks) => setMembersMap((m) => ({ ...m, [c.boardCode]: stocks })))
        .catch(() => setMembersMap((m) => ({ ...m, [c.boardCode]: 'fail' })));
    }
  };

  const goStock = (e: React.MouseEvent, code: string) => {
    e.stopPropagation();
    if (code) navigate(`/stock/${code}`);
  };

  const handleAddWatch = (e: React.MouseEvent, code: string, name: string) => {
    e.stopPropagation();
    addStock({ code, name, group: '默认', signal: null });
    antd.message.success(`已将 ${name}(${code}) 加入自选`);
  };

  return (
    <section className="panel sec">
      <div className="sec-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span>强势板块多维雷达</span>
          <Segmented
            size="small"
            options={[{ label: '行业', value: 'industry' }, { label: '概念', value: 'concept' }]}
            value={kind}
            onChange={(v) => { setKind(v as 'industry' | 'concept'); setBoards([]); setSource(null); setOpen(null); }}
          />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Segmented
            size="small"
            options={TABS}
            value={tab}
            onChange={(v) => { setTab(v as string); setBoards([]); setOpen(null); }}
          />
          <button className="ghost-btn" style={{ padding: '2px 8px', fontSize: 12 }} onClick={load}>
            <SyncOutlined />
          </button>
        </div>
      </div>

      {source?.stale && status !== 'fail' && boards.length > 0 && (
        <div className="sr-tip" style={{ marginBottom: 8 }}>
          东财板块接口暂不可用，显示上次成功数据（{new Date(source.updatedAt).toLocaleString('zh-CN', { hour12: false })}），正按 60 秒间隔重试。
        </div>
      )}
      {status === 'fail' && boards.length > 0 && (
        <div className="sr-tip" style={{ marginBottom: 8 }}>
          本次更新失败，保留上次成功数据{source ? `（${new Date(source.updatedAt).toLocaleString('zh-CN', { hour12: false })}）` : ''}。
        </div>
      )}

      {status === 'loading' && boards.length === 0 ? (
        <div style={{ padding: '30px 0', textAlign: 'center', color: 'var(--text-faint)', fontSize: 13 }}>
          <SyncOutlined spin style={{ marginRight: 8 }} />
          <span>板块雷达多维强度测算中…</span>
        </div>
      ) : status === 'fail' && boards.length === 0 ? (
        <div style={{ padding: '24px 0', textAlign: 'center', color: 'var(--text-faint)' }}>
          <span>东财板块接口暂不可用，且没有 24 小时内的真实缓存</span>
          <button className="ghost-btn" style={{ marginLeft: 12 }} onClick={load}>重新拉取</button>
        </div>
      ) : boards.length === 0 ? (
        <div className="sr-tip" style={{ padding: '24px 0', textAlign: 'center' }}>当前维度暂无符合条件的板块</div>
      ) : (
        <div className="sr-scroll" style={{ marginTop: 8 }}>
          <table className="sr-table">
            <thead>
              <tr>
                <th className="num">#</th>
                <th>板块名称</th>
                <th className="num">综合评分</th>
                <th>主线识别</th>
                <th className="num">今日涨跌</th>
                <th className="num">成交额</th>
                <th className="num">上涨家数</th>
                <th>生命周期</th>
                <th>领涨龙头</th>
                <th className="num">操作</th>
              </tr>
            </thead>
            <tbody>
              {boards.slice(0, 25).map((b, i) => {
                const mainlineMeta = MAINLINE_DESC[b.mainlineType];
                const lifecycleMeta = LIFECYCLE_META[b.lifecycle.currentStage];
                const isOpen = open === b.boardCode;
                const members = membersMap[b.boardCode];

                return (
                  <Fragment key={b.boardCode}>
                    <tr
                      className={isOpen ? 'sr-open' : ''}
                      onClick={() => toggleBoard(b)}
                      style={{ cursor: 'pointer' }}
                    >
                      <td className="num">{i + 1}</td>
                      <td style={{ fontWeight: 600 }}>{b.boardName}</td>
                      <td className="num">
                        <span style={{ fontWeight: 'bold', color: b.totalScore >= 75 ? 'var(--up-color)' : 'var(--text)' }}>
                          {b.totalScore}分
                        </span>
                      </td>
                      <td>
                        <span className={`tag ${mainlineMeta.tagCls}`} title={b.reasons.join('；')}>
                          {mainlineMeta.label}
                        </span>
                      </td>
                      <td className={`num ${pctClass(b.changePct)}`}>{pctText(b.changePct)}</td>
                      <td className="num">{b.amount}亿</td>
                      <td className="num">
                        <span className="up">{b.upCount}</span> / <span className="down">{b.downCount}</span>
                      </td>
                      <td>
                        <span className={`tag ${lifecycleMeta.tagCls}`}>
                          {b.lifecycle.transitionText || lifecycleMeta.label}
                        </span>
                      </td>
                      <td>
                        {b.leaderCode ? (
                          <span className="num sr-leader" onClick={(e) => goStock(e, b.leaderCode)}>
                            {b.leader} <span className={pctClass(b.leaderPct)}>{pctText(b.leaderPct)}</span>
                          </span>
                        ) : '—'}
                      </td>
                      <td className="num">
                        {b.leaderCode && (
                          <button
                            className="ghost-btn"
                            style={{ padding: '1px 6px', fontSize: 11 }}
                            onClick={(e) => handleAddWatch(e, b.leaderCode, b.leader)}
                            title="加自选"
                          >
                            <PlusOutlined /> 自选
                          </button>
                        )}
                      </td>
                    </tr>

                    {/* 展开查看板块内部身位成员 */}
                    {isOpen && (
                      <tr className="sr-stocks-row">
                        <td colSpan={10} style={{ padding: '10px 14px', background: 'rgba(255, 255, 255, 0.015)' }}>
                          <div style={{ marginBottom: 6, fontSize: 12, color: 'var(--text-faint)' }}>
                            <span>💡 事实证据: {b.reasons.join('；')}。</span>
                          </div>
                          {!members || members === 'loading' ? (
                            <div style={{ fontSize: 12, color: 'var(--text-faint)' }}>成分股加载中…</div>
                          ) : members === 'fail' ? (
                            <div className="sr-tip">成分股拉取失败 <button className="ghost-btn" onClick={(e) => { e.stopPropagation(); loadMembers(b.boardCode); }}>重新拉取</button></div>
                          ) : (
                            <>
                              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                                {members.map((s) => (
                                  <button
                                    key={s.code}
                                    className="sr-stock"
                                    onClick={(e) => goStock(e, s.code)}
                                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 8px' }}
                                  >
                                    <span className={`tag ${s.role.role === 'emotion_core' || s.role.role === 'limit_core' ? 'tag-up' : s.role.role === 'capacity_core' ? 'tag-accent' : 'tag'}`} style={{ fontSize: 10, padding: '0 4px' }}>
                                      {s.role.label}
                                    </span>
                                    <span style={{ fontWeight: 500 }}>{s.name}</span>
                                    <span className={`num ${pctClass(s.changePct)}`}>{pctText(s.changePct)}</span>
                                  </button>
                                ))}
                              </div>

                              {/* 轻量按需呈现关联重叠题材（§7.4） */}
                              {(() => {
                                const currentCodes = members.map((m) => m.code);
                                const candidateList = Object.entries(membersMap)
                                  .filter(([code]) => code !== b.boardCode)
                                  .filter(([, list]) => Array.isArray(list))
                                  .map(([code, list]) => ({
                                    themeCode: code,
                                    themeName: boards.find((x) => x.boardCode === code)?.boardName || code,
                                    codes: (list as SectorMemberWithRole[]).map((x) => x.code),
                                  }));
                                const overlaps = computeThemeOverlap(currentCodes, candidateList, 3);
                                if (overlaps.length === 0) return null;
                                return (
                                  <div style={{ marginTop: 8, paddingTop: 6, borderTop: '1px dashed var(--border)', fontSize: 11, color: 'var(--text-faint)', display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                    <span>🔗 关联重叠方向:</span>
                                    {overlaps.map((o) => (
                                      <span key={o.targetThemeCode} className="tag tag-accent" style={{ fontSize: 11 }} title={o.relationDesc}>
                                        {o.targetThemeName} (重叠 {(o.overlapRatio * 100).toFixed(0)}%)
                                      </span>
                                    ))}
                                  </div>
                                );
                              })()}
                            </>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="sr-foot num" style={{ marginTop: 8 }}>
        6 观察维度切换 · 点击板块展开内部身位成员 · 点击成分股直达详情 · 60s 轮询
      </p>
    </section>
  );
}
