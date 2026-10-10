// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor, renderHook } from '@testing-library/react';
import { useEffect, useMemo, useState } from 'react';
import * as llmApi from '../../api/llm';
import { getChain, getChainAsync, hasLocalChain, type ChainResult } from '../../core/sector';

/**
 * 模拟 StockDetail 主产业链调用的组件封装
 * 严格按照 StockDetail.tsx:748-761 及 1448-1475 的真实调用与渲染逻辑
 */
function StockDetailChainSection({
  rawCode,
  name,
  sector,
}: {
  rawCode: string;
  name: string;
  sector: { industry?: string | null; concepts?: string[] } | null;
}) {
  const concepts = sector?.concepts ?? [];
  const industry = sector?.industry || null;
  const conceptKey = concepts.join(',');
  const chainInput = useMemo(
    () => ({ industry, concepts, stockName: name }),
    [industry, conceptKey, name]
  );
  // 产业链（#4B）：已知行业 + 概念统一输入，AI 缓存 → 本地字典 → LLM 生成 → 空兜底
  const [chainRes, setChainRes] = useState<{ code: string; data: ChainResult } | null>(null);
  useEffect(() => {
    let cancelled = false;
    getChainAsync({ industry, concepts, stockName: name })
      .then((data) => { if (!cancelled) setChainRes({ code: rawCode, data }); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [rawCode, industry, conceptKey, name]);
  const chainLoaded = chainRes?.code === rawCode ? chainRes.data : null;
  const chain = chainLoaded?.chain
    ?? (sector && hasLocalChain(chainInput) ? getChain(chainInput) : []);

  return (
    <div>
      <div className="chain-head">
        <span className="chain-label">上下游产业链</span>
        {chainLoaded && (
          <span className={`tag ${chainLoaded.source === 'ai' ? 'tag-accent' : chainLoaded.source === 'local' ? '' : 'tag-warn'}`}>
            {chainLoaded.source === 'ai' ? 'AI 生成' : chainLoaded.source === 'local' ? '本地字典' : '兜底'}
          </span>
        )}
      </div>
      {chain.length === 0 ? (
        <div className="empty-panel">
          <p>{chainLoaded?.source === 'fallback' || chainLoaded?.chain.length === 0
            ? '暂无该赛道产业链数据（大模型未配置或生成失败）'
            : '概念数据加载中，产业链分析稍后…'}</p>
        </div>
      ) : (
        <div className="chain-flow">
          {chain.map((node) => (
            <div className="chain-node" key={node.stage}>
              <div className="chain-stage">{node.stage}</div>
              <div className="chain-title">{node.title}</div>
              <div className="chain-items">
                {node.items.map((it) => (
                  <span key={it} className="chain-item">{it}</span>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

describe('StockDetail 产业链接入真实已知行业链路测试 (AC002)', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('模拟 sector={ industry:"银行", concepts:[] } 且 LLM 不可用，断言页面展示本地银行产业链而不是“LLM 未配置或生成失败”', async () => {
    // 模拟 LLM 抛出异常不可用
    vi.spyOn(llmApi, 'llmChat').mockRejectedValue(new Error('LLM 服务未配置或网络故障'));

    const { getByText, queryByText } = render(
      <StockDetailChainSection
        rawCode="601398"
        name="工商银行"
        sector={{ industry: '银行', concepts: [] }}
      />
    );

    // 等待渲染完成
    await waitFor(() => {
      expect(getByText('资金来源与金融科技')).toBeTruthy();
    });

    // 验证核心环节与本地字典标签展示
    expect(getByText('上游')).toBeTruthy();
    expect(getByText('储蓄存款吸收')).toBeTruthy();
    expect(getByText('信贷配置与资产营运')).toBeTruthy();
    expect(getByText('实体经济服务载体')).toBeTruthy();
    expect(getByText('本地字典')).toBeTruthy();

    // 核心断言：绝不呈现“LLM 未配置或生成失败”的误判文案
    expect(queryByText('暂无该赛道产业链数据（大模型未配置或生成失败）')).toBeNull();
  });

  it('东财返回带罗马数字后缀的行业「银行Ⅱ」且 concepts 为空时，规范化后仍命中本地产业链', async () => {
    vi.spyOn(llmApi, 'llmChat').mockRejectedValue(new Error('LLM 服务不可用'));

    const { getByText, queryByText } = render(
      <StockDetailChainSection
        rawCode="601398"
        name="工商银行"
        sector={{ industry: '银行Ⅱ', concepts: [] }}
      />
    );

    await waitFor(() => {
      expect(getByText('资金来源与金融科技')).toBeTruthy();
    });

    expect(getByText('本地字典')).toBeTruthy();
    expect(queryByText('暂无该赛道产业链数据（大模型未配置或生成失败）')).toBeNull();
  });

  it('Hook 层：测试 StockDetail 统一产业链状态派生逻辑', async () => {
    vi.spyOn(llmApi, 'llmChat').mockRejectedValue(new Error('LLM 不可用'));

    const sector = { industry: '银行', concepts: [] };
    const rawCode = '601398';
    const name = '工商银行';

    const { result } = renderHook(() => {
      const concepts = sector?.concepts ?? [];
      const industry = sector?.industry || null;
      const conceptKey = concepts.join(',');
      const chainInput = useMemo(
        () => ({ industry, concepts, stockName: name }),
        [industry, conceptKey, name]
      );
      const [chainRes, setChainRes] = useState<{ code: string; data: ChainResult } | null>(null);

      useEffect(() => {
        let cancelled = false;
        getChainAsync({ industry, concepts, stockName: name })
          .then((data) => { if (!cancelled) setChainRes({ code: rawCode, data }); })
          .catch(() => {});
        return () => { cancelled = true; };
      }, [rawCode, industry, conceptKey, name]);

      const chainLoaded = chainRes?.code === rawCode ? chainRes.data : null;
      const chain = chainLoaded?.chain
        ?? (sector && hasLocalChain(chainInput) ? getChain(chainInput) : []);

      return { chainLoaded, chain };
    });

    // 首帧：通过 hasLocalChain(chainInput) 即可同步取得本地链
    expect(result.current.chain.length).toBe(3);
    expect(result.current.chain[0].title).toBe('资金来源与金融科技');

    // 异步返回后：chainLoaded.source 为 local
    await waitFor(() => {
      expect(result.current.chainLoaded).not.toBeNull();
    });
    expect(result.current.chainLoaded?.source).toBe('local');
    expect(result.current.chainLoaded?.chain.length).toBe(3);
  });
});
