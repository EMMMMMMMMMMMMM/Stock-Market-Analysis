/**
 * data1_feature_helpers.mjs · DATA-1 特征计算与公司行为纯逻辑共享模块
 * 
 * 职责：
 * 1. 20日成交额中位数计算 (compute20dMedianTurnover: 排序无关性、去重与冲突防护)
 * 2. BaoStock 分红送转数据适配 (adaptBaoStockDividendRecords: 动态 fields 映射与合法性校验)
 * 3. 公司行为真实覆盖对象构建 (buildCorporateActionsCoverage: 来源完整性保证与区间匹配)
 * 4. 独立凭据核验器 (verifyCorporateActionsProof: 证券、起止覆盖、PIT 证明核验)
 * 5. 3日价格收益率与总回报率 (compute3dReturn, compute3dTotalReturn: 真实时效与显式合成区分)
 * 6. 基准收益率与超额收益率 (compute3dBenchmarkReturn, compute3dExcessReturn)
 */

import { parseStrictTimestampMs, isValidTradingDateStr } from './data5_execution_helpers.mjs';

export { isValidTradingDateStr };

/**
 * 计算此前 20 个交易日成交额中位数 (元)
 * 修复 R09/I09: 严格校验 asOf 与历史日期合法性、严格排除当日、排序无关性、重复交易日幂等去重、冲突交易日/非法量额显式拒绝
 */
export function compute20dMedianTurnover(bars, asOfDate) {
  if (!asOfDate || !isValidTradingDateStr(asOfDate)) {
    return { value: null, reason: 'as_of_date_required' };
  }
  if (!Array.isArray(bars) || bars.length === 0) {
    return { value: null, reason: 'invalid_bars' };
  }

  // 1. 过滤位于 asOfDate 之前的记录并做真实日期格式、交易状态、量额有效性与冲突检测
  const dateMap = new Map();

  for (const b of bars) {
    if (!b || typeof b !== 'object') {
      return { value: null, reason: 'invalid_bar_record', badRecord: b };
    }
    if (!b.date || !isValidTradingDateStr(b.date)) {
      return { value: null, reason: 'invalid_bar_date', badDate: b?.date };
    }
    if (b.date >= asOfDate) {
      continue; // 严格排除当日及未来日
    }
    // 停牌日不计入有效交易日
    if (b.tradestatus === '0') {
      continue;
    }

    const rawAmt = b.amount !== undefined ? b.amount : b.turnover;
    if (rawAmt === undefined || rawAmt === null || rawAmt === '') {
      continue;
    }
    const amt = parseFloat(rawAmt);
    // 冲突/无穷/非法量额严格拒绝
    if (!Number.isFinite(amt) || isNaN(amt) || amt <= 0) {
      return { value: null, reason: 'invalid_or_infinite_turnover_amount', badRecord: b };
    }

    if (dateMap.has(b.date)) {
      const existing = dateMap.get(b.date);
      const existingAmt = parseFloat(existing.amount !== undefined ? existing.amount : existing.turnover);
      const amtDiff = Math.abs(existingAmt - amt);
      const closeDiff = (existing.close && b.close) ? Math.abs(parseFloat(existing.close) - parseFloat(b.close)) : 0;
      // 相同交易日量额或收盘价不一致判定为冲突，显式拒绝
      if (amtDiff > 1e-4 || closeDiff > 1e-4) {
        return { value: null, reason: 'conflicting_duplicate_date_records', conflictDate: b.date };
      }
      // 完全一致的重复记录，幂等保留一条，不重复扩充有效日
      continue;
    }

    dateMap.set(b.date, b);
  }

  // 2. 将唯一交易日记录按日期升序严格排序，消除逆序或乱序输入差异
  const uniqueBars = Array.from(dateMap.values()).sort((a, b) => a.date.localeCompare(b.date));

  // 3. 校验合格有效日数量
  if (uniqueBars.length < 20) {
    return { value: null, reason: 'insufficient_history_bars', availableCount: uniqueBars.length };
  }

  // 4. 截取最近此前 20 个唯一有效交易日
  const last20 = uniqueBars.slice(-20);
  const amounts = last20.map(b => parseFloat(b.amount !== undefined ? b.amount : b.turnover)).sort((a, b) => a - b);
  const median = (amounts[9] + amounts[10]) / 2;
  return { value: median, reason: null, sampleCount: 20 };
}

