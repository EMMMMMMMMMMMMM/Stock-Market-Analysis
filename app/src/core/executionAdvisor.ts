/**
 * 开盘滑点预算与挂单纪律顾问 (executionAdvisor)
 * 依据 docs/待实现的计划/设计方案_实盘盈利率兑现与AI自动化复盘闭环.md §2.2
 * 
 * 核心设计红线：
 * 1. 纯执行纪律与滑点成本预算提示，绝对排除入场过滤语义；
 * 2. 严禁将开盘高开作为拒绝入场条件（开盘缺口过滤 P7 已彻底证伪）；
 * 3. 提示文案与挂单建议旨在协助交易者把控买入摩擦成本，不改变计划状态，绝不阻止买入。
 */

export interface ExecutionAdvice {
  gapPct: number;                    // 开盘价/试盘价相对信号收盘价的涨跌幅 (%)
  budgetLevel: 'normal' | 'warning' | 'danger'; // 预算等级
  statusLabel: string;               // 状态标签文案
  message: string;                   // 纪律与提示文案
  suggestedLimitPrice?: number;      // 建议挂单限价
  exceededBudget: boolean;           // 是否超出滑点预算 (+2.5%)
  slipBpEst: number;                 // 预估开盘滑点 (bp)
}

export interface ExecutionAdvisorParams {
  sigClose: number;                  // 信号K线收盘价
  openPrice: number;                 // 开盘价 / 集合竞价试盘价
  direction?: 'buy' | 'sell';        // 方向，默认 'buy'
  warningThreshold?: number;         // 偏高告警阈值 (默认 1.5%)
  dangerThreshold?: number;          // 超预算告警阈值 (默认 2.5%)
}

/**
 * 计算开盘滑点预算与挂单限价建议
 */
export function computeExecutionAdvice(params: ExecutionAdvisorParams): ExecutionAdvice {
  const {
    sigClose,
    openPrice,
    direction = 'buy',
    warningThreshold = 1.5,
    dangerThreshold = 2.5,
  } = params;

  if (!sigClose || sigClose <= 0 || !openPrice || openPrice <= 0) {
    return {
      gapPct: 0,
      budgetLevel: 'normal',
      statusLabel: '基准缺失',
      message: '价格数据不完整，按默认执行',
      exceededBudget: false,
      slipBpEst: 0,
    };
  }

  const gapPct = Number((((openPrice - sigClose) / sigClose) * 100).toFixed(2));

  if (direction === 'buy') {
    const slipBpEst = Math.round(gapPct * 100);

    if (gapPct > dangerThreshold) {
      // 高开超过 +2.5%：超预算提示，建议以收盘价 +1.0% 限价挂单控制摩擦
      const suggestedLimitPrice = Number((sigClose * 1.01).toFixed(2));
      return {
        gapPct,
        budgetLevel: 'danger',
        statusLabel: '滑点超预算',
        message: `高开 +${gapPct.toFixed(2)}% 超出滑点预算（+${dangerThreshold}%），需人工确认！建议限价 ${suggestedLimitPrice} 元挂单控制摩擦`,
        suggestedLimitPrice,
        exceededBudget: true,
        slipBpEst,
      };
    }

    if (gapPct > warningThreshold) {
      // 高开 +1.5% ~ +2.5%：成本偏高提示
      const suggestedLimitPrice = Number((sigClose * 1.01).toFixed(2));
      return {
        gapPct,
        budgetLevel: 'warning',
        statusLabel: '成本偏高',
        message: `高开 +${gapPct.toFixed(2)}%，买入摩擦成本偏高，建议谨慎以 ${suggestedLimitPrice} 元挂单`,
        suggestedLimitPrice,
        exceededBudget: false,
        slipBpEst,
      };
    }

    if (gapPct < -2.0) {
      return {
        gapPct,
        budgetLevel: 'normal',
        statusLabel: '低开幅度大',
        message: `低开 ${gapPct.toFixed(2)}%，关注盘中承接与走势`,
        suggestedLimitPrice: Number(openPrice.toFixed(2)),
        exceededBudget: false,
        slipBpEst,
      };
    }

    return {
      gapPct,
      budgetLevel: 'normal',
      statusLabel: '预算内',
      message: `开盘平稳（${gapPct >= 0 ? '+' : ''}${gapPct.toFixed(2)}%），在滑点预算内`,
      suggestedLimitPrice: Number(openPrice.toFixed(2)),
      exceededBudget: false,
      slipBpEst,
    };
  }

  // 卖出方向
  const slipBpEst = Math.round(-gapPct * 100);
  if (gapPct < -dangerThreshold) {
    return {
      gapPct,
      budgetLevel: 'danger',
      statusLabel: '折价超预算',
      message: `低开 ${gapPct.toFixed(2)}%，卖出折价超出预算，需人工确认离场节奏`,
      exceededBudget: true,
      slipBpEst,
    };
  }

  if (gapPct < -warningThreshold) {
    return {
      gapPct,
      budgetLevel: 'warning',
      statusLabel: '折价偏多',
      message: `低开 ${gapPct.toFixed(2)}%，离场折价偏多，注意滑点损耗`,
      exceededBudget: false,
      slipBpEst,
    };
  }

  return {
    gapPct,
    budgetLevel: 'normal',
    statusLabel: '预算内',
    message: `开盘平稳（${gapPct >= 0 ? '+' : ''}${gapPct.toFixed(2)}%），按计划离场`,
    exceededBudget: false,
    slipBpEst,
  };
}
