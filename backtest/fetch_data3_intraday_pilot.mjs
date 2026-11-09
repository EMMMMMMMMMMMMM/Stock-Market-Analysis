/**
 * fetch_data3_intraday_pilot.mjs · DATA-3 真实盘中 1 分钟 OHLCV 与实时报价采集脚本
 * 
 * 职责：
 * 1. 在当前有效交易日盘中拉取工商银行、平安银行与沪深300指数的实时五档报价；
 * 2. 分别从腾讯（ifzq）和东财（push2his）拉取今日 09:30 起至当前的 1 分钟真实 OHLCV；
 * 3. 抽取并单独落盘 09:35 执行窗口的双源 K 线对照快照；
 * 4. 记录请求往返时延（RTT）、源标示时间与本机首次接收时间（receivedAt）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const OUTPUT_DIR = path.join(__dirname, 'output_data3');
fs.mkdirSync(OUTPUT_DIR, { recursive: true });

const TARGETS = [
  { code: '601398', name: '工商银行', txSecId: 'sh601398', emSecId: '1.601398', type: 'stock' },
  { code: '000001', name: '平安银行', txSecId: 'sz000001', emSecId: '0.000001', type: 'stock' },
  { code: '000300', name: '沪深300', txSecId: 'sh000300', emSecId: '1.000300', type: 'index' },
];

async function fetchQuoteSnapshot() {
  console.log('1. 正在获取盘中实时五档报价...');
  const txSymbols = TARGETS.map(t => t.txSecId).join(',');
  const quoteUrl = `https://qt.gtimg.cn/q=${txSymbols}`;
  
  const reqStart = Date.now();
  const resp = await fetch(quoteUrl);
  const receivedAt = Date.now();
  const rawText = await resp.text();
  const latencyMs = receivedAt - reqStart;

  const quotes = {};
  const lines = rawText.trim().split('\n');
  for (const line of lines) {
    // 格式: v_sh601398="1~工商银行~601398~8.47~8.44~8.36~956916~543193~412580~8.47~20~8.46~7543...~20261109095418~..."
    const match = line.match(/v_([a-z0-9]+)="([^"]+)"/);
    if (!match) continue;
    const sym = match[1];
    const parts = match[2].split('~');
    if (parts.length < 35) continue;

    const lastPrice = parseFloat(parts[3]);
    const prevClose = parseFloat(parts[4]);
    const openPrice = parseFloat(parts[5]);
    const volumeLots = parseInt(parts[6], 10); // 手
    const sourceTimeStr = parts[30]; // YYYYMMDDHHmmss

    // 买一至买五 / 卖一至卖五
    const bids = [
      { price: parseFloat(parts[9]), volume: parseInt(parts[10], 10) },
      { price: parseFloat(parts[11]), volume: parseInt(parts[12], 10) },
      { price: parseFloat(parts[13]), volume: parseInt(parts[14], 10) },
      { price: parseFloat(parts[15]), volume: parseInt(parts[16], 10) },
      { price: parseFloat(parts[17]), volume: parseInt(parts[18], 10) },
    ];
    const asks = [
      { price: parseFloat(parts[19]), volume: parseInt(parts[20], 10) },
      { price: parseFloat(parts[21]), volume: parseInt(parts[22], 10) },
      { price: parseFloat(parts[23]), volume: parseInt(parts[24], 10) },
      { price: parseFloat(parts[25]), volume: parseInt(parts[26], 10) },
      { price: parseFloat(parts[27]), volume: parseInt(parts[28], 10) },
    ];

    quotes[sym] = {
      code: parts[2],
      name: parts[1],
      lastPrice,
      prevClose,
      openPrice,
      volumeLots,
      volumeShares: volumeLots * 100,
      sourceTime: sourceTimeStr,
      receivedAt: new Date(receivedAt).toISOString(),
      networkLatencyMs: latencyMs,
      bids,
      asks,
    };
  }

  const outData = {
    meta: {
      provider: 'tencent_qt',
      fetchedAt: new Date().toISOString(),
      latencyMs,
      targetCount: TARGETS.length,
    },
    quotes,
  };

  const outPath = path.join(OUTPUT_DIR, 'intraday_quote_sample.json');
  fs.writeFileSync(outPath, JSON.stringify(outData, null, 2), 'utf8');
  console.log(`   实时报价已落盘: ${outPath} (耗时: ${latencyMs}ms)`);
  return outData;
}

async function fetchIntraday1mBars() {
  console.log('2. 正在获取盘中 1 分钟真实 OHLCV 数据 (东财 vs 腾讯)...');
  const seriesByTarget = {};
  const evidence0935 = {};

  for (const t of TARGETS) {
    console.log(`   正在抓取标的: ${t.name} (${t.code})...`);

    // A. 东财 1 分钟线
    const emUrl = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${t.emSecId}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58&klt=1&fqt=0&end=20500101&lmt=60`;
    const emReqStart = Date.now();
    const emResp = await fetch(emUrl);
    const emRecv = Date.now();
    const emJson = await emResp.json();
    const emLatency = emRecv - emReqStart;

    const emKlines = emJson.data?.klines || [];
    // 字段: "时间,开盘,收盘,最高,最低,成交量(手),成交额(元),振幅%"
    const emBars = emKlines.map(k => {
      const p = k.split(',');
      return {
        time: p[0],
        open: parseFloat(p[1]),
        close: parseFloat(p[2]),
        high: parseFloat(p[3]),
        low: parseFloat(p[4]),
        volumeLots: parseFloat(p[5]),
        amount: parseFloat(p[6]),
        pctChg: parseFloat(p[7]),
      };
    });

    // B. 腾讯 1 分钟线
    const txUrl = `https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=${t.txSecId},m1,,60`;
    const txReqStart = Date.now();
    const txResp = await fetch(txUrl);
    const txRecv = Date.now();
    const txJson = await txResp.json();
    const txLatency = txRecv - txReqStart;

    const txRawBars = txJson.data?.[t.txSecId]?.m1 || [];
    // 格式: ["202611090935", "8.40", "8.40", "8.42", "8.40", "54044.00", {}, "0.24"]
    const txBars = txRawBars.map(b => {
      const rawTime = b[0];
      const formattedTime = `${rawTime.slice(0, 4)}-${rawTime.slice(4, 6)}-${rawTime.slice(6, 8)} ${rawTime.slice(8, 10)}:${rawTime.slice(10, 12)}`;
      return {
        time: formattedTime,
        rawTime: b[0],
        open: parseFloat(b[1]),
        close: parseFloat(b[2]),
        high: parseFloat(b[3]),
        low: parseFloat(b[4]),
        volumeLots: parseFloat(b[5]),
      };
    });

    seriesByTarget[t.code] = {
      name: t.name,
      eastmoney: {
        latencyMs: emLatency,
        receivedAt: new Date(emRecv).toISOString(),
        barCount: emBars.length,
        bars: emBars,
      },
      tencent: {
        latencyMs: txLatency,
        receivedAt: new Date(txRecv).toISOString(),
        barCount: txBars.length,
        bars: txBars,
      },
    };

    // 重点提取 09:35 真实执行时点的 K 线
    const em0935 = emBars.find(b => b.time.includes('09:35'));
    const tx0935 = txBars.find(b => b.time.includes('09:35'));
    evidence0935[t.code] = {
      name: t.name,
      executionMinute: '09:35',
      eastmoney: em0935 || null,
      tencent: tx0935 || null,
      aligned: em0935 && tx0935 ? (
        Math.abs(em0935.open - tx0935.open) < 1e-4 &&
        Math.abs(em0935.close - tx0935.close) < 1e-4 &&
        Math.abs(em0935.high - tx0935.high) < 1e-4 &&
        Math.abs(em0935.low - tx0935.low) < 1e-4
      ) : false,
    };
  }

  // 落盘 1 分钟序列全量样本
  const barsPath = path.join(OUTPUT_DIR, 'intraday_1m_bars_sample.json');
  fs.writeFileSync(barsPath, JSON.stringify({
    meta: {
      fetchedAt: new Date().toISOString(),
      targetCount: TARGETS.length,
      volumeUnit: 'lots (手, 1手=100股)',
      amountUnit: 'RMB (元)',
    },
    series: seriesByTarget,
  }, null, 2), 'utf8');
  console.log(`   1分钟真实OHLCV已落盘: ${barsPath}`);

  // 落盘 09:35 专门证据
  const evPath = path.join(OUTPUT_DIR, 'execution_0935_evidence.json');
  fs.writeFileSync(evPath, JSON.stringify({
    meta: {
      verifiedAt: new Date().toISOString(),
      purpose: 'DATA-3-01 验证 09:35 执行窗口真实 1 分钟 OHLCV 可得性与两源一致性',
    },
    evidence: evidence0935,
  }, null, 2), 'utf8');
  console.log(`   09:35执行证据已落盘: ${evPath}`);
}

async function main() {
  try {
    await fetchQuoteSnapshot();
    await fetchIntraday1mBars();
    console.log('DATA-3 盘中实时样本采集全部完成！');
  } catch (err) {
    console.error('盘中样本采集失败:', err);
    process.exit(1);
  }
}

main();
