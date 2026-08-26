/**
 * TR vs 腾讯hfq 分歧定位：比值序列跳变日诊断
 * r(t) = TR(t)/hfq(t)，归一起点。跳变日 = |r(t)/r(t-1)-1|>1% 的交易日。
 * 每个跳变日对照：我们的分红事件（±10日）与 raw 价格隔夜变动，判定是漏事件/口径差/腾讯噪声。
 * 用法：node backtest/diag_tr_jump.mjs [股票代码...]  （无参 = 全部异常股）
 */
import fs from 'node:fs';
import path from 'node:path';

const DIR_TR = path.resolve('backtest/data15tr');
const DIR_HFQ = path.resolve('backtest/data15');
const DIR_RAW = path.resolve('backtest/data15raw');
const DIR_DIV = path.resolve('backtest/data15div');

function readClose(dir, file) {
  const lines = fs.readFileSync(path.join(dir, file), 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  const out = [];
  for (let i = 1; i < lines.length; i++) {
    const p = lines[i].split(',');
    if (p.length < 7) continue;
    out.push({ date: p[0], close: +p[4] });
  }
  return out;
}

const anomalies = process.argv.slice(2).length ? process.argv.slice(2) : null;
const files = fs.readdirSync(DIR_TR).filter((f) => /^d_\d{6}_.*_日K_总回报\.csv$/.test(f));
for (const f of files) {
  const m = f.match(/^d_(\d{6})_(.+)_日K_/);
  const [, code, name] = m;
  if (anomalies && !anomalies.includes(code)) continue;
  const tr = readClose(DIR_TR, f);
  const hfqFile = fs.readdirSync(DIR_HFQ).find((x) => x.startsWith(`d_${code}_`) && x.endsWith('_日K_后复权.csv'));
  const hfq = readClose(DIR_HFQ, hfqFile);
  const raw = JSON.parse(fs.readFileSync(path.join(DIR_RAW, `d_${code}_${name}_raw.json`), 'utf8'));
  const rawMap = new Map(raw.map((x) => [x[0], +x[2]]));
  const events = JSON.parse(fs.readFileSync(path.join(DIR_DIV, `${code}_${name}.json`), 'utf8'));
  const evDates = new Set(events.map((e) => e.date));

  const hfqMap = new Map(hfq.map((b) => [b.date, b.close]));
  const jumps = [];
  let prevR = null, prevDate = null;
  for (const b of tr) {
    const h = hfqMap.get(b.date);
    if (h == null) { continue; }
    const r = b.close / h;
    if (prevR != null) {
      const jump = r / prevR - 1;
      if (Math.abs(jump) > 0.01) jumps.push({ date: b.date, jump, rawRet: (rawMap.get(b.date) || 0) / (rawMap.get(prevDate) || 1) - 1 });
    }
    prevR = r; prevDate = b.date;
  }
  // 全期漂移（起点→终点的比值变化）与跳变贡献分解
  const firstR = tr.find((b) => hfqMap.get(b.date) != null);
  const lastR = tr.at(-1);
  const totalDrift = (lastR.close / hfqMap.get(lastR.date)) / (firstR.close / hfqMap.get(firstR.date)) - 1;
  const jumpSum = jumps.reduce((a, j) => a + j.jump, 0);
  const nearEvent = (d) => events.some((e) => Math.abs(new Date(e.date) - new Date(d)) / 86400000 <= 10);
  console.log(`\n${code} ${name}: 全期比值漂移 ${(totalDrift * 100).toFixed(1)}%  跳变${jumps.length}个(合计${(jumpSum * 100).toFixed(1)}%)`);
  for (const j of jumps.slice(0, 8)) {
    console.log(`  ${j.date} 跳变${(j.jump * 100).toFixed(1)}%  raw隔夜${(j.rawRet * 100).toFixed(1)}%  ${nearEvent(j.date) ? '有事件记录' : '无事件记录⚠'}`);
  }
  if (jumps.length > 8) console.log(`  ... 其余 ${jumps.length - 8} 个`);
}