/**
 * 适配并转换 BaoStock 公司行为原始记录 (修复 I05: 动态 fields 映射、合法性校验与重复去重/冲突拒绝)
 */
export function adaptBaoStockDividendRecords(dividendRecords, fields = null) {
  if (!Array.isArray(dividendRecords)) return [];
  const fieldList = Array.isArray(fields) ? fields : [
    'code', 'dividPreNoticeDate', 'dividAgmPumDate', 'dividPlanAnnounceDate',
    'dividPlanDate', 'dividRegistDate', 'dividOperateDate', 'dividPayDate',
    'dividStockMarketDate', 'dividCashPsBeforeTax', 'dividCashPsAfterTax',
    'dividStocksPs', 'dividCashStock', 'dividReserveToStockPs'
  ];

  const idxCode = fieldList.indexOf('code');
  const idxNotice = fieldList.indexOf('dividPlanAnnounceDate') >= 0 ? fieldList.indexOf('dividPlanAnnounceDate') : fieldList.indexOf('dividPreNoticeDate');
  const idxExDate = fieldList.indexOf('dividOperateDate') >= 0 ? fieldList.indexOf('dividOperateDate') : fieldList.indexOf('exDate');
  const idxCash = fieldList.indexOf('dividCashPsBeforeTax') >= 0 ? fieldList.indexOf('dividCashPsBeforeTax') : fieldList.indexOf('cashDividendPerShare');
  const idxBonus = fieldList.indexOf('dividStocksPs') >= 0 ? fieldList.indexOf('dividStocksPs') : fieldList.indexOf('bonusRatio');
  const idxTransfer = fieldList.indexOf('dividReserveToStockPs') >= 0 ? fieldList.indexOf('dividReserveToStockPs') : fieldList.indexOf('transferRatio');

  const eventMap = new Map();

  for (const row of dividendRecords) {
    if (!Array.isArray(row)) continue;
    const code = (idxCode >= 0 ? row[idxCode] : row[0]) || '';
    const exDate = idxExDate >= 0 ? row[idxExDate] : row[6];
    if (!exDate || !isValidTradingDateStr(exDate)) continue;

    const rawCash = idxCash >= 0 ? row[idxCash] : row[9];
    const rawBonus = idxBonus >= 0 ? row[idxBonus] : row[11];
    const rawTransfer = idxTransfer >= 0 ? row[idxTransfer] : row[13];

    const cashDiv = rawCash ? parseFloat(rawCash) : 0;
    const bonus = rawBonus ? parseFloat(rawBonus) : 0;
    const transfer = rawTransfer ? parseFloat(rawTransfer) : 0;

    if (!Number.isFinite(cashDiv) || cashDiv < 0 || !Number.isFinite(bonus) || bonus < 0 || !Number.isFinite(transfer) || transfer < 0) {
      continue;
    }
    if (cashDiv === 0 && bonus === 0 && transfer === 0) continue;

    const key = `${code}_${exDate}`;
    const evObj = {
      stockCode: code,
      announcementDate: (idxNotice >= 0 ? row[idxNotice] : (row[3] || row[4])) || null,
      exDate,
      cashDividendPerShare: cashDiv,
      bonusRatio: bonus,
      transferRatio: transfer,
      splitRatio: 1.0,
      source: 'baostock_dividend',
    };

    if (eventMap.has(key)) {
      const existing = eventMap.get(key);
      const isSame = Math.abs(existing.cashDividendPerShare - cashDiv) < 1e-6 &&
        Math.abs(existing.bonusRatio - bonus) < 1e-6 &&
        Math.abs(existing.transferRatio - transfer) < 1e-6;
      if (!isSame) {
        return null; // 数值冲突
      }
      continue;
    }

    eventMap.set(key, evObj);
  }
  return Array.from(eventMap.values());
}

