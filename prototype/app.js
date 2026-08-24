/* ==========================================================
 * app.js · 公共工具：顶栏时钟 / 市场状态 / 格式化 / 迷你趋势线 / Toast
 * ========================================================== */

(function () {
  'use strict';

  /* ---------- 顶栏时钟与 A 股市场状态（自动渲染） ---------- */
  function tickClock() {
    var el = document.getElementById('clock');
    if (!el) return;
    var now = new Date();
    var pad = function (n) { return String(n).padStart(2, '0'); };
    el.textContent = pad(now.getHours()) + ':' + pad(now.getMinutes()) + ':' + pad(now.getSeconds());
  }
  tickClock();
  setInterval(tickClock, 1000);

  function renderMarketStatus() {
    var el = document.getElementById('market-status');
    if (!el) return;
    var now = new Date();
    var day = now.getDay();
    var mins = now.getHours() * 60 + now.getMinutes();
    var text, cls;
    if (day === 0 || day === 6) { text = '休市'; cls = 'closed'; }
    else if (mins >= 570 && mins < 690) { text = '交易中'; cls = 'live'; }        // 09:30-11:30
    else if (mins >= 690 && mins < 780) { text = '午间休市'; cls = 'paused'; }    // 11:30-13:00
    else if (mins >= 780 && mins < 900) { text = '交易中'; cls = 'live'; }        // 13:00-15:00
    else { text = '已收盘'; cls = 'closed'; }
    el.textContent = text;
    el.className = 'market-status ' + cls;
  }
  renderMarketStatus();
  setInterval(renderMarketStatus, 30000);

  /* ---------- 数字格式化 ---------- */
  var fmt = {
    // 千分位，digits 为小数位
    num: function (v, digits) {
      if (v === null || v === undefined || isNaN(v)) return '--';
      return Number(v).toLocaleString('zh-CN', {
        minimumFractionDigits: digits || 0,
        maximumFractionDigits: digits || 0
      });
    },
    // 带符号百分比，如 +1.86%
    pct: function (v) {
      if (v === null || v === undefined || isNaN(v)) return '--';
      return (v > 0 ? '+' : '') + v.toFixed(2) + '%';
    },
    // 带符号数值
    signed: function (v, digits) {
      if (v === null || v === undefined || isNaN(v)) return '--';
      return (v > 0 ? '+' : '') + Number(v).toFixed(digits === undefined ? 2 : digits);
    },
    // 按 v 正负给元素自动加 up/down 类（红涨绿跌）
    signColor: function (el, v) {
      if (!el) return;
      el.classList.remove('up', 'down');
      if (v > 0) el.classList.add('up');
      else if (v < 0) el.classList.add('down');
    }
  };

  /* ---------- 迷你趋势线（返回内联 SVG 字符串） ---------- */
  function sparkline(values, color, w, h) {
    w = w || 90; h = h || 26;
    if (!values || values.length < 2) return '';
    var min = Math.min.apply(null, values);
    var max = Math.max.apply(null, values);
    var range = max - min || 1;
    var step = (w - 4) / (values.length - 1);
    var pts = values.map(function (v, i) {
      var x = 2 + i * step;
      var y = h - 3 - ((v - min) / range) * (h - 6);
      return x.toFixed(1) + ',' + y.toFixed(1);
    });
    // 终点小圆点
    var lastX = pts[pts.length - 1].split(',')[0];
    var lastY = pts[pts.length - 1].split(',')[1];
    return '<svg width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '">' +
      '<polyline points="' + pts.join(' ') + '" fill="none" stroke="' + color + '" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>' +
      '<circle cx="' + lastX + '" cy="' + lastY + '" r="2" fill="' + color + '"/></svg>';
  }

  /* ---------- Toast 轻提示 ---------- */
  function showToast(msg, type) {
    var wrap = document.createElement('div');
    wrap.className = 'toast ' + (type || '');
    wrap.textContent = msg;
    document.body.appendChild(wrap);
    setTimeout(function () {
      wrap.classList.add('fade-out');
      setTimeout(function () { wrap.remove(); }, 260);
    }, 2400);
  }

  window.fmt = fmt;
  window.sparkline = sparkline;
  window.showToast = showToast;
})();
