/* ==========================================================
 * mock.js · 全站模拟数据（唯一数据源，页面禁止自行编造数据）
 * 红涨绿跌：change > 0 为红色（--up），< 0 为绿色（--down）
 * ========================================================== */

(function () {
  'use strict';

  /* ---------- 可复现伪随机（保证每次打开页面数据一致） ---------- */
  var seed = 20260824;
  function rand() {
    seed = (seed * 9301 + 49297) % 233280;
    return seed / 233280;
  }

  /* ---------- 生成 60 根日 K（确定性走势：下跌→筑底→上行→回调→再上行） ---------- */
  function genKline(base) {
    var bars = [];
    var price = base;
    var date = new Date(2026, 4, 20); // 从 2026-05-20 开始，跳过周末
    for (var i = 0; i < 60; i++) {
      // 跳过周六周日
      while (date.getDay() === 0 || date.getDay() === 6) date.setDate(date.getDate() + 1);
      var dStr = date.getFullYear() + '-' +
        String(date.getMonth() + 1).padStart(2, '0') + '-' +
        String(date.getDate()).padStart(2, '0');

      // 分段趋势：0-14 缓跌 / 15-20 筑底 / 21-34 上行 / 35-44 回调 / 45-59 再上行
      var drift;
      if (i <= 14) drift = -5.5;
      else if (i <= 20) drift = -0.3;
      else if (i <= 34) drift = +5.6;
      else if (i <= 44) drift = -5.2;
      else drift = +3.4;

      var noise = (rand() - 0.5) * base * 0.012;
      var open = price;
      var close = open + drift + noise;
      var high = Math.max(open, close) + rand() * base * 0.006;
      var low = Math.min(open, close) - rand() * base * 0.006;
      var volume = Math.round(9000 + Math.abs(close - open) / base * 900000 + rand() * 6000);

      bars.push({
        date: dStr,
        open: +open.toFixed(2),
        close: +close.toFixed(2),
        low: +low.toFixed(2),
        high: +high.toFixed(2),
        volume: volume // 手
      });
      price = close;
      date.setDate(date.getDate() + 1);
    }

    // 计算 MA5 / MA10 / MA20
    for (var k = 0; k < bars.length; k++) {
      ['ma5', 'ma10', 'ma20'].forEach(function (key, idx) {
        var n = [5, 10, 20][idx];
        if (k < n - 1) { bars[k][key] = null; return; }
        var sum = 0;
        for (var j = k - n + 1; j <= k; j++) sum += bars[j].close;
        bars[k][key] = +(sum / n).toFixed(2);
      });
    }
    return bars;
  }

  var kline = genKline(1482);

  /* ---------- 个股档案（按代码取数，未收录的代码复用默认档案改名） ---------- */
  var stockProfiles = {
    '600519': { code: '600519', name: '贵州茅台', market: 'SH', base: 1452.00, kline: kline },
    '300750': { code: '300750', name: '宁德时代', market: 'SZ', base: 188.60, kline: genKlineBase(192) },
    '002594': { code: '002594', name: '比亚迪', market: 'SZ', base: 236.80, kline: genKlineBase(241) },
    '601318': { code: '601318', name: '中国平安', market: 'SH', base: 47.25, kline: genKlineBase(48.1) },
    '688981': { code: '688981', name: '中芯国际', market: 'SH', base: 52.18, kline: genKlineBase(50.6) }
  };

  // 复用一个独立基准生成 K 线（重置随机种子避免与主序列耦合）
  function genKlineBase(base) {
    var saved = seed;
    seed = Math.round(base * 1000);
    var out = genKline(base);
    seed = saved;
    return out;
  }

  var lastBar = kline[kline.length - 1];
  var prevBar = kline[kline.length - 2];

  window.MOCK = {

    updatedAt: '2026-08-24 08:32',

    /* ================= 隔夜数据（今日看板） ================= */
    overnight: {
      date: '2026-08-24',
      week: '星期一',
      mood: { text: '偏暖', desc: '外盘普涨 + 北向连续 3 日净流入', level: 'warm' },

      // 外盘行情
      oversea: [
        { name: '道琼斯', value: '41,230.56', change: 0.82, trend: [3, 4, 3.5, 5, 4.6, 5.2, 5.8, 6.1] },
        { name: '纳斯达克', value: '17,842.30', change: 1.24, trend: [4, 3.2, 4.8, 4.4, 5.6, 5.2, 6.4, 6.8] },
        { name: '标普500', value: '5,628.44', change: 0.67, trend: [3.4, 3.8, 3.5, 4.2, 4.0, 4.6, 4.8, 5.1] },
        { name: '富时A50期货', value: '12,086.5', change: 0.45, trend: [4.2, 4.0, 4.6, 4.3, 4.9, 5.0, 5.2, 5.5] },
        { name: '恒生指数', value: '17,658.21', change: 0.93, trend: [3, 3.6, 3.2, 4.1, 4.4, 4.2, 5.0, 5.3] },
        { name: '日经225', value: '38,412.07', change: -0.35, trend: [5.4, 5.1, 5.5, 5.0, 4.7, 4.9, 4.5, 4.3] }
      ],

      // 汇率与商品
      fx: [
        { name: '离岸人民币', value: '7.0885', change: -0.12, unit: '' },
        { name: '美元指数', value: '103.24', change: 0.18, unit: '' },
        { name: '美债10Y收益率', value: '3.864', change: 1.26, unit: '%', changeIsPct: true },
        { name: '现货黄金', value: '2,512.4', change: 0.54, unit: '$/oz' },
        { name: 'WTI原油', value: '71.86', change: -1.12, unit: '$' },
        { name: 'LME铜', value: '9,248', change: 0.86, unit: '$' }
      ],

      // 昨日 A 股回顾
      yesterday: {
        shClose: 3289.76, shChange: 0.54,
        volume: '1.86万亿', volumeDelta: 8.2,
        upCount: 3521, downCount: 1692,
        limitUp: 68, limitDown: 8,
        northbound: '+48.6亿', northboundDir: 'in',
        margin: '24,150亿', marginDelta: '+65亿'
      },

      // 隔夜要闻（利多/利空/中性）
      news: [
        { time: '08:26', impact: '利多', title: '央行开展 3000 亿元 MLF 操作，中标利率下调 10 个基点' },
        { time: '07:58', impact: '利多', title: '国务院常务会议：部署新型能源体系建设，利好电网、储能产业链' },
        { time: '07:32', impact: '中性', title: '美联储纪要显示多数官员支持 9 月开启降息，节奏仍存分歧' },
        { time: '06:47', impact: '利空', title: '美方宣布对无人机及零部件加征关税，出口链承压' },
        { time: '06:15', impact: '利多', title: '英伟达财报超预期，盘后涨超 4%，AI 算力链情绪回暖' },
        { time: '23:41', impact: '中性', title: '国际金价创历史新高后小幅回落，白银跟随震荡' },
        { time: '22:18', impact: '利多', title: '上海发布楼市新政：优化限购、降低首付比例' },
        { time: '21:05', impact: '利空', title: '某龙头酒企披露半年报，净利润同比下滑 6.4%' }
      ],

      // 今日财经日历
      calendar: [
        { time: '09:45', region: '中国', event: '8月财新制造业PMI', prior: 49.8, forecast: 50.2 },
        { time: '16:00', region: '欧元区', event: '8月制造业PMI终值', prior: 45.8, forecast: 45.8 },
        { time: '21:45', region: '美国', event: '8月Markit制造业PMI', prior: 48.0, forecast: 48.5 },
        { time: '22:00', region: '美国', event: '7月新屋销售年化总数', prior: '62.2万', forecast: '64.0万' },
        { time: '22:30', region: '美国', event: 'EIA 原油库存变动', prior: '-468.9万桶', forecast: '-' }
      ]
    },

    /* ================= 自选股 ================= */
    watchlist: {
      groups: ['全部', '核心持仓', '观察仓', '打板池'],
      stats: { total: 10, up: 6, down: 3, flat: 1, holdProfit: '+12,486.20' },
      stocks: [
        { code: '600519', name: '贵州茅台', group: '核心持仓', price: 1452.00, change: 1.86, changeAmt: 26.50, volume: '3.2万手', volumeRatio: 1.24, turnover: 0.42, signal: 'B', hold: { cost: 1380.00, qty: 100 } },
        { code: '300750', name: '宁德时代', group: '核心持仓', price: 188.60, change: 2.31, changeAmt: 4.26, volume: '18.6万手', volumeRatio: 1.87, turnover: 1.12, signal: 'B', hold: { cost: 176.50, qty: 300 } },
        { code: '002594', name: '比亚迪', group: '核心持仓', price: 236.80, change: -0.75, changeAmt: -1.79, volume: '9.8万手', volumeRatio: 0.86, turnover: 0.64, signal: '无', hold: { cost: 242.00, qty: 200 } },
        { code: '601318', name: '中国平安', group: '核心持仓', price: 47.25, change: 0.32, changeAmt: 0.15, volume: '42.1万手', volumeRatio: 0.65, turnover: 0.28, signal: '无', hold: { cost: 46.80, qty: 1000 } },
        { code: '688981', name: '中芯国际', group: '观察仓', price: 52.18, change: 3.42, changeAmt: 1.73, volume: '28.4万手', volumeRatio: 2.35, turnover: 2.06, signal: 'B', hold: null },
        { code: '603986', name: '兆易创新', group: '观察仓', price: 88.42, change: -2.18, changeAmt: -1.97, volume: '12.2万手', volumeRatio: 1.44, turnover: 1.32, signal: 'S', hold: null },
        { code: '002049', name: '紫光国微', group: '观察仓', price: 64.86, change: 0.00, changeAmt: 0.00, volume: '5.6万手', volumeRatio: 0.52, turnover: 0.38, signal: '无', hold: null },
        { code: '000158', name: '常山北明', group: '打板池', price: 12.47, change: 10.03, changeAmt: 1.14, volume: '156.8万手', volumeRatio: 4.12, turnover: 18.65, signal: 'B', hold: null },
        { code: '600775', name: '南京熊猫', group: '打板池', price: 8.92, change: -4.29, changeAmt: -0.40, volume: '88.3万手', volumeRatio: 2.86, turnover: 12.40, signal: 'S', hold: null },
        { code: '300059', name: '东方财富', group: '观察仓', price: 14.36, change: 1.20, changeAmt: 0.17, volume: '68.5万手', volumeRatio: 1.15, turnover: 1.86, signal: '无', hold: null }
      ]
    },

    /* ================= 预警中心 ================= */
    alerts: {
      stats: { todayTriggers: 23, unread: 5, activeRules: 9, totalRules: 12 },

      rules: [
        { id: 'r1', stock: '贵州茅台 600519', type: '价格突破', param: '上穿 1480.00', channels: ['弹窗', '声音'], enabled: true, triggeredToday: 1 },
        { id: 'r2', stock: '宁德时代 300750', type: 'MACD金叉', param: '日线 DIF 上穿 DEA', channels: ['弹窗'], enabled: true, triggeredToday: 1 },
        { id: 'r3', stock: '中芯国际 688981', type: '涨跌幅', param: '涨幅 ≥ 3%', channels: ['弹窗', '声音'], enabled: true, triggeredToday: 2 },
        { id: 'r4', stock: '常山北明 000158', type: '开板提醒', param: '涨停打开即提醒', channels: ['弹窗', '声音'], enabled: true, triggeredToday: 3 },
        { id: 'r5', stock: '贵州茅台 600519', type: 'KDJ金叉', param: '日线 K 上穿 D', channels: ['弹窗'], enabled: true, triggeredToday: 1 },
        { id: 'r6', stock: '比亚迪 002594', type: '价格跌破', param: '下破 230.00', channels: ['弹窗'], enabled: true, triggeredToday: 0 },
        { id: 'r7', stock: '兆易创新 603986', type: 'RSI超卖', param: 'RSI(14) < 30', channels: ['弹窗'], enabled: false, triggeredToday: 0 },
        { id: 'r8', stock: '上证指数 000001', type: '量比异动', param: '量比 ≥ 2.0', channels: ['弹窗'], enabled: true, triggeredToday: 2 },
        { id: 'r9', stock: '东方财富 300059', type: '均线金叉', param: '5日线上穿20日线', channels: ['弹窗'], enabled: false, triggeredToday: 0 }
      ],

      triggers: [
        { id: 't1', time: '2026-08-23 14:52', level: 'high', code: '000158', stock: '常山北明', ruleType: '开板提醒', msg: '涨停板打开，炸板风险，封单减少 62%', read: false },
        { id: 't2', time: '2026-08-23 14:31', level: 'mid', code: '600519', stock: '贵州茅台', ruleType: 'KDJ金叉', msg: '日线 KDJ 金叉，K 值 72.1 上穿 D 值 65.3', read: false },
        { id: 't3', time: '2026-08-23 13:47', level: 'mid', code: '688981', stock: '中芯国际', ruleType: '涨跌幅', msg: '当日涨幅达 3.42%，量比 2.35 放量上攻', read: false },
        { id: 't4', time: '2026-08-23 11:20', level: 'low', code: '300750', stock: '宁德时代', ruleType: 'MACD金叉', msg: '日线 MACD 金叉，DIF 4.26 上穿 DEA 3.98', read: false },
        { id: 't5', time: '2026-08-23 10:35', level: 'high', code: '600775', stock: '南京熊猫', ruleType: '量比异动', msg: '量比飙至 2.86，股价快速跳水 -4.29%', read: false },
        { id: 't6', time: '2026-08-23 09:47', level: 'low', code: '000001', stock: '上证指数', ruleType: '量比异动', msg: '开盘量比 2.1，两市竞价放量高开', read: true },
        { id: 't7', time: '2026-08-22 15:01', level: 'mid', code: '603986', stock: '兆易创新', ruleType: 'RSI超卖', msg: 'RSI(14) 降至 28.6，进入超卖区间', read: true },
        { id: 't8', time: '2026-08-22 14:12', level: 'low', code: '600519', stock: '贵州茅台', ruleType: '价格突破', msg: '股价上穿 1480.00 关口，创 60 日新高', read: true },
        { id: 't9', time: '2026-08-22 10:58', level: 'mid', code: '002594', stock: '比亚迪', ruleType: '价格跌破', msg: '股价下破 230.00 支撑位，注意风险', read: true },
        { id: 't10', time: '2026-08-21 14:40', level: 'low', code: '300059', stock: '东方财富', ruleType: '均线金叉', msg: '5 日均线上穿 20 日均线，短期趋势转多', read: true }
      ]
    },

    /* ================= 个股详情（默认 600519） ================= */
    stock: {
      profile: {
        code: '600519', name: '贵州茅台', market: 'SH',
        price: lastBar.close,
        change: +(((lastBar.close - prevBar.close) / prevBar.close) * 100).toFixed(2),
        changeAmt: +(lastBar.close - prevBar.close).toFixed(2),
        open: lastBar.open, high: lastBar.high, low: lastBar.low, preClose: prevBar.close,
        volume: '3.2万手', amount: '46.5亿', turnover: 0.42, pe: 22.5, pb: 8.1, marketCap: '18,254亿'
      },
      kline: kline,
      // B/S 信号：与 K 线分段走势对应（筑底反转 B / 阶段顶部 S / 回调后再启动 B）
      signals: [
        { idx: 18, date: kline[18].date, type: 'B', name: 'B点 · 均线+MACD共振', price: kline[18].close,
          detail: '股价缩量企稳，5 日均线走平上翘，MACD 绿柱收窄，量比 1.8 温和放量' },
        { idx: 33, date: kline[33].date, type: 'S', name: 'S点 · 涨幅兑现+KDJ超买', price: kline[33].close,
          detail: '累计涨幅达 5.8%，KDJ 的 J 值超过 100 进入超买，冲高滞涨出现长上影' },
        { idx: 50, date: kline[50].date, type: 'B', name: 'B点 · 回调企稳金叉', price: kline[50].close,
          detail: '回调至 20 日均线附近获支撑，MACD 零轴上方二次金叉，量能重新放大' }
      ],
      // 指标状态面板
      indicators: {
        macd: { status: '金叉', dif: 12.42, dea: 9.86, hist: 2.56, dir: 'up' },
        kdj: { status: '多头', k: 72.1, d: 65.3, j: 85.7, dir: 'up' },
        rsi: { value: 58.4, status: '偏强' },
        boll: { status: '中轨上方', pos: '58%' },
        volumeRatio: 1.24,
        maTrend: '5日 > 10日 > 20日，多头排列'
      }
    }
  };

  /* 供 api.getStock(code) 使用：未收录代码返回改名后的默认档案 */
  window.MOCK._profiles = stockProfiles;
})();