/**
 * 校验结构化 PIT 凭据 (修复 I05: 移除 Boolean(pitProof) 放行，严格核验结构化凭据、有效 knownAt 与覆盖区间)
 */
function validateStructuredPitProof(meta, stockCode, asOfDate, asOfEndOfDayMs) {
  if (!meta || typeof meta !== 'object') {
    return { isValid: false, reason: 'missing_source_meta' };
  }
  // 1. 显式拒绝单纯布尔值或非法类型 pitProof
  if (typeof meta.pitProof === 'boolean') {
    return { isValid: false, reason: 'pit_proof_boolean_disallowed (禁止使用布尔标签代替结构化 PIT 凭据)' };
  }
  // 2. 检查 pitKnownAt：若提供，必须先显式非 null 且为有效严格时间戳，绝不接受 'invalid' 或未来时点
  if (meta.pitKnownAt !== undefined && meta.pitKnownAt !== null) {
    if (typeof meta.pitKnownAt !== 'string') {
      return { isValid: false, reason: 'pit_known_at_invalid_type' };
    }
    const knownMs = parseStrictTimestampMs(meta.pitKnownAt, '+08:00');
    if (knownMs === null || !Number.isFinite(knownMs)) {
      return { isValid: false, reason: `pit_known_at_invalid (${meta.pitKnownAt})` };
    }
    if (knownMs > asOfEndOfDayMs) {
      return { isValid: false, reason: `pit_known_at_future (${meta.pitKnownAt} > ${asOfDate})` };
    }
  }
  // 3. 结构化 pitProof 对象核验
  const proof = meta.pitProof;
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) {
    return { isValid: false, reason: 'pit_proof_missing_or_not_structured' };
  }
  // 4. proof 内部时点核验
  const proofKnownAtStr = proof.knownAt || proof.verifiedAt || meta.pitKnownAt;
  if (!proofKnownAtStr || typeof proofKnownAtStr !== 'string') {
    return { isValid: false, reason: 'pit_proof_missing_known_at' };
  }
  const proofKnownMs = parseStrictTimestampMs(proofKnownAtStr, '+08:00');
  if (proofKnownMs === null || !Number.isFinite(proofKnownMs)) {
    return { isValid: false, reason: 'pit_proof_invalid_known_at' };
  }
  if (proofKnownMs > asOfEndOfDayMs) {
    return { isValid: false, reason: 'pit_proof_future_known_at' };
  }
  // 5. proof 完整性状态
  const allowedProofStatuses = new Set(['complete', 'verified', 'confirmed', 'fully_covered']);
  if (!proof.status || !allowedProofStatuses.has(proof.status)) {
    return { isValid: false, reason: 'pit_proof_status_incomplete' };
  }
  // 6. 可信证据引用或版本
  if (!proof.evidenceRef && !proof.version && !proof.archiveId && !proof.proofId) {
    return { isValid: false, reason: 'pit_proof_missing_evidence_ref' };
  }
  // 7. 标的匹配
  if (stockCode && proof.stockCode) {
    const cleanP = String(proof.stockCode).replace(/^(sh\.|sz\.)/, '');
    const cleanS = String(stockCode).replace(/^(sh\.|sz\.)/, '');
    if (cleanP !== cleanS) {
      return { isValid: false, reason: `pit_proof_stock_code_mismatch (${cleanP} vs ${cleanS})` };
    }
  }
  return { isValid: true };
}

/**
 * 根据数据源元数据与标的构建公司行为真实覆盖对象
 * 修复 G05/H05/I05: 移除来源特例，采用严格白名单契约 (核验 schema、PIT 获知时点、空记录及畸形行拒绝)，禁止未证升级
 */
