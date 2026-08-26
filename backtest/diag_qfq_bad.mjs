import fs from 'node:fs';
import path from 'node:path';

const DIR_EM5 = path.resolve('backtest/data');
for (const code of ['600066', '601088', '000651', '300760']) {
  const file = fs.readdirSync(DIR_EM5).find((x) => x.startsWith(`d_${code}_`) && x.endsWith('_日K_前复权.csv'));
  if (!file) { console.log(code, '无文件'); continue; }
  const lines = fs.readFileSync(path.join(DIR_EM5, file), 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  let neg = 0, bigGap = [];
  let prev = null;
  for (let i = 1; i < lines.length; i++) {
    const p = lines[i].split(',');
    const c = +p[4], d = p[0];
    if (c <= 0) neg++;
    if (prev != null && Math.abs(c / prev - 1) > 0.12) bigGap.push(`${d} ${(c / prev - 1) * 100 > 0 ? '+' : ''}${((c / prev - 1) * 100).toFixed(1)}%`);
    prev = c;
  }
  console.log(`${code} ${file}: ${lines.length - 1}根 负价${neg}个 超12%隔夜${bigGap.length}个 ${bigGap.slice(0, 6).join(' ')}`);
}
