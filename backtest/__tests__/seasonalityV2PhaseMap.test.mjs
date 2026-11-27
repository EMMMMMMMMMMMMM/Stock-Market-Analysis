/** 季节位置探索：日历固定、前缀隔离和相关样本分母。 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

function run(source) {
  return JSON.parse(execFileSync('python3', ['-c',
    `import sys,json\nsys.path.insert(0,sys.argv[1])\n${source}`, path.resolve('scripts')],
  { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } }));
}

describe('季节位置离线探索', () => {
  it('月首与节前第20交易日固定，缺日历及负越界返回未知', () => {
    const v = run(`
from diag_seasonality_v2_phase_map import entry_index
cal=[f'2020-{m:02d}-{d:02d}' for m in (4,5,6) for d in range(1,21)]
hs=[{'year':'2020','holiday':'五一','last_trading_day':'2020-04-20'}]
print(json.dumps([entry_index(cal,2020,'M05',0,hs),entry_index(cal,2020,'M05',5,hs),
entry_index(cal,2020,'五一',5,hs),entry_index(cal,2020,'五一',-10,hs),entry_index(cal,2020,'M07',0,hs)]))
`);
    expect(v).toEqual([20, 25, 5, null, null]);
  });

  it('未来暴涨和缺买日均不改变事前状态；缺信号报价不偷换日期', () => {
    const v = run(`
from diag_seasonality_v2_phase_map import pre_state
from seasonality_v2.s1_seasonality_map import _calc_window_return
cal=[f'2020-05-{d:02d}' for d in range(1,31)]
bars={d:{'open':10.,'close':10.} for d in cal}
s1=pre_state(bars,sorted(bars),cal,20,{})
bars[cal[25]]['close']=10000
s2=pre_state(bars,sorted(bars),cal,20,{})
del bars[cal[20]]
s3=pre_state(bars,sorted(bars),cal,20,{})
r=_calc_window_return(bars,cal,20,5)
del bars[cal[19]]
print(json.dumps({'same':s1==s2==s3,'ret':r,'missing':pre_state(bars,sorted(bars),cal,20,{})}))
`);
    expect(v.same).toBe(true);
    expect(v.ret).toBe(null);
    expect(v.missing).toBe(null);
  });

  it('股票多的年份不能冒充更多独立年份，空样本不能变零收益', () => {
    const v = run(`
from diag_seasonality_v2_phase_map import summarize
rows=[{'year':2020,'code':str(i),'v':10} for i in range(9)]+[{'year':2021,'code':'0','v':-10}]
print(json.dumps({'full':summarize(rows,'v'),'empty':summarize([],'v')}))
`);
    expect(v.full.mean).toBe(8);
    expect(v.full.year_equal_mean).toBe(0);
    expect(v.full.yearN).toBe(2);
    expect(v.full.loyo_min).toBe(-10);
    expect(v.empty.mean).toBe(null);
  });
});