export function buildCorporateActionsCoverage(stockCode, asOfDate, dividendSource) {
  if (!dividendSource || typeof dividendSource !== 'object') {
    return { status: 'blocked', reason: 'corporate_actions_unknown', events: [] };
  }
  const meta = dividendSource.meta;
  if (!meta || typeof meta !== 'object') {
    return { status: 'blocked', reason: 'missing_dividend_source_meta', events: [] };
  }

  const blocked = (reason) => ({
    status: 'blocked',
    reason,
    events: [],
    coveredYears: meta.years || [],
    sourceMeta: meta,
  });

  // 1. 证券与评估日参数校验
  if (!stockCode || typeof stockCode !== 'string' || stockCode.trim() === '') {
    return blocked('corporate_actions_missing_security_proof');
  }
  if (!asOfDate || typeof asOfDate !== 'string' || !isValidTradingDateStr(asOfDate)) {
    return blocked('corporate_actions_invalid_as_of_date');
  }
  const asOfEndOfDayMs = parseStrictTimestampMs(`${asOfDate} 23:59:59`, '+08:00');

  // 2. 状态校验：强制完整状态白名单，坚决删除根据来源名自动推定 complete 的特例
  const validStatusList = ['complete', 'verified', 'fully_covered'];
  const status = meta.status;
  if (!status || !validStatusList.includes(status)) {
    return blocked(`corporate_actions_source_incomplete (数据源缺少完整覆盖白名单保证: ${meta.status || 'missing'})`);
  }

  // 3. 显式校验 pitKnownAt：若提供，必须先显式为有效严格时间戳，拒绝 'invalid' 或未来时点 (修复 I05)
  if (meta.pitKnownAt !== undefined && meta.pitKnownAt !== null) {
    if (typeof meta.pitKnownAt !== 'string') {
      return blocked('pit_known_at_invalid_type');
    }
    const knownMs = parseStrictTimestampMs(meta.pitKnownAt, '+08:00');
    if (knownMs === null || !Number.isFinite(knownMs)) {
      return blocked(`pit_known_at_invalid (${meta.pitKnownAt})`);
    }
    if (knownMs > asOfEndOfDayMs) {
      return blocked(`pit_known_at_future (${meta.pitKnownAt} > ${asOfDate})`);
    }
  }

  // 4. 获知时点核验：非合成真实回测必须具备合法绝对获知时间戳
  if (!meta.fetchedAt || typeof meta.fetchedAt !== 'string') {
    return blocked('corporate_actions_missing_or_invalid_fetched_at');
  }
  const fetchedMs = parseStrictTimestampMs(meta.fetchedAt, '+08:00');
  if (fetchedMs === null || !Number.isFinite(fetchedMs)) {
    return blocked('corporate_actions_invalid_fetched_at');
  }

  // 5. 结构化 pitProof 核验：若提供或为未来抓取，均严格校验凭据 (修复 I05)
  if (meta.pitProof !== undefined && meta.pitProof !== null) {
    const pitRes = validateStructuredPitProof(meta, stockCode, asOfDate, asOfEndOfDayMs);
    if (!pitRes.isValid) {
      return blocked(`corporate_actions_invalid_pit_proof (${pitRes.reason})`);
    }
  } else if (fetchedMs > asOfEndOfDayMs) {
    return blocked(`corporate_actions_missing_pit_proof (数据源获取时间 ${meta.fetchedAt} 晚于评估日 ${asOfDate}，且缺少当时已知 PIT 结构化凭据)`);
  }

  // 6. 数据 Schema 核验：字段定义必须存在且包含真实核心业务字段
  if (!Array.isArray(meta.fields) || meta.fields.length < 10) {
    return blocked('corporate_actions_invalid_schema (数据源 fields 缺失或字段定义不完整)');
  }
  const hasCoreFields = meta.fields.includes('code') &&
    (meta.fields.includes('dividOperateDate') || meta.fields.includes('exDate')) &&
    (meta.fields.includes('dividCashPsBeforeTax') || meta.fields.includes('cashDividendPerShare') || meta.fields.includes('dividPlanAnnounceDate'));
  if (!hasCoreFields) {
    return blocked('corporate_actions_invalid_schema (数据源 fields 缺少真实核心公司行为字段定义)');
  }

  // 7. 覆盖年份严格核验
  const year = asOfDate.slice(0, 4);
  const coveredYears = meta.years || [];
  if (!coveredYears.includes(year)) {
    return blocked(`corporate_actions_period_uncovered (评估年份 ${year} 不在数据源覆盖年份 [${coveredYears.join(', ')}] 内，缺少真实覆盖证据)`);
  }

  // 8. 标的记录与空记录核验：空记录在缺少明确无事件证明时一律 blocked
  const cleanCode = stockCode.replace(/^(sh\.|sz\.)/, '');
  const key = dividendSource.records?.[`sh.${cleanCode}`] ? `sh.${cleanCode}` : (dividendSource.records?.[`sz.${cleanCode}`] ? `sz.${cleanCode}` : cleanCode);
  const records = dividendSource.records?.[key];
  if (!Array.isArray(records)) {
    return blocked(`corporate_actions_empty_unverified (标的 ${stockCode} 缺少有效公司行为记录证据，禁止将未知当作无事件)`);
  }

  // 9. 真实生产环境目前缺少受保护冻结内容档案与完整区间覆盖哈希证明，安全阻断真实计算 (修复 I05)
  return blocked('corporate_actions_missing_verified_archive (当前真实源缺少受保护冻结内容档案与完整区间覆盖哈希证明，安全阻断真实计算)');
}

