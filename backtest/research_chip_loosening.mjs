/**
 * 筹码松动代理预警研究脚本。
 *
 * 阶段 5A-2 只建立 CLI 入口、参数版本、输出 meta 与数据读取骨架：
 * - 只轻量扫描样本池目录和清单文件；
 * - 不生成事件明细；
 * - 不输出收益、胜率或裁定结论。
 *
 * 用法：
 *   node backtest/research_chip_loosening.mjs
 *   node backtest/research_chip_loosening.mjs --out-dir backtest/output_chip_loosening
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SCRIPT_VERSION = 'research-chip-loosening-skeleton-v2';
const DEFAULT_OUT_DIR = path.resolve('backtest/output_chip_loosening');
const CORE_FILE = path.resolve('app/src/core/chipLoosening.ts');
const DATASET_SPECS = [
  {
    id: 'mainAnchor49',
    role: '权威锚点池：复现既有 L3 基线，确认关闭档零漂移',
    path: 'backtest/data15tr',
    kind: 'csv-tr-daily',
    filePattern: /^d_\d{6}_.+_日K_总回报\.csv$/,
    limitation: '49 只主池样本少，不单独证明筹码规则；CSV 为历史存量只读，不新增。',
  },
  {
    id: 'csi500Pit',
    role: '中证500 PIT 全池：扩大事件和交易样本，按当时成员关系取样',
    path: 'backtest/data500pit',
    kind: 'json-pit-daily',
    filePattern: /^\d{6}\.json$/,
    requiredFiles: ['membership.json', 'industry_map.json', 'pool.json'],
    limitation: '成员关系 point-in-time；行业映射是当前快照，只能标注偏差画像。',
  },
  {
    id: 'techSector',
    role: '科技专项池：科技及子行业画像、跨池方向复核',
    path: 'backtest/data15tech',
    kind: 'json-sector-daily',
    filePattern: /^\d{6}\.json$/,
    requiredFiles: ['pool.json'],
    limitation: '2026 筛选日市值排序，含幸存者/赢家偏差。',
  },
  {
    id: 'bankSector',
    role: '银行专项池：银行四层画像',
    path: 'backtest/data15bank',
    kind: 'json-sector-daily',
    filePattern: /^\d{6}\.json$/,
    requiredFiles: ['pool.json'],
    limitation: '当前行业分类回填历史。',
  },
  {
    id: 'retailSector',
    role: '零售专项池：一般零售/专业连锁/电商/旅游零售画像',
    path: 'backtest/data15retail',
    kind: 'json-sector-daily',
    filePattern: /^\d{6}\.json$/,
    requiredFiles: ['pool.json'],
    limitation: '当前成分回填历史；缺可用日 K 的股票只登记，不补抓。',
  },
  {
    id: 'ensoEvents',
    role: 'ENSO 事件池：厄尔尼诺阶段独立切片',
    path: 'backtest/data15enso',
    kind: 'json-event-calendar',
    filePattern: /^roni\.json$/,
    requiredFiles: ['roni.json'],
    limitation: '跨行业事件切片，必须另报 eventN，不得伪装成行业板块。',
  },
];
const SPLIT = {
  development: ['2007-01-04', '2018-12-31'],
  validation: ['2019-01-01', '2023-06-30'],
  recentEvaluation: ['2023-07-01', '2026-09-10'],
};

function parseArgs(argv) {
  const args = { outDir: DEFAULT_OUT_DIR, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--out-dir') {
      const value = argv[++i];
      if (!value) throw new Error('--out-dir 需要跟输出目录');
      args.outDir = path.resolve(value);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return args;
}

function printHelp() {
  console.log([
    '用法：node backtest/research_chip_loosening.mjs [--out-dir DIR]',
    '',
    '当前阶段只写出 meta 与数据读取骨架，不生成事件或研究结论。',
  ].join('\n'));
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function readChipVersion(file) {
  const source = fs.readFileSync(file, 'utf8');
  const match = source.match(/export\s+const\s+CHIP_LOOSENING_VERSION\s*=\s*['"]([^'"]+)['"]/);
  if (!match) throw new Error(`未能从 ${file} 读取 CHIP_LOOSENING_VERSION`);
  return match[1];
}

function safeReadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return { __error: err.message };
  }
}

function compactManifestMeta(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const keep = [
    'description',
    'desc',
    'source',
    'sourceHash',
    'fetchDate',
    'fetchedAt',
    'screenDate',
    'memberVersion',
    'uniqueCodes',
    'intervalRecords',
    'bias',
    'counts',
  ];
  return Object.fromEntries(keep.filter((key) => key in meta).map((key) => [key, meta[key]]));
}

function summarizeJsonManifest(file) {
  if (!fs.existsSync(file)) return { exists: false };
  const parsed = safeReadJson(file);
  if (parsed.__error) return { exists: true, parseOk: false, error: parsed.__error };
  return {
    exists: true,
    parseOk: true,
    meta: compactManifestMeta(parsed.meta),
    stockN: Array.isArray(parsed.stocks) ? parsed.stocks.length : null,
    memberN: Array.isArray(parsed.members) ? parsed.members.length : null,
  };
}

function scanDataset(spec) {
  const dir = path.resolve(spec.path);
  const exists = fs.existsSync(dir);
  const files = exists ? fs.readdirSync(dir).sort() : [];
  const dataFiles = files.filter((file) => spec.filePattern.test(file));
  const required = Object.fromEntries((spec.requiredFiles ?? []).map((file) => {
    const full = path.join(dir, file);
    return [file, summarizeJsonManifest(full)];
  }));
  return {
    id: spec.id,
    role: spec.role,
    path: spec.path,
    kind: spec.kind,
    status: exists ? 'registered-not-connected' : 'missing',
    directoryExists: exists,
    dataFileCount: dataFiles.length,
    sampleFiles: dataFiles.slice(0, 3),
    required,
    limitation: spec.limitation,
    nextStep: exists
      ? '后续微任务接入解析函数、字段映射和去重规则后，才允许生成事件样本。'
      : '数据目录不存在，后续不得编造样本。',
  };
}

function buildSkeletonPayload(args) {
  const algorithmVersion = readChipVersion(CORE_FILE);
  const datasets = DATASET_SPECS.map(scanDataset);
  return {
    meta: {
      script: 'research_chip_loosening.mjs',
      scriptVersion: SCRIPT_VERSION,
      algorithmVersion,
      generatedAt: new Date().toISOString(),
      split: SPLIT,
      sourceFiles: {
        core: {
          path: path.relative(process.cwd(), CORE_FILE),
          sha256: sha256File(CORE_FILE),
        },
      },
      outputPolicy: {
        directory: path.relative(process.cwd(), args.outDir),
        format: 'json',
        maxFileSizeBytes: 2 * 1024 * 1024,
        csvAllowed: false,
      },
    },
    status: {
      stage: '5A-2',
      state: 'skeleton-only',
      message: '研究入口、meta 与数据读取骨架已创建；当前只登记样本池可用性，不解析行情、不生成事件或研究指标。',
      dataReadersConnected: false,
      dataReadersRegistered: true,
      fakeResultsAllowed: false,
    },
    datasets,
    outputsPlanned: ['summary.json', 'by_sector.json', 'events_*.json'],
    results: null,
    verdict: null,
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  const payload = buildSkeletonPayload(args);
  fs.mkdirSync(args.outDir, { recursive: true });
  const outFile = path.join(args.outDir, 'summary.json');
  fs.writeFileSync(outFile, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(`已写出筹码松动研究 meta 骨架：${path.relative(process.cwd(), outFile)}`);
  console.log(`算法版本：${payload.meta.algorithmVersion}`);
  console.log('状态：skeleton-only（只登记样本池可用性，未生成事件或研究结论）');
}

main();
