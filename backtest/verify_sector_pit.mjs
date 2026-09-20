import assert from 'node:assert/strict';
import test from 'node:test';
import { encodedSize, MAX_JSON_BYTES, mergeMembershipRows, normalizeIndexRows } from './fetch_sector_pit.mjs';

test('指数行情按日期去重、升序并过滤无效收盘价', () => {
  const rows = normalizeIndexRows({ data: { data: [
    ['2026-09-02', null, null, null, null, 102],
    ['2026-09-01', null, null, null, null, 100],
    ['2026-09-02', null, null, null, null, 103],
    ['坏日期', null, null, null, null, 1],
  ] } });
  assert.deepEqual(rows, [['2026-09-01', 100], ['2026-09-02', 103]]);
});

test('成分快照幂等合并但不跨日期覆盖', () => {
  const oldRows = [['2026-09-20', '2026-08-31', '399381', '能源', '601088', '中国神华', 15]];
  const newRows = [
    ['2026-09-20', '2026-08-31', '399381', '能源', '601088', '中国神华', 16],
    ['2026-09-30', '2026-09-30', '399381', '能源', '601088', '中国神华', 14],
  ];
  const merged = mergeMembershipRows(oldRows, newRows);
  assert.equal(merged.length, 2);
  assert.equal(merged[0][6], 16);
  assert.equal(merged[1][0], '2026-09-30');
});

test('紧凑行情样例低于单文件体积红线', () => {
  const payload = { meta: {}, fieldNames: ['date', 'close'], rows: Array.from({ length: 5000 }, (_, i) => [`2020-01-${String((i % 28) + 1).padStart(2, '0')}`, i]) };
  assert.ok(encodedSize(payload) < MAX_JSON_BYTES);
});
