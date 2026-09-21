/**
 * 轻量量化 + AI 分析闭环 v2.2 - 产业链静态拓扑解析器
 * 依据 12_上层 与 18_上层：解析首批冷启动产业链字典
 */

const fs = require('fs');
const path = require('path');

const CHAINS_DIR = path.join(__dirname, '..', 'data', 'industry_chains');

let cachedChains = null;

function loadAllChains() {
  if (cachedChains) return cachedChains;
  if (!fs.existsSync(CHAINS_DIR)) {
    return [];
  }

  const files = fs.readdirSync(CHAINS_DIR).filter((f) => f.endsWith('.json')).sort();
  const list = [];
  for (const f of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(CHAINS_DIR, f), 'utf-8'));
      if (data && data.chainId && Array.isArray(data.nodes)) {
        list.push(data);
      }
    } catch {
      // 忽略单个文件错误
    }
  }
  cachedChains = list;
  return list;
}

/**
 * 依据个股代码查找所属产业链及节点
 */
function resolveStockChain(stockCode) {
  const chains = loadAllChains();
  const normalized = String(stockCode).replace(/^(sh|sz|bj)/i, '');
  for (const chain of chains) {
    for (const node of chain.nodes) {
      if (Array.isArray(node.stockCodes) && node.stockCodes.includes(normalized)) {
        return {
          status: 'available',
          chainId: chain.chainId,
          chainName: chain.chainName,
          nodeId: node.nodeId,
          nodeName: node.nodeName,
          tier: node.tier,
          roleLevel: node.roleLevel ?? null,
          peerStockCodes: node.stockCodes.filter((c) => c !== normalized),
        };
      }
    }
  }

  return {
    status: 'unsupported',
    message: '当前个股未在首批重点产业链拓扑字典中',
  };
}

/**
 * 依据 chainId 获取完整拓扑结构
 */
function getChainDetails(chainId) {
  const chains = loadAllChains();
  const found = chains.find(
    (c) => c.chainId === chainId || c.chainId === `chain_${chainId}` || c.chainId.replace(/^chain_/, '') === chainId
  );
  if (!found) return { status: 'unsupported' };
  return { status: 'available', ...found };
}

module.exports = {
  resolveStockChain,
  getChainDetails,
  loadAllChains,
};
