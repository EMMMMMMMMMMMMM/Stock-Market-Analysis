"""独立研究入口。python3 -m backtest.yeren_replay.phase2.run --out 新批次"""
import argparse
import hashlib
import json
import platform
from pathlib import Path
from .account import STOPS, simulate
from .market import load_market
from .comparison import prepare, queue_for, run_group, bh
from .manifest_io import write_manifest

ROOT = Path(__file__).resolve().parents[3]
STD = ROOT / 'backtest/data_seasonal_activation/ds_20261128_v2/standardized'
MIN = ROOT / 'backtest/data_seasonal_activation/s12_minutes_v1'


def save(out, name, obj):
    with (out / (name + '.json')).open('x', encoding='utf8') as f:
        json.dump(obj, f, ensure_ascii=False, allow_nan=False, separators=(',', ':'))


def seasonal(g, d):
    month = int(d[5:7])
    return 4 <= month <= 8 if g == 'E' else 7 <= month <= 12


def digest(obj):
    return hashlib.sha256(json.dumps(obj, sort_keys=True).encode()).hexdigest()


def prefix(m, cut):
    """覆盖全年与季节窗口、两行业与双止损的前缀指纹对比。"""
    out = {}
    for g in ('E', 'C'):
        feats = [(d, v) for (group, d), v in sorted(m.features.items()) if group == g and d <= cut]
        ops = m.signals[g]
        season_ops = [op for op in ops if seasonal(g, op.date)]
        out[g] = [digest(feats), digest([op for op in ops if op.date <= cut])]
        for label, cur_ops in (('annual', ops), ('season', season_ops)):
            prep = prepare(m, cur_ops)
            for mode in STOPS:
                for seed in (None, 0):
                    result = simulate(m, m.days, queue_for(prep, seed), mode, detail=True)
                    out[g].extend(
                        digest([r for r in result[k] if r[i] <= cut])
                        for k, i in [('nav', 0), ('ledger', 0), ('trades', 1)]
                    )
    return out


def run(args):
    m = load_market(args.std)
    save(args.out, 'inputs', m.manifest)
    audits = {}
    for cut in ('2023-06-30', '2025-08-29'):
        expected = prefix(m, cut)
        variants = [
            ('delete', load_market(args.std, cut)),
            ('mutate_price', load_market(args.std, perturb_after=cut)),
            ('mutate_status', load_market(args.std, perturb_status_after=cut)),
        ]
        for name, other in variants:
            got = prefix(other, cut)
            if expected != got:
                raise AssertionError((cut, name, '前缀变化'))
            audits[f'{cut}|{name}'] = got
        del variants
    save(args.out, 'prefix', audits)

    ps = {}
    for g in ('E', 'C'):
        save(args.out, 'opportunities_' + g, m.signals[g])
        for mode in STOPS:
            for window in ('annual', 'season'):
                key = '_'.join((g, mode, window))
                ops = [o for o in m.signals[g] if window == 'annual' or seasonal(g, o.date)]
                r = run_group(m, ops, mode, g)
                save(args.out, key, r)
                ps[key] = r['events']['p']
                print(key, r['base']['n'], flush=True)

    from .daily_waves import waves
    from .intraday import intraday
    from .audit import attribution, family_checks, m01_r2_reconciliation, m07a_queue_audit

    attribution(m, args.std, args.out)
    tags = waves(args.std, args.out)
    ps.update(intraday(m, args.std, args.minute, args.out, tags))
    m01_r2_reconciliation(args.std, args.minute, args.out)
    m07a_queue_audit(args.out)
    family_checks(args.out, ps, bh(ps))
    write_manifest(args.out, args.std, args.minute, run_args={'cutoff': '2026-11-26'})


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--std', type=Path, default=STD)
    p.add_argument('--minute', type=Path, default=MIN)
    p.add_argument('--out', type=Path, required=True)
    args = p.parse_args()
    dest = args.out.resolve()
    if any(x.resolve() == dest or x.resolve() in dest.parents for x in (args.std, args.minute)):
        p.error('输出不可位于输入目录')
    dest.mkdir(parents=True, exist_ok=False)
    try:
        save(dest, 'protocol', dict(
            stops=STOPS,
            primary='完整配对事件净收益差；收益单位百分点',
            family='M11b 2行业×2止损×2窗口，加M01三支、M07两支、M04指数，共14项BH',
            minimum_effect=None,
            python=platform.python_version(),
            seed_start=20261202,
            execution='10万元单仓98%预算、100股整手、5元最低佣金、双边千一滑点、按日印花税、同刻现金不可复用；原持股/待到账红股/应收股息分账',
            cost_disclosure='冻结基线含万三佣金(最低5元)+千一滑点+按日印花税；过户费与差别化红利税因缺逐笔持有期与税率字段单列披露',
            code={f.name: hashlib.sha256(f.read_bytes()).hexdigest() for f in sorted(Path(__file__).parent.glob('*.py'))},
        ))
        run(args)
    except BaseException as exc:
        save(dest, 'failure', {'error': repr(exc)})
        raise


if __name__ == '__main__':
    main()
