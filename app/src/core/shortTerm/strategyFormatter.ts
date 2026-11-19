/**
 * 短线策略名称中英文对照与统一格式化器（单文件 <= 400 行，纯中文注释）
 * 核心职责：
 * 1. 将所有纯英文变体代码映射为「清晰中文策略名 (英文代号) · 过滤条件」；
 * 2. 彻底剥离净利、收益率、PF 等干扰展示，使交易者一眼识别其买卖内核；
 * 3. 覆盖 H1 短线研究、H2 行业回测以及前向影子运行的所有策略命名。
 */

/** H1 及通用短线变体中英文映射字典 */
const VARIANT_DICT: Record<string, { zh: string; en: string }> = {
  STRAT_C_REBOUND: { zh: '急跌探底反弹', en: 'STRAT_C' },
  H1_MOMENTUM: { zh: '均线放量突破', en: 'H1' },
  B1_SECTOR: { zh: '板块等权基准', en: 'B1' },
  B0_LIQUIDITY: { zh: '市场流动性对照', en: 'B0' },
};

/**
 * 格式化 H1 / 通用短线变体名称
 * @param variantId 变体代码
 * @returns 中英对照友好名称，如 "急跌探底反弹 (STRAT_C)"
 */
export function formatShortTermVariant(variantId: string): string {
  const matched = VARIANT_DICT[variantId];
  if (matched) {
    return `${matched.zh} (${matched.en})`;
  }
  return variantId;
}

/**
 * 格式化短线模拟运行下拉选项
 * 严格去除净利与盈亏数字，突出买卖逻辑与风控参数
 * @param r 运行记录对象
 * @returns 如 "急跌探底反弹 (STRAT_C) · T+3 · 带MA20过滤 · 止损-3.5%"
 */
export function formatPaperRunLabel(r: {
  variantId: string;
  horizon: number;
  enableMa20Filter?: boolean;
  stopLossPct?: number | null;
}): string {
  const baseName = formatShortTermVariant(r.variantId);
  const horizonTag = `T+${r.horizon}`;
  const maTag = r.enableMa20Filter ? '带MA20过滤' : '无MA20';
  const slTag = r.stopLossPct ? `止损-${r.stopLossPct}%` : '无止损';

  return `${baseName} · ${horizonTag} · ${maTag} · ${slTag}`;
}

/** H2 行业回测 6 组策略变体精确中英文映射字典 */
const H2_VARIANT_MAP: Record<string, string> = {
  // 科技池
  tech_strat_c_ma20: '急跌低吸 (STRAT_C) · 带MA20过滤',
  tech_strat_c_raw: '急跌低吸 (STRAT_C) · 基础无过滤',
  tech_strat_a_breakout: '均线突破 (STRAT_A) · 顺势动量',
  tech_strat_b_dip: '破位反抽 (STRAT_B) · 极端探底',
  tech_benchmark: '科技板块等权基准 (B1)',

  // 银行池
  bank_strat_c_ma20: '低吸埋伏 (STRAT_C) · 带MA20过滤',
  bank_strat_c_raw: '低吸埋伏 (STRAT_C) · 基础无过滤',
  bank_strat_a_breakout: '均线突破 (STRAT_A) · 顺势动量',
  bank_strat_b_dip: '破位反抽 (STRAT_B) · 极端探底',
  bank_benchmark: '银行板块等权基准 (B1)',

  // 零售池
  retail_strat_c_ma20: '急跌低吸 (STRAT_C) · 带MA20过滤',
  retail_strat_c_raw: '急跌低吸 (STRAT_C) · 基础无过滤',
  retail_strat_a_breakout: '均线突破 (STRAT_A) · 顺势动量',
  retail_strat_b_dip: '破位反抽 (STRAT_B) · 极端探底',
  retail_benchmark: '零售板块等权基准 (B1)',
};

/**
 * 格式化 H2 策略变体名称为中英对照，绝对不包含净利和 PF 后缀
 * @param variantKey 如 "tech_strat_c_ma20"
 * @returns 如 "急跌低吸 (STRAT_C) · 带MA20过滤"
 */
export function formatH2VariantKey(variantKey: string | null | undefined): string {
  if (!variantKey) return '默认策略';

  // 1. 精确匹配预定义字典
  if (H2_VARIANT_MAP[variantKey]) {
    return H2_VARIANT_MAP[variantKey];
  }

  // 2. 启发式解析未知或自定义变体
  const lower = variantKey.toLowerCase();
  let stratZh = '短线策略';
  let stratEn = variantKey;

  if (lower.includes('strat_c') || lower.includes('rebound')) {
    stratZh = '急跌低吸';
    stratEn = 'STRAT_C';
  } else if (lower.includes('strat_a') || lower.includes('breakout')) {
    stratZh = '均线突破';
    stratEn = 'STRAT_A';
  } else if (lower.includes('strat_b') || lower.includes('dip')) {
    stratZh = '破位反抽';
    stratEn = 'STRAT_B';
  } else if (lower.includes('bench') || lower.includes('b1')) {
    stratZh = '板块基准';
    stratEn = 'B1';
  }

  const maPart = lower.includes('ma20') ? ' · 带MA20过滤' : (lower.includes('raw') ? ' · 基础无过滤' : '');

  return `${stratZh} (${stratEn})${maPart}`;
}