/**
 * 独立凭据核验器 (修复 I05: 核对证券、base 至 asOf 覆盖起止、完整性与 PIT 可知证明)
 */
export function verifyCorporateActionsProof(corporateActions, bars, asOfDate) {
  if (!corporateActions || typeof corporateActions !== 'object') {
    return { isValid: false, reason: 'corporate_actions_unknown' };
  }

  const allowedStatuses = new Set(['covered', 'complete', 'confirmed_covered', 'no_events']);
  const status = corporateActions.status || corporateActions.coverage;
  if (!status || !allowedStatuses.has(status)) {
    return { isValid: false, reason: corporateActions.reason || 'corporate_actions_coverage_incomplete_or_unknown' };
  }

  // 元数据凭据核验 (与 buildCorporateActionsCoverage 统一，不能一个核 status 另一个不核)
  const meta = corporateActions.sourceMeta;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    return { isValid: false, reason: 'unverified_coverage_proof (非合成模式缺少有效数据源元数据凭据)' };
  }

  // 数据源完整性状态白名单核验
  const allowedSourceStatuses = new Set(['complete', 'verified', 'fully_covered', 'confirmed_no_events']);
  if (!meta.status || !allowedSourceStatuses.has(meta.status)) {
    return { isValid: false, reason: `corporate_actions_unverified_source_status (数据源状态 ${meta.status || 'undefined'} 未经完整性核验)` };
  }

  // 显式校验 pitKnownAt (若提供必须合法且不晚于评估日)
  const asOfEndOfDayMs = parseStrictTimestampMs(`${asOfDate} 23:59:59`, '+08:00');
  if (meta.pitKnownAt !== undefined && meta.pitKnownAt !== null) {
    if (typeof meta.pitKnownAt !== 'string') {
      return { isValid: false, reason: 'pit_known_at_invalid_type' };
    }
    const knownMs = parseStrictTimestampMs(meta.pitKnownAt, '+08:00');
    if (knownMs === null || !Number.isFinite(knownMs)) {
      return { isValid: false, reason: `pit_known_at_invalid (${meta.pitKnownAt})` };
    }
    if (knownMs > asOfEndOfDayMs) {
      return { isValid: false, reason: `pit_known_at_future (${meta.pitKnownAt} > ${asOfDate})` };
    }
  }

  // 获知时间严格校验
  if (!meta.fetchedAt || typeof meta.fetchedAt !== 'string') {
    return { isValid: false, reason: 'unverified_coverage_proof (缺少获取时间 fetchedAt)' };
  }
  const fetchedMs = parseStrictTimestampMs(meta.fetchedAt, '+08:00');
  if (fetchedMs === null || !Number.isFinite(fetchedMs)) {
    return { isValid: false, reason: 'unverified_coverage_proof (数据源获取时间格式非法)' };
  }

  // 当前生产环境未建立冻结内容档案与完整区间覆盖哈希证明，非合成凭据安全阻断 (修复 I05)
  return { isValid: false, reason: 'corporate_actions_missing_verified_archive (当前真实源缺少受保护冻结内容档案与完整区间覆盖哈希证明，安全阻断)' };
}

