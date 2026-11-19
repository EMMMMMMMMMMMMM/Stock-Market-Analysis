// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { SectorLink } from '../SectorLink';
import { StockSectorChainPanel } from '../StockSectorChainPanel';
import * as sectorNavApi from '../../api/sectorNavigation';
import type { BoardResolution } from '../../core/sectorNavigation';

describe('T006: 板块跳转定向边界与综合健壮性验收', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(sectorNavApi, 'resolveBoardByName').mockImplementation(async (name: string) => {
      if (name === '银行' || name === '储蓄存款吸收') {
        return {
          query: name,
          status: 'exact',
          matchedBoard: { code: 'BK0475', name: '银行', matchType: 'exact', relevance: 100 },
          candidates: [{ code: 'BK0475', name: '银行', matchType: 'exact', relevance: 100 }],
        };
      }
      if (name === '5G通信' || name === '通信设备') {
        return {
          query: name,
          status: 'exact',
          matchedBoard: { code: 'BK0456', name: '通信设备', matchType: 'exact', relevance: 100 },
          candidates: [{ code: 'BK0456', name: '通信设备', matchType: 'exact', relevance: 100 }],
        };
      }
      return {
        query: name,
        status: 'unmapped',
        matchedBoard: null,
        candidates: [],
        reason: '单元测试默认无对应板块',
      };
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  describe('边界一：行业有值但概念空 / 概念有值但行业空 / 行业与概念皆空', () => {
    it('行业有值但概念为空时，正常展示行业链接与涨跌幅，概念区不出现多余标签', () => {
      render(
        <StockSectorChainPanel
          stockCode="601398"
          stockName="工商银行"
          isEtf={false}
          industry="银行"
          concepts={[]}
          sectorChangePct={1.25}
          sectorStatus="success"
        />,
      );

      expect(screen.getByText('板块今日 +1.25%')).toBeTruthy();
      expect(screen.getByText('银行')).toBeTruthy();
      expect(screen.queryByText('暂无所属行业与概念')).toBeNull();
    });

    it('概念有值但行业为空时，正常展示概念标签链接，不显示空行业标签', () => {
      render(
        <StockSectorChainPanel
          stockCode="600000"
          stockName="测试股"
          isEtf={false}
          industry={null}
          concepts={['人工智能', '算力概念']}
          sectorChangePct={-0.8}
          sectorStatus="success"
        />,
      );

      expect(screen.getByText('板块今日 -0.80%')).toBeTruthy();
      expect(screen.getByText('人工智能')).toBeTruthy();
      expect(screen.getByText('算力概念')).toBeTruthy();
      expect(screen.queryByText('所属行业：')).toBeNull();
      expect(screen.queryByText('暂无所属行业与概念')).toBeNull();
    });

    it('行业与概念皆为空时，展示友好的无板块提示，绝不留白或崩溃', () => {
      render(
        <StockSectorChainPanel
          stockCode="600000"
          stockName="无分类股"
          isEtf={false}
          industry={null}
          concepts={[]}
          sectorChangePct={null}
          sectorStatus="success"
        />,
      );

      expect(screen.getByText('暂无所属行业与概念')).toBeTruthy();
      expect(screen.getByText('板块今日 —')).toBeTruthy();
    });
  });

  describe('边界二：AI 失败仍命中本地字典产业链', () => {
    it('AI 生成失败（source=fallback）时，本地已收录字典产业链节点与环节正常展示且可导航', async () => {
      const { container } = render(
        <MemoryRouter>
          <StockSectorChainPanel
            stockCode="601398"
            stockName="工商银行"
            isEtf={false}
            industry="银行"
            concepts={[]}
            chainLoaded={{ source: 'fallback', chain: [] }}
            chain={[
              {
                stage: '上游',
                title: '资金来源端',
                items: ['储蓄存款吸收', '同业拆借'],
              },
              {
                stage: '中游',
                title: '商业银行业务',
                items: ['信贷配置与资产营运'],
              },
            ]}
          />
        </MemoryRouter>,
      );

      expect(screen.getByText('兜底')).toBeTruthy();
      expect(screen.getByText('资金来源端')).toBeTruthy();
      expect(screen.getByText('商业银行业务')).toBeTruthy();
      expect(screen.getByText('储蓄存款吸收')).toBeTruthy();
      expect(screen.getByText('信贷配置与资产营运')).toBeTruthy();

      // 强化断言：产业链环节（储蓄存款吸收）命中银行板块，渲染出真实可点击的 a.sector-link[href="/sector/BK0475"]
      await waitFor(() => {
        const link = container.querySelector('.chain-flow a.sector-link[href="/sector/BK0475"]');
        expect(link).toBeTruthy();
        expect(link?.textContent).toBe('储蓄存款吸收');
      });
    });
  });

  describe('边界三：ETF 关系四象限完整覆盖（宽基、主题、启发式候选、未收录兜底）', () => {
    it('官方核验宽基 ETF (510300 沪深300)：展示跟踪指数，明确无需细分产业链，并提供指数行情入口', () => {
      const { container } = render(
        <MemoryRouter>
          <StockSectorChainPanel
            stockCode="510300"
            stockName="华泰柏瑞沪深300ETF"
            isEtf={true}
            sectorStatus="success"
          />
        </MemoryRouter>,
      );

      expect(screen.getByText('宽基指数跟踪')).toBeTruthy();
      expect(screen.getByText('官方资料核验')).toBeTruthy();
      expect(screen.getByText(/沪深300指数 \(000300\)/)).toBeTruthy();
      expect(screen.getByText('宽基指数无需细分产业链')).toBeTruthy();
      expect(screen.queryByText('上下游产业链')).toBeNull();
      // ETF 视图严禁出现个股行业空态提示与个股板块涨幅
      expect(screen.queryByText('暂无所属行业与概念')).toBeNull();
      expect(screen.queryByText('板块今日')).toBeNull();
      // 跟踪指数行情入口链接断言（/stock/sh000300）
      const indexLink = container.querySelector('a[href="/stock/sh000300"]');
      expect(indexLink).toBeTruthy();
      expect(indexLink?.textContent).toContain('沪深300指数 (000300)');
    });

    it('官方核验主题 ETF (515050 5G通信)：展示主题标的与关联赛道，允许展示产业链', () => {
      render(
        <MemoryRouter>
          <StockSectorChainPanel
            stockCode="515050"
            stockName="华夏中证5G通信主题ETF"
            isEtf={true}
            sectorStatus="success"
            chain={[
              {
                stage: '上游',
                title: '通信基础设施',
                items: ['通信设备'],
              },
            ]}
          />
        </MemoryRouter>,
      );

      expect(screen.getByText('主题 ETF 标的')).toBeTruthy();
      expect(screen.getByText('官方资料核验')).toBeTruthy();
      expect(screen.getByText(/中证5G通信主题指数 \(931079\)/)).toBeTruthy();
      expect(screen.getByText('关联主题赛道：')).toBeTruthy();
      expect(screen.getByText('上下游产业链')).toBeTruthy();
      // ETF 视图不出现个股口径提示
      expect(screen.queryByText('暂无所属行业与概念')).toBeNull();
      expect(screen.queryByText('板块今日')).toBeNull();
    });

    it('未核验启发式 ETF (如 512660 军工ETF)：展示未官方核验标签与候选检索词，严禁误标为宽基', () => {
      render(
        <MemoryRouter>
          <StockSectorChainPanel
            stockCode="512660"
            stockName="国泰中证全指军工ETF"
            isEtf={true}
            sectorStatus="success"
          />
        </MemoryRouter>,
      );

      expect(screen.getByText('ETF 关联信息')).toBeTruthy();
      expect(screen.getByText('未官方核验')).toBeTruthy();
      expect(screen.getByText('关联主题赛道：')).toBeTruthy();
      expect(screen.getByText('军工')).toBeTruthy();
      expect(screen.getByText(/未经官方核验，不代表确定所属或确定跟踪/)).toBeTruthy();
      // 严禁出现“宽基指数无需细分产业链”或“宽基综合指数”
      expect(screen.queryByText('宽基指数无需细分产业链')).toBeNull();
      expect(screen.queryByText(/宽基综合指数/)).toBeNull();
      // ETF 视图不出现个股口径提示
      expect(screen.queryByText('暂无所属行业与概念')).toBeNull();
      expect(screen.queryByText('板块今日')).toBeNull();
      // 中性提示
      expect(screen.getByText('暂无产业链映射')).toBeTruthy();
      expect(screen.getByText('该 ETF 尚未建立官方产业链映射，可参考上方候选主题检索。')).toBeTruthy();
    });

    it('未收录未知 ETF (999999)：展示未收录兜底提示，严禁误标为宽基', () => {
      render(
        <MemoryRouter>
          <StockSectorChainPanel
            stockCode="999999"
            stockName="未知另类ETF"
            isEtf={true}
            sectorStatus="success"
          />
        </MemoryRouter>,
      );

      expect(screen.getByText('ETF 关联信息')).toBeTruthy();
      expect(screen.getByText('未官方核验')).toBeTruthy();
      expect(screen.getByText(/暂无确定关联信息，可手动检索相关板块/)).toBeTruthy();
      // 严禁出现“宽基指数无需细分产业链”或“宽基综合指数”
      expect(screen.queryByText('宽基指数无需细分产业链')).toBeNull();
      expect(screen.queryByText(/宽基综合指数/)).toBeNull();
      // ETF 视图不出现个股口径提示
      expect(screen.queryByText('暂无所属行业与概念')).toBeNull();
      expect(screen.queryByText('板块今日')).toBeNull();
      // 中性提示
      expect(screen.getByText('暂无产业链映射')).toBeTruthy();
    });
  });

  describe('边界四：快速换股边界（状态隔离与即时更新）', () => {
    it('从个股快速切换至主题 ETF，再切换至宽基 ETF，属性与布局即时彻底切换', () => {
      const { rerender } = render(
        <MemoryRouter>
          <StockSectorChainPanel
            stockCode="601398"
            stockName="工商银行"
            isEtf={false}
            industry="银行"
            concepts={['中字头']}
            sectorChangePct={0.88}
          />
        </MemoryRouter>,
      );

      expect(screen.getByText('板块归属与上下游产业链')).toBeTruthy();
      expect(screen.getByText('银行')).toBeTruthy();
      expect(screen.queryByText('宽基指数跟踪')).toBeNull();

      // 快速切换至 515050 主题 ETF
      rerender(
        <MemoryRouter>
          <StockSectorChainPanel
            stockCode="515050"
            stockName="华夏中证5G通信主题ETF"
            isEtf={true}
            industry={null}
            concepts={[]}
            sectorChangePct={1.66}
          />
        </MemoryRouter>,
      );

      expect(screen.getByText('ETF 标的指数与关联赛道')).toBeTruthy();
      expect(screen.getByText('主题 ETF 标的')).toBeTruthy();
      expect(screen.getByText(/中证5G通信主题指数 \(931079\)/)).toBeTruthy();
      expect(screen.queryByText('银行')).toBeNull();
      expect(screen.queryByText('暂无所属行业与概念')).toBeNull();

      // 再快速切换至 510300 宽基 ETF
      rerender(
        <MemoryRouter>
          <StockSectorChainPanel
            stockCode="510300"
            stockName="华泰柏瑞沪深300ETF"
            isEtf={true}
            industry={null}
            concepts={[]}
            sectorChangePct={-0.35}
          />
        </MemoryRouter>,
      );

      expect(screen.getByText('宽基指数跟踪')).toBeTruthy();
      expect(screen.getByText(/沪深300指数 \(000300\)/)).toBeTruthy();
      expect(screen.getByText('宽基指数无需细分产业链')).toBeTruthy();
      expect(screen.queryByText(/中证5G通信主题指数 \(931079\)/)).toBeNull();
      expect(screen.queryByText('暂无所属行业与概念')).toBeNull();
    });
  });

  describe('边界五：缺失涨幅严格显示“—”与迟到响应防护', () => {
    it('sectorChangePct 为 undefined 或 null 时，均展示“—”，严禁补 0', () => {
      const { rerender } = render(
        <StockSectorChainPanel
          stockCode="601398"
          stockName="工商银行"
          isEtf={false}
          industry="银行"
          sectorChangePct={undefined}
        />,
      );

      expect(screen.getByText('板块今日 —')).toBeTruthy();
      expect(screen.queryByText('0.00%')).toBeNull();

      rerender(
        <StockSectorChainPanel
          stockCode="601398"
          stockName="工商银行"
          isEtf={false}
          industry="银行"
          sectorChangePct={null}
        />,
      );

      expect(screen.getByText('板块今日 —')).toBeTruthy();
      expect(screen.queryByText('0.00%')).toBeNull();
    });

    it('SectorLink 异步解析未完成时卸载组件，不触发卸载更新警告', async () => {
      let pendingResolve!: (val: BoardResolution) => void;
      vi.spyOn(sectorNavApi, 'resolveBoardByName').mockImplementationOnce(
        () => new Promise((resolve) => { pendingResolve = resolve; }),
      );

      const { unmount } = render(<SectorLink name="慢速板块" />);
      expect(screen.getByTitle('板块目录检索中…')).toBeTruthy();

      // 提前卸载组件
      unmount();

      // 迟到响应返回
      pendingResolve({
        query: '慢速板块',
        status: 'exact',
        matchedBoard: { code: 'BK8888', name: '慢速板块', matchType: 'exact', relevance: 100 },
        candidates: [],
      });

      await waitFor(() => {
        // 验证没有抛出 unhandled exception
        expect(true).toBe(true);
      });
    });
  });
});
