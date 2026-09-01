/**
 * k3/j5 做T 胜率验证报告 · 图表脚本
 * 数据来源：backtest/output_v33/{research_t_variants, research_tier_rule15}.json 与一致性验证脚本输出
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
    textStyle: { color: ink, fontSize: 12 }
  };

  function axisLine() {
    return { show: true, lineStyle: { color: rule } };
  }

  /* ===== 图 1 · 单轮胜率四段拆解 ===== */
  var chart1 = echarts.init(document.getElementById('chart-wr-seg'), null, { renderer: 'svg' });
  chart1.setOption({
    animation: false,
    grid: { left: 52, right: 24, top: 56, bottom: 44 },
    tooltip: Object.assign({}, tipCfg, {
      formatter: function (ps) {
        var p = ps[0];
        return p.name + '<br/>轮次 ' + p.data.rounds + ' · 胜率 ' + p.value + '%<br/>单轮净收益 ' + p.data.ret;
      }
    }),
    xAxis: {
      type: 'category',
      data: ['全期（15 年）', 'OOS（~2021.08）', 'IS（2021.08~）', '2026 实况切片'],
      axisLine: axisLine(),
      axisTick: { show: false },
      axisLabel: { color: ink, fontSize: 11.5, interval: 0, fontFamily: "'PingFang SC', sans-serif" }
    },
    yAxis: {
      type: 'value',
      min: 0, max: 85,
      name: '单轮胜率 %',
      nameTextStyle: baseText,
      axisLabel: baseText,
      splitLine: { lineStyle: { color: rule, type: 'dashed' } }
    },
    series: [{
      name: '单轮胜率',
      type: 'bar',
      barWidth: '52%',
      data: [
        { value: 70.7, rounds: 833, ret: '+1.98%', itemStyle: { color: accent } },
        { value: 73.2, rounds: 656, ret: '+2.23%', itemStyle: { color: accent } },
        { value: 61.6, rounds: 177, ret: '+1.07%', itemStyle: { color: accent + '99' } },
        { value: 55.6, rounds: 9, ret: '合计 -13.87%', itemStyle: { color: accent2 } }
      ],
      itemStyle: { borderRadius: [4, 4, 0, 0] },
      label: {
        show: true, position: 'top', color: ink, fontSize: 12, fontWeight: 700,
        fontFamily: "'JetBrainsMono', monospace",
        formatter: function (p) { return p.value.toFixed(1) + '%'; }
      },
      markLine: {
        silent: true, symbol: 'none',
        lineStyle: { color: accent2, type: 'dashed', width: 1.5 },
        label: {
          color: accent2, fontSize: 11, position: 'insideEndTop',
          fontFamily: "'PingFang SC', sans-serif",
          formatter: '盈亏平衡胜率 ≈ 58%（盈亏比 0.73）'
        },
        data: [{ yAxis: 58 }]
      }
    }]
  });

  /* ===== 图 2 · 20 变体胜率-期望散点（有效边界） ===== */
  // [名称, 单轮净收益%, 胜率%, 轮次, 类别] 类别：pt=正T / dt=倒T / bi=双向
  var variants = [
    ['k3/j5（正式）', 1.98, 70.7, 833, 'pt', true],
    ['k3/j3', 1.40, 76.3, 1016, 'pt'],
    ['k5/j3', 1.38, 76.0, 832, 'pt'],
    ['k5/j5', 1.88, 69.3, 661, 'pt'],
    ['k8/j3', 1.36, 75.6, 566, 'pt'],
    ['k8/j5（旧正式）', 1.76, 68.9, 450, 'pt'],
    ['k10/j5', 1.72, 68.4, 358, 'pt'],
    ['k15/j5', 1.36, 63.1, 141, 'pt'],
    ['金字塔2单位', 1.72, 67.7, 617, 'pt'],
    ['金字塔3单位', 1.65, 66.8, 666, 'pt'],
    ['仅首T k8', 2.16, 71.8, 262, 'pt'],
    ['仅首T k3', 1.71, 70.1, 348, 'pt'],
    ['倒T u8/v3', -1.03, 70.6, 551, 'dt'],
    ['倒T u8/v5', -1.46, 62.0, 439, 'dt'],
    ['倒T u12/v3', -1.47, 65.1, 367, 'dt'],
    ['倒T u12/v5', -1.68, 57.0, 305, 'dt'],
    ['倒T u20/v3', -0.40, 67.9, 190, 'dt'],
    ['倒T u20/v5', -0.99, 59.6, 161, 'dt'],
    ['双向 k8+u12', 0.11, 62.6, 649, 'bi'],
    ['双向 k5+u20', 1.28, 67.7, 727, 'bi']
  ];
  function mkSeries(cat) {
    return variants.filter(function (v) { return v[4] === cat; }).map(function (v) {
      return {
        value: [v[1], v[2]],
        name: v[0],
        rounds: v[3],
        isStar: !!v[5],
        symbolSize: v[5] ? 46 : Math.max(13, Math.sqrt(v[3]) * 1.1),
        itemStyle: v[5]
          ? { color: accent, borderColor: ink, borderWidth: 2.5 }
          : { color: cat === 'pt' ? accent + '8C' : cat === 'dt' ? accent2 + '8C' : muted + '8C' },
        label: {
          show: v[5] || v[3] > 600,
          color: v[5] ? ink : muted,
          fontSize: v[5] ? 12 : 10,
          fontWeight: v[5] ? 700 : 400,
          position: 'top',
          fontFamily: "'JetBrainsMono', 'PingFang SC', monospace",
          formatter: v[0]
        }
      };
    });
  }
  var chart2 = echarts.init(document.getElementById('chart-frontier'), null, { renderer: 'svg' });
  chart2.setOption({
    animation: false,
    grid: { left: 54, right: 26, top: 40, bottom: 52 },
    tooltip: {
      trigger: 'item',
      appendToBody: true,
      backgroundColor: bg2,
      borderColor: rule,
      textStyle: { color: ink, fontSize: 12 },
      formatter: function (p) {
        return p.data.name + '<br/>单轮净收益 ' + p.data.value[0].toFixed(2) + '% · 胜率 ' + p.data.value[1].toFixed(1) + '%<br/>轮次 ' + p.data.rounds;
      }
    },
    xAxis: {
      type: 'value',
      name: '单轮净收益 %',
      nameTextStyle: baseText,
      min: -2, max: 2.6,
      axisLabel: baseText,
      splitLine: { lineStyle: { color: rule, type: 'dashed' } }
    },
    yAxis: {
      type: 'value',
      name: '单轮胜率 %',
      nameTextStyle: baseText,
      min: 52, max: 82,
      axisLabel: baseText,
      splitLine: { lineStyle: { color: rule, type: 'dashed' } }
    },
    series: [
      {
        name: '正T 家族', type: 'scatter',
        data: mkSeries('pt'),
        labelLayout: { hideOverlap: true },
        markLine: {
          silent: true, symbol: 'none',
          lineStyle: { color: muted, type: 'dashed', width: 1.5 },
          label: { color: muted, fontSize: 11, fontFamily: "'PingFang SC', sans-serif", formatter: '单轮盈亏平衡' },
          data: [{ xAxis: 0 }]
        }
      },
      { name: '倒T 家族（已证伪）', type: 'scatter', data: mkSeries('dt'), labelLayout: { hideOverlap: true } },
      { name: '双向组合', type: 'scatter', data: mkSeries('bi'), labelLayout: { hideOverlap: true } }
    ]
  });

  /* ===== 图 3 · 整笔胜率：三口径 × 三段 ===== */
  var chart3 = echarts.init(document.getElementById('chart-trade-wr'), null, { renderer: 'svg' });
  chart3.setOption({
    animation: false,
    grid: { left: 52, right: 24, top: 64, bottom: 44 },
    legend: { top: 6, left: 4, itemWidth: 14, itemHeight: 9, textStyle: baseText },
    tooltip: Object.assign({}, tipCfg, { valueFormatter: function (v) { return v + '%'; } }),
    xAxis: {
      type: 'category',
      data: ['全期（354 笔）', 'OOS（265 笔）', 'IS（89 笔）'],
      axisLine: axisLine(),
      axisTick: { show: false },
      axisLabel: { color: ink, fontSize: 12, interval: 0, fontFamily: "'PingFang SC', sans-serif" }
    },
    yAxis: {
      type: 'value',
      min: 25, max: 65,
      name: '整笔胜率 %',
      nameTextStyle: baseText,
      axisLabel: baseText,
      splitLine: { lineStyle: { color: rule, type: 'dashed' } }
    },
    series: [
      {
        name: '无T 基线', type: 'bar', barWidth: '21%',
        data: [45.8, 49.4, 34.8],
        itemStyle: { color: muted + '80', borderRadius: [3, 3, 0, 0] },
        label: { show: true, position: 'top', color: muted, fontSize: 10.5, fontFamily: "'JetBrainsMono', monospace" }
      },
      {
        name: '含T · tMean×1.0（历史）', type: 'bar', barWidth: '21%',
        data: [53, 55, 47],
        itemStyle: { color: accent + '45', borderRadius: [3, 3, 0, 0] },
        label: { show: true, position: 'top', color: muted, fontSize: 10.5, fontFamily: "'JetBrainsMono', monospace" }
      },
      {
        name: '含T · w=0.5（现实）', type: 'bar', barWidth: '21%',
        data: [53, 55, 48],
        itemStyle: { color: accent + '99', borderRadius: [3, 3, 0, 0] },
        label: { show: true, position: 'top', color: ink, fontSize: 10.5, fontFamily: "'JetBrainsMono', monospace" }
      },
      {
        name: '含T · w=1（正式）', type: 'bar', barWidth: '21%',
        data: [55, 57, 48],
        itemStyle: { color: accent, borderRadius: [3, 3, 0, 0] },
        label: { show: true, position: 'top', color: ink, fontSize: 11, fontWeight: 700, fontFamily: "'JetBrainsMono', monospace" }
      }
    ]
  });

  window.addEventListener('resize', function () {
    chart1.resize(); chart2.resize(); chart3.resize();
  });
})();