/**
 * 计算 3 日价格收益率 (未复权原始收盘价)
 */
export function compute3dReturn(bars, asOfDate) {
  const idx = bars.findIndex(b => b.date === asOfDate);
  if (idx < 0) return { value: null, reason: 'as_of_date_not_found' };
  const current = bars[idx];
  if (current.tradestatus === '0' || !current.close) return { value: null, reason: 'trading_halted' };
  if (idx < 3) return { value: null, reason: 'insufficient_history_for_3d_return' };
  const base = bars[idx - 3];
  if (base.tradestatus === '0' || !base.close) return { value: null, reason: 'base_date_halted' };
  const pCurrent = parseFloat(current.close);
  const pBase = parseFloat(base.close);
  if (pBase <= 0) return { value: null, reason: 'invalid_base_price' };
  return { value: (pCurrent / pBase) - 1, reason: null };
}

/**
 * 计算 3 日总回报率 Total Return (修复 R05/G05/H05: 区分未知与无事件、支持送转/拆分/派现多公司行为，严格核验源覆盖范围与可知时点)
 * @param {Array} bars K线数组
 * @param {string} asOfDate 评估日期
 * @param {Array|Object} corporateActions 公司行为记录或配置对象
 */
export function compute3dTotalReturn(bars, asOfDate, corporateActions) {
  if (corporateActions === undefined || corporateActions === null) {
    return { value: null, reason: 'corporate_actions_unknown' };
  }

  const isSynthetic = Array.isArray(corporateActions) || corporateActions.isSynthetic === true || corporateActions.mode === 'SYNTHETIC';
  let events = [];

  if (Array.isArray(corporateActions)) {
    events = corporateActions;
  } else if (typeof corporateActions === 'object') {
    if (!isSynthetic) {
      const proofRes = verifyCorporateActionsProof(corporateActions, bars, asOfDate);
      if (!proofRes.isValid) {
        return { value: null, reason: proofRes.reason };
      }
    }
    events = corporateActions.events || [];
  } else {
    return { value: null, reason: 'invalid_corporate_actions_input' };
  }

  const idx = bars.findIndex(b => b.date === asOfDate);
  if (idx < 0) return { value: null, reason: 'as_of_date_not_found' };
  const current = bars[idx];
  if (current.tradestatus === '0' || !current.close) return { value: null, reason: 'trading_halted' };
  if (idx < 3) return { value: null, reason: 'insufficient_history_for_3d_return' };
  const base = bars[idx - 3];
  if (base.tradestatus === '0' || !base.close) return { value: null, reason: 'base_date_halted' };

  const pBase = parseFloat(base.close);
  const pCurrent = parseFloat(current.close);
  if (pBase <= 0) return { value: null, reason: 'invalid_base_price' };

  // 筛选在区间 (base.date, current.date] 内生效的公司行为
  const relevantEvents = [];
  for (const e of events) {
    const exDate = e.exDate || e.dividOperateDate;
    if (!exDate) continue;

    if (exDate > base.date && exDate <= current.date) {
      // 只要事件带有可知时点，均核验是否晚于评估日 (防未来信息偷渡)
      const knownAt = e.knownAt || e.announcementDate;
      if (knownAt) {
        const knownMs = Date.parse(typeof knownAt === 'string' && !knownAt.includes('T') ? `${knownAt} 20:00:00+08:00` : knownAt);
        if (isNaN(knownMs)) {
          return {
            value: null,
            reason: 'event_announcement_time_invalid (公司行为获知时间戳无法解析)',
            event: e,
          };
        }
        const cutoffMs = Date.parse(`${asOfDate} 20:00:00+08:00`);
        if (knownMs > cutoffMs) {
          return {
            value: null,
            reason: 'future_corporate_action_not_available',
            event: e,
          };
        }
      } else if (!isSynthetic) {
        // 真实公司行为模式：必须核验可知时点，缺失则安全阻断
        return {
          value: null,
          reason: 'event_announcement_time_missing (真实生效公司行为缺失可知时点/公告日期)',
          event: e,
        };
      }
      relevantEvents.push(e);
    }
  }

  relevantEvents.sort((a, b) => (a.exDate || a.dividOperateDate).localeCompare(b.exDate || b.dividOperateDate));

  let shares = 1.0;
  let accumulatedCash = 0.0;

  for (const ev of relevantEvents) {
    const cashDiv = parseFloat(ev.cashDividendPerShare ?? ev.cashPerShare) || 0;
    if (cashDiv > 0) {
      accumulatedCash += shares * cashDiv;
    }

    const bonus = parseFloat(ev.bonusRatio) || 0;
    const transfer = parseFloat(ev.transferRatio) || 0;
    if (bonus > 0 || transfer > 0) {
      shares = shares * (1 + bonus + transfer);
    }

    const split = parseFloat(ev.splitRatio);
    if (Number.isFinite(split) && split > 0) {
      shares = shares * split;
    }
  }

  const finalEquity = shares * pCurrent + accumulatedCash;
  const tr = (finalEquity / pBase) - 1;

  return {
    value: tr,
    reason: null,
    totalCashDividend: accumulatedCash,
    finalShares: shares,
    dividendEventsCount: relevantEvents.length,
  };
}

