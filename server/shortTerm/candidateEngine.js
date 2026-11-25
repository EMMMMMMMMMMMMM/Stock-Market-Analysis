/**
 * 短线多策略候选快照与全集评分引擎（CommonJS · Neon PostgreSQL 云端直连版）
 * 职责：
 * 1. 从 Neon 主库加载截至指定交易日的日线、板块归属与公告事件；
 * 2. 计算 MA5、MA20、3 日涨跌幅、量比、日内振幅承接位置等短线特征；
 * 3. 支持 STRAT_C_REBOUND、H1_MOMENTUM、B1_SECTOR、B0_LIQUIDITY 四组变体评分与 MA20 大势过滤；
 * 4. 可选支持同板块最多入选 1 只集中度约束 (maxPerSector)；
 * 5. 将不可变候选全集与输入哈希原子写入 Neon st_snapshots / st_candidates。
 */

const crypto = require('crypto');
const { sqlVal, pgQuery, pgExec, isNeonAvailable, runShortTermMigrations } = require('./migrations');

const UNIT = 10000;

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

/** 从 Neon 主库加载指定交易日范围的日线、板块与公告摘要，生成候选快照与全集评分 */
async function buildAndCommitSnapshot(_stDbPath, _marketDbPath, tradeDate, variantId = 'STRAT_C_REBOUND', options = {}) {
  if (!isNeonAvailable()) throw new Error('Neon 主库未配置 (DATABASE_URL)');
  const enableMa20Filter = Boolean(options.enableMa20Filter);
  const maxPerSector = Number(options.maxPerSector) || 0;
  await runShortTermMigrations();

  const [boardRows, eventRows, allBars] = await Promise.all([
    pgQuery(`SELECT m.instrument_id, b.board_name FROM md_membership m JOIN md_board b ON b.board_id = m.board_id;`),
    pgQuery(`SELECT instrument_id, COUNT(*)::int AS cnt, MAX(title) AS latest_title FROM md_event WHERE notice_date <= $1 GROUP BY instrument_id;`, [tradeDate]),
    pgQuery(
      `WITH preferred_adjust AS (
         SELECT instrument_id, adjust_flag,
                ROW_NUMBER() OVER (
                  PARTITION BY instrument_id
                  ORDER BY
                    CASE WHEN COUNT(DISTINCT trade_date) >= 21 THEN 0 ELSE 1 END ASC,
                    CASE adjust_flag WHEN 'hfq' THEN 1 WHEN 'raw' THEN 2 ELSE 9 END ASC,
                    COUNT(DISTINCT trade_date) DESC
                ) AS pref_rn
         FROM md_daily_bar
         WHERE trade_date >= '2026-01-05'::date AND trade_date <= $1::date
           AND adjust_flag IN ('hfq', 'raw')
           AND source_id IN ('local_data15_pool', 'local_data15_daily_pilot', 'eastmoney_daily_incremental', 'baostock_daily_pilot')
         GROUP BY instrument_id, adjust_flag
       ),
       ranked AS (
         SELECT d.instrument_id, COALESCE(i.name, d.instrument_id) AS name, d.trade_date::text AS trade_date,
                d.open_u, d.high_u, d.low_u, d.close_u,
                CASE WHEN d.volume_unit = 'lot_100shares' THEN d.volume_raw * 100 ELSE d.volume_raw END AS volume_shares,
                d.is_st, d.trade_status,
                ROW_NUMBER() OVER (
                  PARTITION BY d.instrument_id, d.trade_date
                  ORDER BY
                    CASE d.source_id
                      WHEN 'local_data15_pool' THEN 1
                      WHEN 'local_data15_daily_pilot' THEN 2
                      WHEN 'eastmoney_daily_incremental' THEN 3
                      WHEN 'baostock_daily_pilot' THEN 4
                      ELSE 9
                    END ASC,
                    d.revision DESC
                ) AS day_rn
         FROM md_daily_bar d
         JOIN md_instrument i ON i.instrument_id = d.instrument_id
         JOIN preferred_adjust pa ON pa.instrument_id = d.instrument_id
                                 AND pa.adjust_flag = d.adjust_flag
                                 AND pa.pref_rn = 1
         WHERE d.trade_date >= '2026-01-05'::date AND d.trade_date <= $1::date
           AND d.adjust_flag IN ('hfq', 'raw')
           AND d.source_id IN ('local_data15_pool', 'local_data15_daily_pilot', 'eastmoney_daily_incremental', 'baostock_daily_pilot')
       )
       SELECT instrument_id, name, trade_date, open_u, high_u, low_u, close_u, volume_shares, is_st, trade_status
       FROM ranked
       WHERE day_rn = 1
       ORDER BY instrument_id, trade_date ASC;`,
      [tradeDate]
    ),
  ]);

  const boardMap = new Map(boardRows.map((b) => [b.instrument_id, b.board_name]));
  const eventMap = new Map(eventRows.map((e) => [e.instrument_id, { cnt: Number(e.cnt || 0), title: e.latest_title || null }]));

  const stockBarsMap = new Map();
  const stockInfoMap = new Map();
  for (const r of allBars) {
    const openU = Math.round(Number(r.open_u));
    const highU = Math.round(Number(r.high_u));
    const lowU = Math.round(Number(r.low_u));
    const closeU = Math.round(Number(r.close_u));
    const volShares = Number(r.volume_shares || 0);
    if (!(openU > 0 && closeU > 0 && highU >= lowU && highU >= Math.max(openU, closeU) && lowU <= Math.min(openU, closeU))) continue;
    if (Math.abs(closeU - openU) / openU > 0.22) continue;

    if (!stockBarsMap.has(r.instrument_id)) {
      stockBarsMap.set(r.instrument_id, []);
      stockInfoMap.set(r.instrument_id, { name: r.name, isSt: Number(r.is_st) === 1 });
    }
    stockBarsMap.get(r.instrument_id).push({
      trade_date: r.trade_date, open_u: openU, high_u: highU, low_u: lowU, close_u: closeU,
      volume_shares: volShares, trade_status: r.trade_status,
    });
  }

  const candidates = [];
  for (const [secId, rawBars] of stockBarsMap.entries()) {
    const bars = rawBars.slice(-22);
    if (bars.length < 21) continue;
    const cur = bars[bars.length - 1];
    if (cur.trade_date !== tradeDate || (String(cur.trade_status) !== '1' && String(cur.trade_status) !== 'normal')) continue;

    const sInfo = stockInfoMap.get(secId) || { name: secId, isSt: false };
    const prev5 = bars.slice(bars.length - 6, bars.length - 1);
    const avgVol5 = prev5.reduce((a, b) => a + Number(b.volume_shares || 0), 0) / 5;
    const ma5U = prev5.reduce((a, b) => a + Number(b.close_u || 0), 0) / 5;
    const ma20U = bars.slice(bars.length - 20).reduce((a, b) => a + Number(b.close_u || 0), 0) / 20;
    const prevMa20U = bars.slice(bars.length - 21, bars.length - 1).reduce((a, b) => a + Number(b.close_u || 0), 0) / 20;
    const ma20Pass = Number(cur.close_u) >= ma20U * 0.98 && ma20U >= prevMa20U * 0.996;
    const ma20Yuan = Number((ma20U / UNIT).toFixed(2));
    const volRatio = avgVol5 > 0 ? Number((Number(cur.volume_shares || 0) / avgVol5).toFixed(2)) : 0;
    const c3 = Number(bars[bars.length - 4].close_u || 0);
    const ret3dPct = c3 > 0 ? Number((((Number(cur.close_u) - c3) / c3) * 100).toFixed(2)) : 0;
    const rangeU = Number(cur.high_u) - Number(cur.low_u);
    const closeInRangePos = rangeU > 0 ? Number(((Number(cur.close_u) - Number(cur.low_u)) / rangeU).toFixed(2)) : 0.5;
    const isSt = String(sInfo.name || '').toUpperCase().includes('ST') || sInfo.isSt;
    const ev = eventMap.get(secId) || { cnt: 0, title: null };
    const boardName = boardMap.get(secId) || null;

    let eligible = false;
    const reasons = [];
    if (isSt) {
      reasons.push('剔除ST风险警示标的');
    } else if (variantId === 'STRAT_C_REBOUND') {
      if (ret3dPct <= -4.2 && closeInRangePos >= 0.6 && volRatio >= 0.75 && volRatio <= 1.85) {
        eligible = true;
        reasons.push(`3日回调${ret3dPct}%后日内振幅前${Math.round((1 - closeInRangePos) * 100)}%承接企稳`);
      } else {
        reasons.push(`未达急跌承接门槛(3日涨跌${ret3dPct}%, 尾盘位置${closeInRangePos}, 量比${volRatio})`);
      }
    } else if (variantId === 'H1_MOMENTUM') {
      if (Number(cur.close_u) > ma5U && volRatio >= 1.2 && volRatio <= 2.8) {
        eligible = true;
        reasons.push(`站上MA5且温和放量(量比${volRatio})`);
      } else {
        reasons.push(`未达动量突破条件(量比${volRatio})`);
      }
    } else if (variantId === 'B1_SECTOR') {
      if (boardName && Number(cur.close_u) > ma5U) {
        eligible = true;
        reasons.push(`板块对照(${boardName})站上MA5`);
      } else {
        reasons.push('无归属板块或未站上MA5');
      }
    } else {
      eligible = true;
      reasons.push('B0流动性对照全池候选');
    }
    if (enableMa20Filter && eligible && !ma20Pass) {
      eligible = false;
      reasons.push('未通过MA20大势过滤(收盘或均线斜率走弱)');
    }

    candidates.push({
      securityId: secId, name: sInfo.name, eligible, ma20Pass, ma20Yuan,
      closeU: Math.round(Number(cur.close_u)), ret3dPct, volRatio, closeInRangePos,
      boardName, eventCount: ev.cnt, latestNoticeTitle: ev.title, reasons,
      score: variantId === 'STRAT_C_REBOUND' ? -ret3dPct + closeInRangePos * 5 : volRatio,
    });
  }

  let eligibleList = candidates.filter((c) => c.eligible).sort((a, b) => b.score - a.score || a.securityId.localeCompare(b.securityId));
  if (maxPerSector > 0) {
    const seenSectors = new Map();
    for (const c of eligibleList) {
      const bKey = c.boardName || '未归类板块';
      const curCount = seenSectors.get(bKey) || 0;
      if (curCount >= maxPerSector) {
        c.eligible = false;
        c.reasons.push(`触发同板块单日最多买入${maxPerSector}只集中度约束(同板块已有更高评分标的)`);
      } else {
        seenSectors.set(bKey, curCount + 1);
      }
    }
    eligibleList = candidates.filter((c) => c.eligible).sort((a, b) => b.score - a.score || a.securityId.localeCompare(b.securityId));
  }

  eligibleList.forEach((c, i) => { c.rank = i + 1; });
  for (const c of candidates) { if (!c.eligible) c.rank = null; }

  const inputHash = sha256(`${tradeDate}|${variantId}|ma20=${enableMa20Filter ? 1 : 0}|secLimit=${maxPerSector}|${candidates.map((c) => `${c.securityId}:${c.closeU}`).join(',')}`);
  const snapshotId = `snap_${tradeDate.replace(/-/g, '')}_${variantId.toLowerCase()}_${inputHash.slice(0, 8)}`;
  const decisionAt = `${tradeDate}T20:00:00+08:00`;
  const nowIso = new Date().toISOString();

  const existing = await pgQuery('SELECT snapshot_id FROM st_snapshots WHERE snapshot_id = $1;', [snapshotId]);
  if (existing.length > 0) {
    return { snapshotId, tradeDate, variantId, enableMa20Filter, total: candidates.length, eligible: eligibleList.length, reused: true };
  }

  const stmts = ['BEGIN;'];
  stmts.push(
    `INSERT INTO st_snapshots (snapshot_id, strategy_version, trade_date, decision_at, input_hash, execution_hash, quality, manifest_json, created_at)
     VALUES (${sqlVal(snapshotId)}, 'short_term_v1', ${sqlVal(tradeDate)}, ${sqlVal(decisionAt)}, ${sqlVal(inputHash)}, 'exec_v1_pilot', ${sqlVal(candidates.length > 0 ? 'complete' : 'unavailable')}, ${sqlVal(JSON.stringify({ poolSize: candidates.length, eligibleCount: eligibleList.length, variantId, enableMa20Filter, maxPerSector }))}::jsonb, ${sqlVal(nowIso)})
     ON CONFLICT (snapshot_id) DO NOTHING;`
  );
  for (const c of candidates) {
    stmts.push(
      `INSERT INTO st_candidates (snapshot_id, variant_id, security_id, name, eligible, rank, close_u, ret_3d_pct, vol_ratio, close_in_range_pos, board_name, event_count, latest_notice_title, reason_json, features_json)
       VALUES (${sqlVal(snapshotId)}, ${sqlVal(variantId)}, ${sqlVal(c.securityId)}, ${sqlVal(c.name)}, ${c.eligible ? 1 : 0}, ${sqlVal(c.rank)}, ${sqlVal(c.closeU)}, ${sqlVal(c.ret3dPct)}, ${sqlVal(c.volRatio)}, ${sqlVal(c.closeInRangePos)}, ${sqlVal(c.boardName)}, ${sqlVal(c.eventCount)}, ${sqlVal(c.latestNoticeTitle)}, ${sqlVal(JSON.stringify(c.reasons))}::jsonb, ${sqlVal(JSON.stringify({ score: c.score, ma20Pass: c.ma20Pass, ma20Yuan: c.ma20Yuan, enableMa20Filter }))}::jsonb)
       ON CONFLICT (snapshot_id, variant_id, security_id) DO UPDATE SET
         name = EXCLUDED.name, eligible = EXCLUDED.eligible, rank = EXCLUDED.rank, close_u = EXCLUDED.close_u,
         ret_3d_pct = EXCLUDED.ret_3d_pct, vol_ratio = EXCLUDED.vol_ratio, close_in_range_pos = EXCLUDED.close_in_range_pos,
         board_name = EXCLUDED.board_name, event_count = EXCLUDED.event_count, latest_notice_title = EXCLUDED.latest_notice_title,
         reason_json = EXCLUDED.reason_json, features_json = EXCLUDED.features_json;`
    );
  }
  stmts.push('COMMIT;');
  await pgExec(stmts.join('\n'));
  return { snapshotId, tradeDate, variantId, total: candidates.length, eligible: eligibleList.length, reused: false };
}

module.exports = {
  buildAndCommitSnapshot,
};
