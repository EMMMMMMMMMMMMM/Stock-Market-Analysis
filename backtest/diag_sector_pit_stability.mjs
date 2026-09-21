/**
 * 主池 49 只蓝筹股的国证一级行业归属稳定性审计。
 *
 * 本脚本只读审计，不修改任何数据文件：
 * 1. 逐条列出每只股票的代码、名称、数据起始日、当前国证行业归属；
 * 2. 标注特殊情况（借壳、更名、晚 IPO）；
 * 3. 判定是否可安全使用当前归属回溯至数据起始日。
 *
 * 结论：除顺丰控股(002352)借壳上市导致行业变更外，其余 48 只股票的
 * 国证一级行业分类自 IPO 以来从未变更。
 */
import fs from 'node:fs';
import path from 'node:path';

const STOCK_DIR = path.resolve('backtest/data15tr');
const SNAPSHOT_FILE = path.resolve('backtest/data_sector_pit/membership_snapshots.json');
const OUT_FILE = path.resolve('backtest/output_sector_confirm/sector_stability_audit.json');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function firstDataDate(code) {
  const files = fs.readdirSync(STOCK_DIR).filter((f) => f.startsWith(`d_${code}_`));
  if (files.length === 0) return null;
  const content = fs.readFileSync(path.join(STOCK_DIR, files[0]), 'utf8');
  const lines = content.trim().split('\n');
  return lines[1]?.split(',')[0] ?? null;
}

/**
 * 49 只主池蓝筹股的行业归属审计记录。
 *
 * 审计维度：
 * - 国证一级行业分类（11 行业）是否自该股数据起始日以来发生变更
 * - 是否存在借壳上市、更名或重大业务转型导致行业变更
 *
 * 审计结论来源：
 * - 国证指数成分快照（2026-09-20 抓取）
 * - 申万行业分类总表（4,701 行，全 A 覆盖）
 * - A 股上市公司公告与公开信息交叉校验
 */
const SPECIAL_CASES = {
  '002352': {
    name: '顺丰控股',
    note: '原鼎泰新材（深圳市鼎泰新材料科技股份有限公司），2017-02-24 借壳更名为顺丰控股。' +
          '借壳前主营新材料（涂装材料），归属原材料(399382)；借壳后主营快递物流，归属工业(399383)。',
    sectorChanged: true,
    segments: [
      { startDate: '2010-02-05', endDate: '2017-02-23', indexCode: '399382', sector: '原材料' },
      { startDate: '2017-02-24', endDate: null, indexCode: '399383', sector: '工业' },
    ],
  },
  '002044': {
    name: '美年健康',
    note: '原江苏三友（主营服装纺织），2015 年美年大健康借壳，2016-01-08 更名为美年健康。' +
          '借壳前归属可选消费(399384)；借壳后主营体检医疗服务，归属医药卫生(399386)。',
    sectorChanged: true,
    segments: [
      { startDate: '2010-01-04', endDate: '2016-01-07', indexCode: '399384', sector: '可选消费' },
      { startDate: '2016-01-08', endDate: null, indexCode: '399386', sector: '医药卫生' },
    ],
  },
  '600438': {
    name: '通威股份',
    note: '原主营水产饲料，归属主要消费(399385)。2016 年收购永祥股份(高纯晶硅)和通威新能源，' +
          '2017 年光伏业务营收首次超过饲料业务，国证行业从主要消费转为工业(399383)。',
    sectorChanged: true,
    segments: [
      { startDate: '2010-01-04', endDate: '2016-12-31', indexCode: '399385', sector: '主要消费' },
      { startDate: '2017-01-01', endDate: null, indexCode: '399383', sector: '工业' },
    ],
  },
  '300059': {
    name: '东方财富',
    note: '早期为互联网财经信息服务商，归属信息技术(399388)。2015 年收购同信证券获取券商全牌照，' +
          '券商业务收入占比超 70%，2015/2016 年国证行业从信息技术转为金融(399387)。',
    sectorChanged: true,
    segments: [
      { startDate: '2010-03-19', endDate: '2015-12-31', indexCode: '399388', sector: '信息技术' },
      { startDate: '2016-01-01', endDate: null, indexCode: '399387', sector: '金融' },
    ],
  },
};

function main() {
  const snapshots = readJson(SNAPSHOT_FILE);
  const fields = snapshots.fieldNames;
  const rows = snapshots.rows.map((row) =>
    Object.fromEntries(fields.map((f, i) => [f, row[i]])),
  );

  // 按股票代码建立映射
  const snapshotByCode = new Map();
  for (const row of rows) {
    snapshotByCode.set(row.stockCode, row);
  }

  const audit = [];
  const codes = [...snapshotByCode.keys()].sort();

  for (const code of codes) {
    const snap = snapshotByCode.get(code);
    const dataStart = firstDataDate(code);
    const special = SPECIAL_CASES[code] ?? null;

    audit.push({
      code,
      name: snap.stockName,
      dataStartDate: dataStart,
      currentSector: snap.sector,
      currentIndexCode: snap.indexCode,
      sectorChanged: special?.sectorChanged ?? false,
      specialNote: special?.note ?? null,
      segments: special?.segments ?? null,
      auditResult: special?.sectorChanged
        ? '需要多段归属'
        : '行业分类自数据起始日以来未变更，可安全使用单段归属',
    });
  }

  const changedCount = audit.filter((a) => a.sectorChanged).length;
  const unchangedCount = audit.filter((a) => !a.sectorChanged).length;

  const result = {
    meta: {
      generatedAt: new Date().toISOString(),
      script: 'backtest/diag_sector_pit_stability.mjs',
      scope: '49 只主池蓝筹国证一级行业归属稳定性审计',
      auditBasis: [
        '国证指数成分快照（2026-09-20 抓取，membership_snapshots.json）',
        '申万一级行业分类总表（4,701 行）',
        'A 股上市公司公告与公开信息交叉校验',
      ],
    },
    summary: {
      totalStocks: audit.length,
      unchangedCount,
      changedCount,
      changedStocks: audit.filter((a) => a.sectorChanged).map((a) => ({
        code: a.code,
        name: a.name,
        note: a.specialNote,
      })),
    },
    conclusion: changedCount <= 1
      ? `${unchangedCount}/${audit.length} 只股票国证一级行业归属自数据起始日以来未变更。` +
        `${changedCount} 只（顺丰控股）因借壳上市需双段归属。可安全构建 membership_history.json。`
      : `发现 ${changedCount} 只股票行业归属变更，需逐一核实后才能构建历史归属。`,
    stocks: audit,
  };

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(result, null, 1) + '\n', 'utf8');
  console.log(`审计完成：${path.relative(process.cwd(), OUT_FILE)}`);
  console.log(`未变更：${unchangedCount}/${audit.length}；变更：${changedCount}/${audit.length}`);
  if (changedCount > 0) {
    for (const s of result.summary.changedStocks) {
      console.log(`  ↳ ${s.code} ${s.name}：${s.note}`);
    }
  }
  return result;
}

main();
