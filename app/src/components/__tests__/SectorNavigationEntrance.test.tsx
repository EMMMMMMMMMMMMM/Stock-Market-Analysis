// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SectorLink } from '../SectorLink';
import { StockSectorChainPanel } from '../StockSectorChainPanel';
import * as sectorNavApi from '../../api/sectorNavigation';

describe('T004: 板块入口与链接组件验收 (AC001 ~ AC005)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(sectorNavApi, 'resolveBoardByName').mockImplementation(async (name: string) => {
      if (name === '白酒') {
        return {
          query: name,
          status: 'exact',
          matchedBoard: { code: 'BK0475', name: '白酒', matchType: 'exact', relevance: 100 },
          candidates: [{ code: 'BK0475', name: '白酒', matchType: 'exact', relevance: 100 }],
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

  describe('AC001 & AC003: SectorLink 三态、跳转与消歧能力', () => {
    it('明确传入 code 时立即渲染为精确链接，并正确展示涨跌幅与支持键盘 Enter 跳转', async () => {
      const handleNav = vi.fn();
      render(
        <SectorLink
          name="白酒"
          code="BK0475"
          showChangePct={true}
          changePct={2.35}
          onNavigate={handleNav}
        />,
      );

      const link = screen.getByRole('link', { name: /白酒/ });
      expect(link).toBeTruthy();
      expect(link.getAttribute('href')).toBe('/sector/BK0475');
      expect(screen.getByText('+2.35%')).toBeTruthy();

      // 键盘操作响应
      fireEvent.keyDown(link, { key: 'Enter' });
      expect(handleNav).toHaveBeenCalledWith('BK0475', '白酒');
    });

    it('涨跌幅缺失时显示“—”，严禁以 0 补齐伪造', async () => {
      render(
        <SectorLink
          name="银行"
          code="BK0475"
          showChangePct={true}
          changePct={null}
        />,
      );

      expect(screen.getByText('—')).toBeTruthy();
      expect(screen.queryByText('0.00%')).toBeNull();
      expect(screen.queryByText('+0.00%')).toBeNull();
    });

    it('未提供 code 时异步消歧解析：单一命中白酒时转换为 exact 链接', async () => {
      vi.spyOn(sectorNavApi, 'resolveBoardByName').mockResolvedValueOnce({
        query: '白酒',
        status: 'exact',
        matchedBoard: { code: 'BK0475', name: '白酒', matchType: 'exact', relevance: 100 },
        candidates: [{ code: 'BK0475', name: '白酒', matchType: 'exact', relevance: 100 }],
      });

      render(<SectorLink name="白酒" />);

      // 等待异步解析完成
      await waitFor(() => {
        const link = screen.getByRole('link', { name: /白酒/ });
        expect(link.getAttribute('href')).toBe('/sector/BK0475');
      });
    });

    it('多候选匹配时绝不静默跳转第一项，展示候选并在选择后导航', async () => {
      const handleNav = vi.fn();
      vi.spyOn(sectorNavApi, 'resolveBoardByName').mockResolvedValueOnce({
        query: '服务器/PCB',
        status: 'ambiguous',
        matchedBoard: null,
        candidates: [
          { code: 'BK0800', name: '服务器', matchType: 'compound_split', relevance: 80 },
          { code: 'BK0900', name: 'PCB', matchType: 'compound_split', relevance: 80 },
        ],
        reason: '复合环节匹配到多个板块，需手动选择',
      });

      render(<SectorLink name="服务器/PCB" onNavigate={handleNav} />);

      const trigger = await screen.findByRole('button', { name: /多候选板块：服务器\/PCB/ });
      expect(trigger).toBeTruthy();

      // 点击展开多候选选择
      fireEvent.click(trigger);
      const optPcb = await screen.findByText('PCB');
      expect(optPcb).toBeTruthy();

      // 点击 PCB 选项
      fireEvent.click(optPcb);
      expect(handleNav).toHaveBeenCalledWith('BK0900', 'PCB');
    });

    it('无对应板块时客观呈现为普通文本，注明暂无对应板块指数，不虚构链接', async () => {
      vi.spyOn(sectorNavApi, 'resolveBoardByName').mockResolvedValueOnce({
        query: '未知小众原料',
        status: 'unmapped',
        matchedBoard: null,
        candidates: [],
        reason: '暂无对应板块指数',
      });

      render(<SectorLink name="未知小众原料" />);

      await waitFor(() => {
        expect(screen.queryByRole('link')).toBeNull();
        const unmapped = screen.getByTitle('暂无对应板块指数');
        expect(unmapped).toBeTruthy();
        expect(unmapped.textContent).toContain('未知小众原料');
      });
    });

    it('数据源检索失败时进入 error 态并展示重试按钮，重试成功后恢复 exact 链接', async () => {
      // 第一次失败，第二次重试成功
      vi.spyOn(sectorNavApi, 'resolveBoardByName')
        .mockRejectedValueOnce(new Error('网络连接超时 503'))
        .mockResolvedValueOnce({
          query: '白酒',
          status: 'exact',
          matchedBoard: { code: 'BK0475', name: '白酒', matchType: 'exact', relevance: 100 },
          candidates: [{ code: 'BK0475', name: '白酒', matchType: 'exact', relevance: 100 }],
        });

      render(<SectorLink name="白酒" />);

      // 等待进入 error 失败态并展示重试按钮，绝不伪装成 unmapped
      const retryBtn = await screen.findByRole('button', { name: /重试检索板块 白酒/ });
      expect(retryBtn).toBeTruthy();
      expect(screen.getByTitle('板块检索失败，点击重试')).toBeTruthy();

      // 点击重试按钮
      fireEvent.click(retryBtn);

      // 重试后成功恢复 exact 链接
      await waitFor(() => {
        const link = screen.getByRole('link', { name: /白酒/ });
        expect(link.getAttribute('href')).toBe('/sector/BK0475');
      });
    });
  });

  describe('AC001, AC002 & AC003: StockSectorChainPanel 组合与 ETF 分流', () => {
    it('普通个股（如工商银行）展示行业、概念与产业链环节链接', async () => {
      render(
        <StockSectorChainPanel
          stockCode="601398"
          stockName="工商银行"
          isEtf={false}
          industry="银行"
          concepts={['中字头', '破净股']}
          sectorChangePct={0.52}
          sectorStatus="success"
          chainLoaded={{ source: 'local', chain: [] }}
          chain={[
            {
              stage: '中游',
              title: '商业银行业务',
              items: ['储蓄存款吸收', '信贷配置与资产营运'],
            },
          ]}
        />,
      );

      expect(screen.getByText('板块归属与上下游产业链')).toBeTruthy();
      expect(screen.getByText('板块今日 +0.52%')).toBeTruthy();
      expect(screen.getByText('商业银行业务')).toBeTruthy();
      expect(screen.getByText('储蓄存款吸收')).toBeTruthy();
    });

    it('宽基 ETF（如 510300 沪深300）展示跟踪指数行情入口，不强行生成产业链', async () => {
      render(
        <StockSectorChainPanel
          stockCode="510300"
          stockName="华泰柏瑞沪深300ETF"
          isEtf={true}
          sectorStatus="success"
        />,
      );

      expect(screen.getByText('ETF 标的指数与关联赛道')).toBeTruthy();
      expect(screen.getByText('沪深300指数 (000300)')).toBeTruthy();
      expect(screen.getByText('宽基指数无需细分产业链')).toBeTruthy();
      expect(screen.queryByText('上下游产业链')).toBeNull();
    });

    it('主题 ETF（如 515050 5G通信ETF）展示标的指数、关联赛道及细分产业链', async () => {
      render(
        <StockSectorChainPanel
          stockCode="515050"
          stockName="华夏中证5G通信主题ETF"
          isEtf={true}
          sectorStatus="success"
          chain={[
            {
              stage: '上游',
              title: '通信元器件',
              items: ['5G通信', '光模块'],
            },
          ]}
        />,
      );

      expect(screen.getByText('中证5G通信主题指数 (931079)')).toBeTruthy();
      expect(screen.getByText('关联主题赛道：')).toBeTruthy();
      expect(screen.getByText('上下游产业链')).toBeTruthy();
      expect(screen.getByText('通信元器件')).toBeTruthy();
    });

    it('三态与失败重试：sectorStatus 为 error 时展示重试按钮并响应点击', async () => {
      const handleRetry = vi.fn();
      render(
        <StockSectorChainPanel
          stockCode="600519"
          stockName="贵州茅台"
          sectorStatus="error"
          sectorError="网络连接失败"
          onRetrySector={handleRetry}
        />,
      );

      expect(screen.getByText('板块数据获取失败')).toBeTruthy();
      expect(screen.getByText('(网络连接失败)')).toBeTruthy();
      const retryBtn = screen.getByRole('button', { name: /重\s*试/ });
      fireEvent.click(retryBtn);
      expect(handleRetry).toHaveBeenCalledTimes(1);
    });
  });
});
