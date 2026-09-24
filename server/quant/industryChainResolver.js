/**
 * 轻量量化 + AI 分析闭环 v2.2 - 产业链静态拓扑解析器
 * 依据 12_上层 与 18_上层：解析首批冷启动产业链字典
 */

const fs = require('fs');
const path = require('path');

const CHAINS_DIR = process.env.DATA_DIR
  ? path.join(process.env.DATA_DIR, 'industry_chains')
  : path.join(__dirname, '..', 'data', 'industry_chains');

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
 * 消歧规则：当个股同时存在于子链与母链时，优先匹配细分专题子链（具备 parentChainId）
 */
function resolveStockChain(stockCode) {
  const chains = loadAllChains();
  const normalized = String(stockCode).replace(/^(sh|sz|bj)/i, '');
  const chainMap = new Map(chains.map((c) => [c.chainId, c]));

  // 优先级排序：细分专题子链（具有 parentChainId）优先匹配，通用母链/独立链居后
  const sortedChains = [...chains].sort((a, b) => {
    const aIsSub = a.parentChainId ? 1 : 0;
    const bIsSub = b.parentChainId ? 1 : 0;
    if (aIsSub !== bIsSub) return bIsSub - aIsSub;
    return a.chainId.localeCompare(b.chainId);
  });

  for (const chain of sortedChains) {
    for (const node of chain.nodes) {
      if (Array.isArray(node.stockCodes) && node.stockCodes.includes(normalized)) {
        const parentChain = chain.parentChainId ? chainMap.get(chain.parentChainId) : null;
        return {
          status: 'available',
          chainId: chain.chainId,
          chainName: chain.chainName,
          parentChainId: chain.parentChainId ?? null,
          parentChainName: parentChain ? parentChain.chainName : null,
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
 * 依据 chainId 获取完整拓扑结构（含母赛道及关联子赛道列表）
 */
function getChainDetails(chainId) {
  const chains = loadAllChains();
  const chainMap = new Map(chains.map((c) => [c.chainId, c]));
  const found = chains.find(
    (c) => c.chainId === chainId || c.chainId === `chain_${chainId}` || c.chainId.replace(/^chain_/, '') === chainId
  );
  if (!found) return { status: 'unsupported' };

  const parentChain = found.parentChainId ? chainMap.get(found.parentChainId) : null;
  const subChains = chains
    .filter((c) => c.parentChainId === found.chainId)
    .map((c) => ({ chainId: c.chainId, chainName: c.chainName }));

  return {
    status: 'available',
    ...found,
    parentChainName: parentChain ? parentChain.chainName : null,
    subChains: subChains.length > 0 ? subChains : undefined,
  };
}

module.exports = {
  resolveStockChain,
  getChainDetails,
  loadAllChains,
};
