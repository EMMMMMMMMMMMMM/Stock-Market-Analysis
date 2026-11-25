/**
 * v9FrozenAndRelease.mjs · v9 不可变输入/依赖冻结校验与不可变批次原子发布模块
 *
 * 核心保障：
 * 1. 递归收集入口脚本的全部本地传递代码依赖（含信号引擎 short_term_h2_engine.mjs）及审计基线；
 * 2. 计算前/后双次核对既有冻结清单，任一输入或依赖变更拒绝沿用原实验身份；
 * 3. 全部产物写入不可变批次目录 releases/<runId>/，通过单次原子切换 current 符号链接完成整包发布；
 *    发布任意步骤注入 I/O 错误时自动清理暂存与未引用批次，读取者始终只看到完整旧批次或完整新批次。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export const REQUIRED_V9_ETF_FILES = Object.freeze([
  '510300.csv',
  '512010.csv',
  '512480.csv',
  '512800.csv',
  '512880.csv',
  '515050.csv',
]);

export const TOP_LEVEL_RELEASE_ENTRIES = [
  'orders.csv',
  'orders_v9_profit_ride.csv',
  'orders_v8_pullback_baseline.csv',
  'orders_base_once.csv',
  'nav.csv',
  'nav_v9_profit_ride.csv',
  'pyramid_v9_compare.json',
  'report.md',
  'frozen_inputs.json',
  'checks',
];

/** 递归收集入口脚本的全部本地 ESM 依赖模块 */
export function collectTransitiveLocalImports(rootDir, entryRelPath) {
  const visited = new Set();
  const walk = (rel) => {
    const abs = path.resolve(rootDir, rel);
    const norm = path.relative(rootDir, abs).replace(/\\/g, '/');
    if (visited.has(norm) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) return;
    visited.add(norm);
    const txt = fs.readFileSync(abs, 'utf8');
    const re = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(txt))) {
      const target = path.resolve(path.dirname(abs), m[1]);
      walk(path.relative(rootDir, target));
    }
  };
  walk(entryRelPath);
  return [...visited].sort();
}

/** 收集全部不可变输入数据、审计基线与全部实际依赖代码文件 */
export function collectImmutableEntries(rootDir, v8Dir, entryRelPath = 'backtest/research_rotation_pyramid_v9.mjs') {
  const entries = [];
  const addEntry = (fPath, category, description) => {
    const rel = path.relative(rootDir, fPath).replace(/\\/g, '/');
    if (!fs.existsSync(fPath)) {
      entries.push({ file: rel, absPath: fPath, category, description, exists: false, sha256: null, sizeBytes: 0 });
      return;
    }
    const buf = fs.readFileSync(fPath);
    entries.push({
      file: rel,
      absPath: fPath,
      category,
      description,
      exists: true,
      sha256: sha256Hex(buf),
      sizeBytes: buf.length,
    });
  };

  addEntry(path.join(v8Dir, 'prices', 'benchmarks', '000300_long.json'), 'INPUT_DATA', '交易日历与中证300基准输入');
  addEntry(path.join(v8Dir, 'prices', 'market_turnover.csv'), 'INPUT_DATA', '全市场成交额输入');
  addEntry(path.join(v8Dir, 'weekly_rotation.csv'), 'INPUT_DATA', '周度轮动状态输入');
  addEntry(path.join(rootDir, 'backtest', 'output_foundation_p0_baseline', 'protected_hashes_baseline.json'), 'INPUT_DATA', 'P0受保护数据哈希审计基线');

  const etfsDir = path.join(v8Dir, 'prices', 'etfs');
  const presentEtfs = fs.existsSync(etfsDir)
    ? fs.readdirSync(etfsDir).filter((ef) => ef.endsWith('.csv') || ef.endsWith('.json'))
    : [];
  const allEtfs = [...new Set([...REQUIRED_V9_ETF_FILES, ...presentEtfs])].sort();
  for (const ef of allEtfs) {
    addEntry(path.join(etfsDir, ef), 'INPUT_DATA', `ETF日线行情输入: ${ef}`);
  }

  const codeDeps = collectTransitiveLocalImports(rootDir, entryRelPath);
  for (const relDep of codeDeps) {
    addEntry(path.join(rootDir, relDep), 'CODE_DEPENDENCY', `实际依赖代码模块: ${relDep}`);
  }

  return entries;
}

