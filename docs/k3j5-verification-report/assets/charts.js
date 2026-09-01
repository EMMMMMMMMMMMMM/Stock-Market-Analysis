/**
 * k3/j5 做T方案验证报告 · 图表脚本
 * 数据来源：backtest/output_v33/{research_t_variants, research_tier_rule15, research_t_cost}.json
 */
(function () {
  var style = getComputedStyle(document.documentElement);
  var accent = style.getPropertyValue('--accent').trim();
  var accent2 = style.getPropertyValue('--accent2').trim();
  var ink = style.getPropertyValue('--ink').trim();
  var muted = style.getPropertyValue('--muted').trim();
  var rule = style.getPropertyValue('--rule').trim();
  var bg2 = style.getPropertyValue('--bg2').trim();

  var baseText = { color: muted, fontSize: 12, fontFamily: "'JetBrainsMono', 'PingFang SC', monospace" };
  var tipCfg = {
    trigger: 'axis',
    appendToBody: true,
    backgroundColor: bg2,
    borderColor: rule,
    textStyle: { color: ink, fontSize: 12 },
    valueFormatter: function (v) { return (v == null ? '-' : v + '%'); }
  };

  function axisLine() {
    return { show: true, lineStyle: { color: rule } };
  }

  /* ===== 图 1 · 正T 阈值谱：单轮净收益（全期 vs IS） ===== */
  var chart1 = echarts.init(document.getElementById('chart-cycles'), null, { renderer: 'svg' });
  chart1.setOption({
    animation: false,
    grid: { left: 50, right: 20, top: 60, bottom: 46 },
    legend: { top: 6, left: 4, itemWidth: 14, itemHeight: 9, textStyle: baseText },
    tooltip: tipCfg,
    xAxis: {
      type: 'category',
      data: ['k3/j3', 'k3/j5', 'k5/j3', 'k5/j5', 'k8/j3', 'k8/j5·基线', 'k10/j5', 'k15/j5'],
      axisLine: axisLine(),
      axisTick: { show: false },
      axisLabel: { color: ink, fontSize: 12, fontFamily: "'JetBrainsMono', monospace" }
    },
    yAxis: {
      type: 'value',
      name: '单轮净收益 %',
      nameTextStyle: baseText,
      axisLabel: baseText,
      splitLine: { lineStyle: { color: rule, type: 'dashed' } }
    },
    series: [
      {
        name: '全期',
        type: 'bar',
        barWidth: '38%',
        data: [
          { value: 1.40, rounds: 1016 }, { value: 1.98, rounds: 833 }, { value: 1.38, rounds: 832 },
          { value: 1.88, rounds: 661 }, { value: 1.36, rounds: 566 }, { value: 1.76, rounds: 450 },
          { value: 1.72, rounds: 358 }, { value: 1.36, rounds: 141 }
        ],
        itemStyle: {
          color: function (p) { return p.dataIndex === 1 ? accent : accent + '66'; },
          borderRadius: [3, 3, 0, 0]
        },
        label: {
          show: true, position: 'top', color: ink, fontSize: 11,
          fontFamily: "'JetBrainsMono', monospace",
          formatter: function (p) { return p.value.toFixed(2); }
        },
        markPoint: {
          symbol: 'pin', symbolSize: 46, itemStyle: { color: accent },
          label: { color: '#fff', fontSize: 10, fontFamily: "'JetBrainsMono', monospace" },
          data: [{ coord: ['k3/j5', 1.98], value: '833轮' }]
        }
      },
      {
        name: 'IS 段',
        type: 'bar',
        barWidth: '38%',
        data: [0.60, 1.07, 0.38, 0.63, 0.77, 0.89, 1.02, 1.99],
        itemStyle: {
          color: function (p) { return p.dataIndex === 1 ? accent2 : accent2 + '55'; },
          borderRadius: [3, 3, 0, 0]
        },
        label: {
          show: true, position: 'top', color: muted, fontSize: 10.5,
          fontFamily: "'JetBrainsMono', monospace",
          formatter: function (p) { return p.value.toFixed(2); }
        }
      }
    ]
  });

  /* ===== 图 2 · 倒T 与双向组合：OOS 单轮净收益 ===== */
  var chart2 = echarts.init(document.getElementById('chart-fail'), null, { renderer: 'svg' });
  chart2.setOption({
    animation: false,
    grid: { left: 50, right: 20, top: 42, bottom: 52 },
    tooltip: tipCfg,
    xAxis: {
      type: 'category',
      data: ['倒T u8/v3', '倒T u8/v5', '倒T u12/v3', '倒T u12/v5', '倒T u20/v3', '倒T u20/v5', '双向 k8+u12/v5', '双向 k5+u20/v5'],
      axisLine: axisLine(),
      axisTick: { show: false },
      axisLabel: { color: ink, fontSize: 10.5, interval: 0, rotate: 28, fontFamily: "'JetBrainsMono', 'PingFang SC', monospace" }
    },
    yAxis: {
      type: 'value',
      name: 'OOS 单轮净收益 %',
      nameTextStyle: baseText,
      axisLabel: baseText,
      splitLine: { lineStyle: { color: rule, type: 'dashed' } }
    },
    series: [{
      name: 'OOS 单轮净收益',
      type: 'bar',
      barWidth: '52%',
      data: [-1.35, -1.84, -1.82, -2.06, -0.59, -1.31, -0.01, 1.41],
      itemStyle: {
        color: function (p) { return p.value >= 0 ? accent : accent2; },
        borderRadius: function (p) { return p.value >= 0 ? [3, 3, 0, 0] : [0, 0, 3, 3]; }
      },
      label: {
        show: true, position: 'outside', color: ink, fontSize: 11,
        fontFamily: "'JetBrainsMono', monospace",
        formatter: function (p) { return p.value.toFixed(2); }
      },
      markLine: {
        silent: true, symbol: 'none',
        lineStyle: { color: muted, type: 'dashed' },
        label: { show: false },
        data: [{ yAxis: 0 }]
      }
    }]
  });

  /* ===== 图 3 · 官方组合期望：四口径 × 三段 ===== */
  var chart3 = echarts.init(document.getElementById('chart-combo'), null, { renderer: 'svg' });
  chart3.setOption({
    animation: false,
    grid: { left: 50, right: 20, top: 62, bottom: 46 },
    legend: { top: 6, left: 4, itemWidth: 14, itemHeight: 9, textStyle: baseText },
    tooltip: tipCfg,
    xAxis: {
      type: 'category',
      data: ['无T 基线', 'tMean×1.0\n（历史对照）', 'w=0.5\n（现实规模）', 'w=1\n（正式口径）'],
      axisLine: axisLine(),
      axisTick: { show: false },
      axisLabel: { color: ink, fontSize: 11.5, interval: 0, lineHeight: 16, fontFamily: "'PingFang SC', sans-serif" }
    },
    yAxis: {
      type: 'value',
      name: '期望 % / 笔',
      nameTextStyle: baseText,
      axisLabel: baseText,
      splitLine: { lineStyle: { color: rule, type: 'dashed' } }
    },
    series: [
      {
        name: 'OOS（265 笔）', type: 'bar', barWidth: '24%',
        data: [4.83, 5.29, 6.62, 8.40],
        itemStyle: { color: accent, borderRadius: [3, 3, 0, 0] },
        label: { show: true, position: 'top', color: ink, fontSize: 10.5, fontFamily: "'JetBrainsMono', monospace" }
      },
      {
        name: '全期（354 笔）', type: 'bar', barWidth: '24%',
        data: [4.04, 4.26, 5.70, 7.36],
        itemStyle: { color: accent + 'B3', borderRadius: [3, 3, 0, 0] },
        label: { show: true, position: 'top', color: ink, fontSize: 10.5, fontFamily: "'JetBrainsMono', monospace" }
      },
      {
        name: 'IS（89 笔）', type: 'bar', barWidth: '24%',
        data: [1.67, 1.18, 2.97, 4.27],
        itemStyle: { color: accent + '59', borderRadius: [3, 3, 0, 0] },
        label: { show: true, position: 'top', color: muted, fontSize: 10.5, fontFamily: "'JetBrainsMono', monospace" }
      }
    ]
  });

  /* ===== 图 4 · 成本阶梯：IS 单次净收益 vs 滑点 ===== */
  var chart4 = echarts.init(document.getElementById('chart-cost'), null, { renderer: 'svg' });
  chart4.setOption({
    animation: false,
    grid: { left: 52, right: 26, top: 62, bottom: 48 },
    legend: { top: 6, left: 4, itemWidth: 18, itemHeight: 3, textStyle: baseText },
    tooltip: tipCfg,
    xAxis: {
      type: 'category',
      name: '滑点 bp/边',
      nameTextStyle: baseText,
      data: ['10', '20', '30', '40', '50', '61'],
      boundaryGap: false,
      axisLine: axisLine(),
      axisTick: { show: false },
      axisLabel: { color: ink, fontSize: 12, fontFamily: "'JetBrainsMono', monospace" }
    },
    yAxis: {
      type: 'value',
      name: '单次净收益 %',
      nameTextStyle: baseText,
      axisLabel: baseText,
      splitLine: { lineStyle: { color: rule, type: 'dashed' } }
    },
    series: [
      {
        name: '万5 · 全期', type: 'line', symbol: 'circle', symbolSize: 7,
        data: [1.98, 1.78, 1.58, 1.37, 1.17, null],
        lineStyle: { color: muted, width: 2.5 }, itemStyle: { color: muted },
        label: { show: false }
      },
      {
        name: '万5 · IS', type: 'line', symbol: 'circle', symbolSize: 7,
        data: [1.07, 0.87, 0.67, 0.46, 0.26, null],
        lineStyle: { color: accent, width: 2.5 }, itemStyle: { color: accent }
      },
      {
        name: '万10 · IS（延伸至平衡点）', type: 'line', symbol: 'circle', symbolSize: 7,
        data: [1.02, 0.82, 0.62, 0.41, 0.21, 0.00],
        lineStyle: { color: accent2, width: 2.5, type: [6, 4] },
        itemStyle: { color: accent2 },
        markPoint: {
          symbol: 'circle', symbolSize: 12, itemStyle: { color: accent2, borderColor: bg2, borderWidth: 2 },
          label: {
            show: true, position: 'top', color: accent2, fontSize: 11,
            fontFamily: "'JetBrainsMono', monospace",
            formatter: 'IS 盈亏平衡\n61bp/边'
          },
          data: [{ coord: ['61', 0.00] }]
        },
        markLine: {
          silent: true, symbol: 'none',
          lineStyle: { color: muted, type: 'dashed', width: 1 },
          label: { show: false },
          data: [{ yAxis: 0 }]
        }
      }
    ]
  });

  /* ===== 图 5 · 2026 年做T 轮次明细 ===== */
  var chart5 = echarts.init(document.getElementById('chart-2026'), null, { renderer: 'svg' });
  chart5.setOption({
    animation: false,
    grid: { left: 52, right: 20, top: 42, bottom: 52 },
    tooltip: tipCfg,
    xAxis: {
      type: 'category',
      data: ['京东方A ①', '科大讯飞 ①', '宁德时代 ①', '宁德时代 ②', '宁德时代 ③', '宇通客车 ①', '中国神华 ①', '中国神华 ②', '中国神华 ③'],
      axisLine: axisLine(),
      axisTick: { show: false },
      axisLabel: { color: ink, fontSize: 10.5, interval: 0, rotate: 30, fontFamily: "'PingFang SC', sans-serif" }
    },
    yAxis: {
      type: 'value',
      name: '轮次净收益 %',
      nameTextStyle: baseText,
      axisLabel: baseText,
      splitLine: { lineStyle: { color: rule, type: 'dashed' } }
    },
    series: [{
      name: '2026 轮次净收益',
      type: 'bar',
      barWidth: '56%',
      data: [4.37, -11.94, 6.86, 9.15, -10.43, -11.55, 7.56, 3.37, -11.26],
      itemStyle: {
        color: function (p) { return p.value >= 0 ? accent : accent2; },
        borderRadius: function (p) { return p.value >= 0 ? [3, 3, 0, 0] : [0, 0, 3, 3]; }
      },
      label: {
        show: true, position: 'outside', color: ink, fontSize: 11,
        fontFamily: "'JetBrainsMono', monospace",
        formatter: function (p) { return p.value.toFixed(2); }
      },
      markLine: {
        silent: true, symbol: 'none',
        lineStyle: { color: muted, type: 'dashed' },
        label: {
          color: accent2, fontSize: 11, fontFamily: "'PingFang SC', sans-serif",
          formatter: '9 轮合计 -13.87%'
        },
        data: [{ yAxis: 0 }]
      }
    }]
  });

  window.addEventListener('resize', function () {
    chart1.resize(); chart2.resize(); chart3.resize(); chart4.resize(); chart5.resize();
  });
})();
