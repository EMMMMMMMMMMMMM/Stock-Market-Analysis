/* ==========================================================
 * api.js · 接口层（模拟异步接口，统一延迟 200ms）
 * 页面一律调用本层取数，禁止直接读取 window.MOCK
 * 后续接入真实行情接口时，仅需替换本文件实现
 * ========================================================== */

(function () {
  'use strict';

  // 模拟网络延迟
  function delay(data) {
    return new Promise(function (resolve) {
      setTimeout(function () { resolve(JSON.parse(JSON.stringify(data))); }, 200);
    });
  }

  var api = {

    /* 今日看板：隔夜数据汇总 */
    getOvernight: function () { return delay(MOCK.overnight); },

    /* 自选股列表 */
    getWatchlist: function () { return delay(MOCK.watchlist); },

    /* 添加自选（本地生效，不持久化） */
    addWatchItem: function (item) {
      MOCK.watchlist.stocks.unshift(Object.assign({ group: '观察仓', signal: '无' }, item));
      return delay({ ok: true });
    },

    /* 预警中心：统计 / 规则 / 触发记录 */
    getAlertStats: function () { return delay(MOCK.alerts.stats); },
    getAlertRules: function () { return delay(MOCK.alerts.rules); },
    getAlertTriggers: function () { return delay(MOCK.alerts.triggers); },

    /* 预警规则开关切换（本地生效） */
    toggleRule: function (id) {
      MOCK.alerts.rules.forEach(function (r) {
        if (r.id === id) r.enabled = !r.enabled;
      });
      return delay({ ok: true });
    },

    /* 新增预警规则（本地生效） */
    addRule: function (data) {
      MOCK.alerts.rules.unshift(Object.assign({
        id: 'r' + Date.now(), enabled: true, triggeredToday: 0
      }, data));
      MOCK.alerts.stats.activeRules += 1;
      MOCK.alerts.stats.totalRules += 1;
      return delay({ ok: true });
    },

    /* 标记触发记录已读（本地生效） */
    markTriggerRead: function (id) {
      MOCK.alerts.triggers.forEach(function (t) {
        if (t.id === id) t.read = true;
      });
      MOCK.alerts.stats.unread = MOCK.alerts.triggers.filter(function (t) { return !t.read; }).length;
      return delay({ ok: true });
    },

    /* 个股详情：按代码取档案，未收录代码复用默认档案并改名 */
    getStock: function (code) {
      var p = MOCK._profiles[code];
      var data = JSON.parse(JSON.stringify(MOCK.stock));
      if (p) {
        data.profile.code = p.code;
        data.profile.name = p.name;
        data.profile.market = p.market;
        if (p.kline) {
          data.kline = JSON.parse(JSON.stringify(p.kline));
          var lb = p.kline[p.kline.length - 1];
          var pb = p.kline[p.kline.length - 2];
          data.profile.price = lb.close;
          data.profile.change = +(((lb.close - pb.close) / pb.close) * 100).toFixed(2);
          data.profile.changeAmt = +(lb.close - pb.close).toFixed(2);
          data.profile.open = lb.open;
          data.profile.high = lb.high;
          data.profile.low = lb.low;
          data.profile.preClose = pb.close;
          // 信号价格同步为该 K 线序列对应位置收盘价
          data.signals.forEach(function (s) { s.price = p.kline[s.idx].close; s.date = p.kline[s.idx].date; });
        }
      }
      return new Promise(function (resolve) { setTimeout(function () { resolve(data); }, 200); });
    }
  };

  window.api = api;
})();
