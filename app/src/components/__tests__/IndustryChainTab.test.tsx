// @vitest-environment happy-dom
/**
 * IndustryChainTab 组件单元测试：
 * 覆盖三段式拓扑渲染（上游/中游/下游）、当前股票节点与母赛道高亮、
 * 关联细分赛道展示、角色等级不臆造、空数据态、
 * 旧快照缺少 chainId 降级提示、网络失败态与重试。
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { IndustryChainTab } from '../aiAnalysis/IndustryChainTab';
import type { AnalysisSnapshot } from '../../core/quant';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const mockSnapshot: AnalysisSnapshot = {
  id: 'snap-1',
  stockCode: '688256',
  stockName: '寒武纪',
  period: 'day',
  date: '2026-09-18',
  marketReview: { summary: '测试' },
  sectorReview: { mainSectors: [] },
  stockReview: { trend: 'up' },
  strategyReview: { advice: 'hold' },
  riskReview: { risks: [] },
  createdAt: '2026-09-18T10:00:00Z',
} as unknown as AnalysisSnapshot;

const mockStockChainData = {
  status: 'available',
  chainId: 'chain_ai_chips_compute',
  chainName: 'AI芯片与算力',
  parentChainId: null,
  parentChainName: null,
  nodeId: 'ai_chip',
  nodeName: 'GPU与ASIC芯片设计',
  tier: 'midstream',
  roleLevel: null,
  peerStockCodes: ['688041'],
};

const mockTopologyData = {
  status: 'available',
  chainId: 'chain_ai_chips_compute',
  chainName: 'AI芯片与算力',
  subChains: [
    { chainId: 'chain_semiconductor_equipment', chainName: '半导体设备与核心零部件' },
    { chainId: 'chain_optical_module', chainName: '光模块/CPO' },
  ],
  nodes: [
    { nodeId: 'ai_material', nodeName: '半导体设备与材料', tier: 'upstream', stockCodes: [] },
    { nodeId: 'ai_chip', nodeName: 'GPU与ASIC芯片设计', tier: 'midstream', stockCodes: ['688256', '688041'] },
    { nodeId: 'ai_server', nodeName: '算力服务器与光模块', tier: 'downstream', stockCodes: ['601138'] },
  ],
};

describe('IndustryChainTab · 完整拓扑与节点展示', () => {
  test('成功渲染三段式卡片，高亮当前股票，展示关联子赛道，无角色等级不臆造', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/quant/chain/stock/')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ data: mockStockChainData }),
        } as Response);
      }
      if (urlStr.includes('/api/quant/chain/')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ data: mockTopologyData }),
        } as Response);
      }
      return Promise.reject(new Error('未知路由'));
    });

    render(<IndustryChainTab snapshot={mockSnapshot} />);

    await waitFor(() => {
      expect(screen.getByText('AI芯片与算力')).toBeInTheDocument();
    });

    expect(screen.getByText('上游原料')).toBeInTheDocument();
    expect(screen.getByText('中游制造')).toBeInTheDocument();
    expect(screen.getByText('下游终端')).toBeInTheDocument();
    expect(screen.getByText('GPU与ASIC芯片设计')).toBeInTheDocument();
    expect(screen.getByText('当前股票')).toBeInTheDocument();
    expect(screen.getByText('同节点可比：688041')).toBeInTheDocument();
    // 角色字段为空时只展示“产业链节点”，不臆造龙头
    expect(screen.getAllByText('产业链节点').length).toBeGreaterThanOrEqual(1);
    // 展示关联子赛道
    expect(screen.getByText(/关联细分专题赛道：半导体设备与核心零部件、光模块\/CPO/)).toBeInTheDocument();
  });

  test('细分子赛道时高亮母赛道 Tag', async () => {
    const subChainStock = {
      ...mockStockChainData,
      chainId: 'chain_semiconductor_equipment',
      chainName: '半导体设备与核心零部件',
      parentChainId: 'chain_ai_chips_compute',
      parentChainName: 'AI芯片与算力',
    };
    const subChainTopology = {
      status: 'available',
      chainId: 'chain_semiconductor_equipment',
      chainName: '半导体设备与核心零部件',
      parentChainId: 'chain_ai_chips_compute',
      parentChainName: 'AI芯片与算力',
      nodes: [
        { nodeId: 'node_parts', nodeName: '精密零部件', tier: 'upstream', stockCodes: ['688120'] },
      ],
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/quant/chain/stock/')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: subChainStock }) } as Response);
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: subChainTopology }) } as Response);
    });

    render(<IndustryChainTab snapshot={{ ...mockSnapshot, stockCode: '688120' }} />);

    await waitFor(() => {
      expect(screen.getByText('母赛道：AI芯片与算力')).toBeInTheDocument();
    });
  });
});

describe('IndustryChainTab · 异常与旧快照降级', () => {
  test('未命中字典时展示空数据提示', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ data: { status: 'unsupported' } }),
    } as Response);

    render(<IndustryChainTab snapshot={mockSnapshot} />);

    await waitFor(() => {
      expect(screen.getByText('当前个股暂无产业链拓扑')).toBeInTheDocument();
    });
  });

  test('旧快照缺少 chainId 时展示历史节点卡片与完整拓扑待刷新提示，不发起实时网络查询', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const legacySnapshot = {
      ...mockSnapshot,
      chainNodeId: 'ai_chip',
    } as unknown as AnalysisSnapshot;

    render(<IndustryChainTab snapshot={legacySnapshot} />);

    expect(screen.getByText('完整拓扑待刷新')).toBeInTheDocument();
    expect(screen.getByText('节点：ai_chip')).toBeInTheDocument();
    expect(screen.getByText(/层级定位：产业链节点（完整三段式拓扑待刷新）/)).toBeInTheDocument();
    // 确认严格保留快照不可变性，不发起实时网络查询覆盖历史快照
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('请求失败展示错误面板与重试按钮', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('网络超时'));

    render(<IndustryChainTab snapshot={mockSnapshot} />);

    await waitFor(() => {
      expect(screen.getByText('产业链拓扑加载失败')).toBeInTheDocument();
    });

    expect(screen.getByRole('button', { name: /重\s*试/ })).toBeInTheDocument();
  });
});
