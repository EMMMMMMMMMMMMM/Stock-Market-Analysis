const definitions = {
  quotes: [['tencent', '腾讯行情'], ['eastmoney', '东方财富'], ['eastmoney-delay', '东方财富延迟行情']],
  funds: [['eastmoney-history', '东方财富历史资金'], ['eastmoney', '东方财富资金'], ['eastmoney-delay', '东方财富延迟资金'], ['sina', '新浪历史成交分布']],
};

/** 健康状态仅在本次服务内存中维护，报价与资金的具体接口互不污染。 */
export function createSourceSession({ threshold = 3, now = Date.now } = {}) {
  const startedAt = new Date(now()).toISOString();
  let version = 0;
  const channels = Object.fromEntries(Object.entries(definitions).map(([key, rows]) => [key, {
    active: rows[0][0], providers: rows.map(([id, label]) => ({ id, label, failures: 0, isolated: false })),
  }]));
  const stateOf = (channel, id) => channels[channel]?.providers.find(p => p.id === id);
  return {
    snapshot() { return { startedAt, threshold, version, channels: structuredClone(channels) }; },
    candidates(channel, mode = 'auto') {
      const state = channels[channel];
      if (!state || mode !== 'auto' && !stateOf(channel, mode)) throw new Error('不支持此数据源');
      if (mode !== 'auto') return [mode];
      return [state.active, ...state.providers.map(p => p.id).filter(id => id !== state.active)].filter(id => !stateOf(channel, id).isolated);
    },
    async attempt(channel, id, load, mode = 'auto') {
      const provider = stateOf(channel, id);
      if (!provider) throw new Error('不支持此数据源');
      if (mode === 'auto' && provider.isolated) throw new Error('本次服务已隔离此接口');
      try {
        const value = await load();
        // 自动在途成功不解除已隔离接口；用户显式测试成功才解除隔离。
        if (!provider.isolated || mode !== 'auto') {
          if (provider.failures || provider.isolated) version++;
          provider.failures = 0; provider.isolated = false;
        }
        const state = channels[channel];
        if (mode === 'auto' && !provider.isolated && stateOf(channel, state.active).isolated) { state.active = id; version++; }
        return value;
      } catch (error) {
        if (error.name !== 'AbortError' && error.code !== 'UNSUPPORTED_SOURCE') {
          provider.failures++; version++;
          if (provider.failures >= threshold) provider.isolated = true;
        }
        throw error;
      }
    },
  };
}

export const sourceSession = createSourceSession();
