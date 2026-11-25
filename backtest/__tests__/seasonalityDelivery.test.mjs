/** 季节交付包隔离验源与探索窗口的定向回归；不导入服务、不访问网络。 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const roots = [];
const scripts = path.resolve('scripts');
function python(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seasonality-test-'));
  roots.push(root);
  return execFileSync('python3', ['-c', `import sys, json\nsys.path.insert(0, sys.argv[1])\n${source}`, scripts, root], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', DATA_DIR: root, QUANT_DB_PATH: path.join(root, 'unused.db') },
  }).trim();
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const fixture = `
from pathlib import Path
import zipfile, hashlib
from verify_seasonality_delivery import extract, verify
root = Path(sys.argv[2])
data = b'{"source":"fixture"}'
manifest = json.dumps({'file_count':1,'files':[{'file':'data.json','bytes':len(data),'sha256':hashlib.sha256(data).hexdigest()}]}).encode()
def make(name, extra=None, bad=False):
    p = root / name
    with zipfile.ZipFile(p, 'w') as z:
        z.writestr('manifest.json', manifest)
        z.writestr('data.json', b'bad' if bad else data)
        if extra: z.writestr(extra, b'escape')
    return p
`;

describe('季节交付包', () => {
  it('安全解压、验源并拒绝覆盖已有输入', () => {
    const result = JSON.parse(python(`${fixture}
dest = root / 'delivery'
result = extract(make('full.zip'), make('core.zip'), dest)
try:
    extract(root/'full.zip', root/'core.zip', dest)
    raise AssertionError('未拒绝覆盖')
except ValueError: pass
print(json.dumps(result))`));
    expect(result.status).toBe('VERIFIED');
    expect(result.file_count).toBe(4);
  });

  it.each(['../escape.json', '/tmp/escape.json', '..\\escape.json'])('阻断危险路径 %s', (entry) => {
    const result = python(`${fixture}
try:
    extract(make('full.zip', ${JSON.stringify(entry)}), make('core.zip'), root/'delivery')
    raise AssertionError('危险路径被放行')
except ValueError:
    assert not (root/'delivery').exists()
print('BLOCKED')`);
    expect(result).toBe('BLOCKED');
  });

  it('拒绝压缩包内哈希错误，失败时不发布输入目录', () => {
    expect(python(`${fixture}
try:
    extract(make('full.zip', bad=True), make('core.zip'), root/'delivery')
    raise AssertionError('错误哈希被放行')
except ValueError: pass
assert not (root/'delivery').exists()
print('BLOCKED')`)).toBe('BLOCKED');
  });

  it.each(['tamper', 'extra'])('验源阻断解压后的变动 %s', (mode) => {
    expect(python(`${fixture}
dest = root/'delivery'
extract(make('full.zip'), make('core.zip'), dest)
target = dest/'full'/('data.json' if '${mode}' == 'tamper' else 'extra.json')
target.write_text('changed')
try:
    verify(dest)
    raise AssertionError('输入改变后仍放行')
except ValueError: pass
print('BLOCKED')`)).toBe('BLOCKED');
  });
});

describe('交易日价格窗口', () => {
  const setup = `
from research_seasonality_baseline import price_window
cal = ['2026-06-01','2026-06-02','2026-06-03','2026-06-04','2026-06-05','2026-06-08']
bars = {d:{'open':10.,'close':15.,'low':8.} for d in cal}
bench = {d:{'open':10.,'close':10.} for d in cal}
`;
  it('买入日为第1日，第5日退出，保留持仓路径风险', () => {
    const r = JSON.parse(python(`${setup}\nprint(json.dumps(price_window(bars, cal, bench, cal[0], 5)))`));
    expect(r.exit_date).toBe('2026-06-05');
    expect(r.adjusted_price_return_pct).toBe(50);
    expect(r.max_adverse_price_pct).toBe(-20);
    expect(r.execution_verified).toBe(false);
  });
  it('缺少中间交易日不得跳过并压缩持有期', () => {
    const r = JSON.parse(python(`${setup}\ndel bars[cal[2]]\nprint(json.dumps(price_window(bars, cal, bench, cal[0], 5)))`));
    expect(r.status).toBe('MISSING_BARS');
    expect(r.missing_dates).toEqual(['2026-06-03']);
  });
  it('未走完的窗口标记尚未到期', () => {
    const r = JSON.parse(python(`${setup}\nprint(json.dumps(price_window(bars, cal, bench, cal[-1], 5)))`));
    expect(r.status).toBe('RIGHT_CENSORED');
  });
});