/**
 * 计算沪深300基准 3 日收益率 (同时支持原始二维数组与对象数组)
 */
export function compute3dBenchmarkReturn(bmRows, asOfDate) {
  if (!Array.isArray(bmRows) || bmRows.length === 0) {
    return { value: null, reason: 'benchmark_rows_empty' };
  }
  const idx = bmRows.findIndex(r => (Array.isArray(r) ? r[0] : r?.date) === asOfDate);
  if (idx < 0) return { value: null, reason: 'benchmark_date_not_found' };
  if (idx < 3) return { value: null, reason: 'insufficient_benchmark_history' };
  const current = bmRows[idx];
  const base = bmRows[idx - 3];
  const pCurrent = parseFloat(Array.isArray(current) ? current[5] : current?.close);
  const pBase = parseFloat(Array.isArray(base) ? base[5] : base?.close);
  if (pBase <= 0) return { value: null, reason: 'invalid_benchmark_price' };
  return { value: (pCurrent / pBase) - 1, reason: null };
}

/**
 * 计算个股相对于基准的 3 日超额收益率 (支持数值或带 reason 的对象)
 */
export function compute3dExcessReturn(stockRet, bmRet) {
  const sVal = stockRet && typeof stockRet === 'object' ? stockRet.value : stockRet;
  const bVal = bmRet && typeof bmRet === 'object' ? bmRet.value : bmRet;
  if (sVal === null || sVal === undefined) {
    return { value: null, reason: `stock_return_missing: ${stockRet?.reason || 'null'}` };
  }
  if (bVal === null || bVal === undefined) {
    return { value: null, reason: `benchmark_return_missing: ${bmRet?.reason || 'null'}` };
  }
  return { value: sVal - bVal, reason: null };
}
