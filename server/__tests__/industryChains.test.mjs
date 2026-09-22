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

test('母子产业链归并与重叠个股细分优先消歧', () => {
  // 300750 宁德时代：同时存在于 solid_state_battery 与 electric_vehicle，细分专题子链优先
  const catl = resolveStockChain('300750');
  assert.equal(catl.status, 'available');
  assert.equal(catl.chainId, 'chain_solid_state_battery');
  assert.equal(catl.parentChainId, 'chain_electric_vehicle');
  assert.equal(catl.parentChainName, '新能源车');

  // 300124 汇川技术：同时存在于 humanoid_robot 与 robotics_automation，细分专题子链优先
  const inovance = resolveStockChain('300124');
  assert.equal(inovance.status, 'available');
  assert.equal(inovance.chainId, 'chain_humanoid_robot');
  assert.equal(inovance.parentChainId, 'chain_robotics_automation');
  assert.equal(inovance.parentChainName, '机器人与自动化');

  // 光模块 300502 新易盛：关联到母赛道 AI芯片与算力
  const eoptolink = resolveStockChain('300502');
  assert.equal(eoptolink.status, 'available');
  assert.equal(eoptolink.chainId, 'chain_optical_module');
  assert.equal(eoptolink.parentChainId, 'chain_ai_chips_compute');
  assert.equal(eoptolink.parentChainName, 'AI芯片与算力');

  // 母链详情双向关联透出 subChains
  const aiDetails = getChainDetails('chain_ai_chips_compute');
  assert.ok(Array.isArray(aiDetails.subChains));
  const subIds = aiDetails.subChains.map((s) => s.chainId);
  assert.ok(subIds.includes('chain_semiconductor_equipment'));
  assert.ok(subIds.includes('chain_optical_module'));
});
