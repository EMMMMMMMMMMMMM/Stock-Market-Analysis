import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { loadAllChains, resolveStockChain, getChainDetails } = require('../quant/industryChainResolver.js');

test('十一条拓扑保留且节点结构合法', () => {
  const chains = loadAllChains();
  assert.equal(chains.length, 11);
  const ids = new Set(chains.map((c) => c.chainId));
  for (const chain of chains) {
    assert.ok(chain.chainName && chain.version && Array.isArray(chain.nodes));
    if (chain.parentChainId) assert.ok(ids.has(chain.parentChainId));
    for (const node of chain.nodes) {
      assert.ok(['upstream', 'midstream', 'downstream'].includes(node.tier));
      assert.ok(Array.isArray(node.stockCodes));
      if (node.roleLevel) assert.ok(['leader', 'core_supplier', 'supporting', 'unknown'].includes(node.roleLevel));
    }
  }
});

test('个股节点与完整拓扑可查询，无角色字段不臆造', () => {
  const info = resolveStockChain('688256');
  assert.equal(info.status, 'available');
  assert.equal(info.chainId, 'chain_ai_chips_compute');
  assert.equal(info.roleLevel, null);
  assert.equal(getChainDetails(info.chainId).nodes.some((n) => n.nodeId === info.nodeId), true);
});