/** 解析当前有效发布批次目录（优先读取原子指针 current，兼容旧版顶层目录） */
export function resolveCurrentReleaseDir(outDir) {
  const currentLink = path.join(outDir, 'current');
  if (fs.existsSync(currentLink)) {
    try {
      const target = fs.readlinkSync(currentLink);
      const resolved = path.resolve(outDir, target);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        return resolved;
      }
    } catch {
      if (fs.statSync(currentLink).isDirectory()) return currentLink;
    }
  }
  const pointerPath = path.join(outDir, 'current_release.json');
  if (fs.existsSync(pointerPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
      if (meta?.releaseDir) {
        const resolved = path.resolve(outDir, meta.releaseDir);
        if (fs.existsSync(resolved)) return resolved;
      }
    } catch {
      // ignore
    }
  }
  return outDir;
}

/** 校验严格合法公历日期 YYYY-MM-DD（拦截 2024-02-31 等伪造日期） */
function isValidCalendarDate(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** 按冻结股票池校验 ETF 输入文件存在性、唯一有序有效交易日与主窗覆盖范围 */
export function validateFrozenEtfUniverse(v8Dir, { requiredFiles = REQUIRED_V9_ETF_FILES, minBars = 600, maxStartDate = '2024-01-31', minEndDate = '2026-10-31' } = {}) {
  const errors = [];
  const etfsDir = path.join(v8Dir, 'prices', 'etfs');
  if (!fs.existsSync(etfsDir) || !fs.statSync(etfsDir).isDirectory()) {
    return [`ETF 行情目录缺失: ${etfsDir}`];
  }
  const calPath = path.join(v8Dir, 'calendar.csv');
  const cal3yrSet = new Set();
  if (fs.existsSync(calPath) && fs.statSync(calPath).isFile()) {
    for (const line of fs.readFileSync(calPath, 'utf8').trim().split(/\r?\n/).slice(1)) {
      const c = line.split(',');
      if (c[3] === '1' && isValidCalendarDate(String(c[0] || '').trim())) cal3yrSet.add(String(c[0]).trim());
    }
  }
  const minCalendarCoverage = cal3yrSet.size > 0 ? Math.min(minBars, Math.floor(cal3yrSet.size * 0.95)) : 0;

  for (const ef of requiredFiles) {
    const fp = path.join(etfsDir, ef);
    if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) {
      errors.push(`必需 ETF 行情缺失: ${ef}`);
      continue;
    }
    const lines = fs.readFileSync(fp, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    if (lines.length < 2) {
      errors.push(`ETF 行情仅表头或为空: ${ef}`);
      continue;
    }
    const seenDates = new Set();
    const validUniqueDates = new Set();
    let prevDate = null, minDate = null, maxDate = null, fileErr = null;
    for (let i = 1; i < lines.length; i++) {
      const c = lines[i].split(',');
      const d = String(c[0] || '').trim();
      if (!isValidCalendarDate(d)) { fileErr = `ETF 行情存在非法日期(${d}): ${ef}`; break; }
      if (seenDates.has(d)) { fileErr = `ETF 行情存在重复日期(${d}): ${ef}`; break; }
      if (prevDate && d < prevDate) { fileErr = `ETF 行情日期乱序(${prevDate} -> ${d}): ${ef}`; break; }
      seenDates.add(d);
      prevDate = d;
      const o = Number(c[1]), cl = Number(c[2]), hi = Number(c[3]), lo = Number(c[4]);
      if (o > 0 && cl > 0 && hi > 0 && lo > 0 && Number.isFinite(o + cl + hi + lo)) {
        validUniqueDates.add(d);
        if (!minDate || d < minDate) minDate = d;
        if (!maxDate || d > maxDate) maxDate = d;
      }
    }
    if (fileErr) { errors.push(fileErr); continue; }
    if (validUniqueDates.size < minBars) {
      errors.push(`ETF 唯一有效交易日数不足(${validUniqueDates.size} < ${minBars}): ${ef}`);
    } else if (minDate > maxStartDate || maxDate < minEndDate) {
      errors.push(`ETF 行情覆盖范围不足(${minDate}..${maxDate}): ${ef}`);
    } else if (minCalendarCoverage > 0) {
      let covered = 0;
      for (const d of validUniqueDates) if (cal3yrSet.has(d)) covered++;
      if (covered < minCalendarCoverage) errors.push(`ETF 主窗实际交易日覆盖不足(${covered}/${cal3yrSet.size}): ${ef}`);
    }
  }
  return errors;
}

/** 核对既有冻结清单与必需输入完整性（首次运行亦强制校验必需输入与 ETF 全集） */
export function verifyExistingFrozenManifest(outDir, currentImmutable, rootDir, { allowRebaseline = false, v8Dir = null } = {}) {
  const activeDir = resolveCurrentReleaseDir(outDir);
  const frozenPath = path.join(activeDir, 'frozen_inputs.json');
  const hasExistingManifest = fs.existsSync(frozenPath);
  const mismatches = [];

  for (const cur of currentImmutable) {
    if (!cur.exists) mismatches.push(`必需输入/依赖文件缺失: ${cur.file}`);
  }
  if (v8Dir) mismatches.push(...validateFrozenEtfUniverse(v8Dir));

  if (hasExistingManifest && !allowRebaseline) {
    const existing = JSON.parse(fs.readFileSync(frozenPath, 'utf8'));
    const relOutPrefix = `${path.relative(rootDir, outDir).replace(/\\/g, '/')}/`;
    for (const item of existing) {
      const isOutputArtifact = item.category === 'OUTPUT_ARTIFACT' || (!item.category && String(item.file || '').startsWith(relOutPrefix));
      if (isOutputArtifact) continue;
      const absPath = path.join(rootDir, item.file);
      if (!fs.existsSync(absPath)) { mismatches.push(`冻结文件缺失: ${item.file}`); continue; }
      const actualSha = sha256Hex(fs.readFileSync(absPath));
      if (actualSha !== item.sha256) mismatches.push(`冻结文件哈希变更: ${item.file} (基线 ${item.sha256.slice(0, 12)}, 当前 ${actualSha.slice(0, 12)})`);
    }
    const existingFiles = new Set(existing.map((e) => e.file));
    for (const cur of currentImmutable) {
      if (cur.category === 'INPUT_DATA' && !existingFiles.has(cur.file)) mismatches.push(`新增未登记输入文件: ${cur.file}`);
    }
  }
  return { hasExistingManifest, ok: mismatches.length === 0, mismatches, frozenPath };
}

/** 构造完整冻结清单（不可变输入 + 全部传递代码依赖 + 当前不可变批次产物） */
export function buildFrozenManifestList(postImmutable, stagingDir, releaseDir, rootDir) {
  const frozenList = postImmutable.map((e) => ({
    file: e.file,
    category: e.category,
    sha256: e.sha256,
    sizeBytes: e.sizeBytes,
    description: e.description,
  }));

  const addStagedOutputFrozen = (relInBatch, desc) => {
    const stagedPath = path.join(stagingDir, relInBatch);
    const immutableTargetPath = path.join(releaseDir, relInBatch);
    if (fs.existsSync(stagedPath)) {
      const buf = fs.readFileSync(stagedPath);
      frozenList.push({
        file: path.relative(rootDir, immutableTargetPath).replace(/\\/g, '/'),
        category: 'OUTPUT_ARTIFACT',
        sha256: sha256Hex(buf),
        sizeBytes: buf.length,
        description: desc,
      });
    }
  };

  addStagedOutputFrozen('orders.csv', 'v9逐笔订单产物');
  addStagedOutputFrozen('nav.csv', 'v9逐日净值产物');
  addStagedOutputFrozen('checks/acceptance.csv', 'v9验收门槛核验产物');
  return frozenList;
}

/** 检测目录中是否存在尚未迁移为 current/<entry> 链接的旧版普通文件/目录 */
function hasUnmigratedLegacyEntries(outDir) {
  for (const name of TOP_LEVEL_RELEASE_ENTRIES) {
    const p = path.join(outDir, name);
    try {
      const st = fs.lstatSync(p);
      if (!st.isSymbolicLink() || fs.readlinkSync(p) !== `current/${name}`) {
        return true;
      }
    } catch {
      // not exists
    }
  }
  return false;
}

/** 原子地将单个顶层兼容入口切换为指向 current/<target> 的符号链接（失败时不删除旧文件/旧目录） */
function ensureSingleTopLevelLink(outDir, name, target, runId) {
  const linkPath = path.join(outDir, name);
  let existingStat = null;
  try {
    existingStat = fs.lstatSync(linkPath);
    if (existingStat.isSymbolicLink() && fs.readlinkSync(linkPath) === target) {
      return;
    }
  } catch {
    existingStat = null;
  }

  const tmpLink = path.join(outDir, `.link_${name}_${runId}.tmp`);
  if (fs.existsSync(tmpLink)) fs.rmSync(tmpLink, { force: true });

  try {
    fs.symlinkSync(target, tmpLink);
    if (existingStat && existingStat.isDirectory() && !existingStat.isSymbolicLink()) {
      // POSIX 不允许 renameSync 直接覆盖非空目录：先移至临时备份，替换失败立即回滚还原
      const backupDir = path.join(outDir, `.backup_${name}_${runId}`);
      if (fs.existsSync(backupDir)) fs.rmSync(backupDir, { recursive: true, force: true });
      fs.renameSync(linkPath, backupDir);
      try {
        fs.renameSync(tmpLink, linkPath);
      } catch (swapErr) {
        try {
          if (!fs.existsSync(linkPath) && fs.existsSync(backupDir)) {
            fs.renameSync(backupDir, linkPath);
          }
        } catch { /* ignore */ }
        throw swapErr;
      }
      fs.rmSync(backupDir, { recursive: true, force: true });
    } else {
      // 对普通文件或旧符号链接，POSIX renameSync 直接原子替换，绝不先删除旧文件
      fs.renameSync(tmpLink, linkPath);
    }
  } finally {
    try {
      if (fs.existsSync(tmpLink)) fs.rmSync(tmpLink, { force: true });
    } catch { /* ignore */ }
  }
}

/** 建立全部顶层静态相对符号链接（全部指向 current/<entry>） */
function ensureTopLevelReleaseLinks(outDir, runId) {
  const linkPairs = [
    ...TOP_LEVEL_RELEASE_ENTRIES.map((name) => [name, `current/${name}`]),
    ['current_release.json', 'current/release_meta.json'],
  ];
  for (const [name, target] of linkPairs) {
    ensureSingleTopLevelLink(outDir, name, target, runId);
  }
}

/**
 * 首次从旧版普通文件目录迁移：
 * 1. 先将现有旧版普通文件完整拷贝到不可变历史批次 releases/legacy_<id>/，不删不改任何旧文件；
 * 2. 将 current 指针指向该不可变旧批次；
 * 3. 在 current 仍指向旧批次的前提下，用“临时链接 + 原子替换”把全部顶层兼容入口转为指向 current/<entry>；
 *    任意步骤失败均保留完整旧批次、不删旧文件、不混入新批次。
 */
function migrateLegacyDirectoryIfNeeded(outDir, runId) {
  const currentLink = path.join(outDir, 'current');
  const hasCurrent = (() => {
    try {
      return fs.lstatSync(currentLink).isSymbolicLink();
    } catch {
      return false;
    }
  })();

  if (!hasCurrent && hasUnmigratedLegacyEntries(outDir)) {
    const legacyId = `legacy_${runId}`;
    const legacyStaging = path.join(outDir, `.legacy_staging_${runId}`);
    const releasesRoot = path.join(outDir, 'releases');
    const relLegacyPath = path.posix.join('releases', legacyId);
    const legacyReleaseDir = path.join(outDir, relLegacyPath);
    const tmpLegacyCurrent = path.join(outDir, `.current_${legacyId}.tmp`);
    let legacyMoved = false;
    let legacyLinked = false;

    try {
      fs.mkdirSync(legacyStaging, { recursive: true });
      for (const name of TOP_LEVEL_RELEASE_ENTRIES) {
        const src = path.join(outDir, name);
        if (fs.existsSync(src)) {
          fs.cpSync(src, path.join(legacyStaging, name), { recursive: true });
        }
      }
      let legacyRunId = legacyId;
      const legacySummaryPath = path.join(legacyStaging, 'pyramid_v9_compare.json');
      if (fs.existsSync(legacySummaryPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(legacySummaryPath, 'utf8'));
          if (parsed?.meta?.runId) legacyRunId = parsed.meta.runId;
        } catch { /* ignore */ }
      }
      fs.writeFileSync(
        path.join(legacyStaging, 'release_meta.json'),
        JSON.stringify({
          runId: legacyRunId,
          publishedAt: new Date().toISOString(),
          releaseDir: relLegacyPath,
          frozenManifest: path.posix.join(relLegacyPath, 'frozen_inputs.json'),
          migratedFromLegacy: true,
        }, null, 2) + '\n',
        'utf8',
      );
      fs.mkdirSync(releasesRoot, { recursive: true });
      fs.renameSync(legacyStaging, legacyReleaseDir);
      legacyMoved = true;

      fs.symlinkSync(relLegacyPath, tmpLegacyCurrent);
      fs.renameSync(tmpLegacyCurrent, currentLink);
      legacyLinked = true;
    } catch (err) {
      try { if (fs.existsSync(tmpLegacyCurrent)) fs.rmSync(tmpLegacyCurrent, { force: true }); } catch { /* ignore */ }
      try { if (fs.existsSync(legacyStaging)) fs.rmSync(legacyStaging, { recursive: true, force: true }); } catch { /* ignore */ }
      if (legacyMoved && !legacyLinked) {
        try { if (fs.existsSync(legacyReleaseDir)) fs.rmSync(legacyReleaseDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      throw err;
    }
  }

  // 若 current 已指向旧批次（含上次迁移中断后的重试），先确保全部顶层兼容链接就绪，再切换新版指针
  const currentReady = (() => {
    try {
      return fs.lstatSync(currentLink).isSymbolicLink();
    } catch {
      return false;
    }
  })();
  if (currentReady) {
    ensureTopLevelReleaseLinks(outDir, runId);
  }
}

/**
 * 整包原子发布：
 * 1. 若存在旧版普通文件验收包，先完整归档为不可变旧批次并完成全部兼容链接原子替换（此时仍指向旧批次）；
 * 2. 将新暂存目录移入不可变批次目录 releases/<runId>/；
 * 3. 单次原子 renameSync 切换 current 指针（所有顶层路径与 current_release.json 同步瞬间切换）；
 * 4. 任意步骤失败时自动清理暂存、临时链接与未引用批次，确保旧批次 100% 完好无丢失无混批。
 */
export function atomicPublishReleaseBundle({ outDir, stagingDir, runId, postImmutable, rootDir }) {
  const releasesRoot = path.join(outDir, 'releases');
  const relReleasePath = path.posix.join('releases', runId);
  const releaseDir = path.join(outDir, relReleasePath);
  const currentLink = path.join(outDir, 'current');
  const tmpCurrentLink = path.join(outDir, `.current_${runId}.tmp`);

  let movedToRelease = false;
  let pointerSwitched = false;

  try {
    // 1. 首次迁移保护：先归档旧普通文件包并原子建好指向旧批次的兼容链接
    migrateLegacyDirectoryIfNeeded(outDir, runId);

    // 2. 在暂存目录内写入不可变冻结清单与批次元数据
    const frozenList = buildFrozenManifestList(postImmutable, stagingDir, releaseDir, rootDir);
    fs.writeFileSync(path.join(stagingDir, 'frozen_inputs.json'), JSON.stringify(frozenList, null, 2) + '\n', 'utf8');
    const releaseMeta = {
      runId,
      publishedAt: new Date().toISOString(),
      releaseDir: relReleasePath,
      frozenManifest: path.posix.join(relReleasePath, 'frozen_inputs.json'),
    };
    fs.writeFileSync(path.join(stagingDir, 'release_meta.json'), JSON.stringify(releaseMeta, null, 2) + '\n', 'utf8');

    // 3. 移入不可变批次目录 releases/<runId>
    fs.mkdirSync(releasesRoot, { recursive: true });
    fs.renameSync(stagingDir, releaseDir);
    movedToRelease = true;

    // 4. 单次原子切换 current 符号链接
    if (fs.existsSync(tmpCurrentLink)) fs.rmSync(tmpCurrentLink, { force: true });
    fs.symlinkSync(relReleasePath, tmpCurrentLink);
    fs.renameSync(tmpCurrentLink, currentLink);
    pointerSwitched = true;

    // 5. 全新空目录首次发布时补建顶层兼容链接（已有旧批次时第 1 步已全部就绪，此处为空操作）
    ensureTopLevelReleaseLinks(outDir, runId);

    return { runId, releaseDir, relReleasePath };
  } catch (err) {
    try { if (fs.existsSync(tmpCurrentLink)) fs.rmSync(tmpCurrentLink, { force: true }); } catch { /* ignore */ }
    try { if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    if (movedToRelease && !pointerSwitched) {
      try { if (fs.existsSync(releaseDir)) fs.rmSync(releaseDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    throw err;
  }
}
