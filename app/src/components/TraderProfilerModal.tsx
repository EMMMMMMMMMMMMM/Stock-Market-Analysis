import { useState } from 'react';
import { Modal, Input, Button, Tabs, Spin } from 'antd';
import { HistoryOutlined, SearchOutlined, CheckCircleOutlined } from '@ant-design/icons';
import { runTraderProfilerForCodes } from '../api/marketPanels';
import type { TraderProfilerReport } from '../core/traderProfiler';
import { antd } from '../antd-static';

interface Props {
  open: boolean;
  initialCode?: string;
  onClose: () => void;
}

/**
 * 交易者操作反推速查器弹窗（设计方案 v1.1 第十九节）
 * 输入代码与日期，自动还原盘面情境 10 问与共同特征画像
 */
export default function TraderProfilerModal({ open, initialCode, onClose }: Props) {
  const [codesStr, setCodesStr] = useState(initialCode || '300308, 300502');
  const [dateStr, setDateStr] = useState('2026-09-15');
  const [loading, setLoading] = useState(false);
  const [report, setReport] = useState<TraderProfilerReport | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleRun = () => {
    const codes = codesStr
      .split(/[,，\s]+/)
      .map((c) => c.trim())
      .filter((c) => /^\d{6}$/.test(c));

    if (codes.length === 0) {
      antd.message.warning('请输入有效的 6 位股票代码（可逗号分隔多只）');
      return;
    }

    setLoading(true);
    setErrorMsg(null);
    runTraderProfilerForCodes(codes, dateStr)
      .then((res) => {
        setReport(res);
        setLoading(false);
      })
      .catch((err) => {
        setLoading(false);
        setErrorMsg(err.message || '未找到该日期的盘中全景快照数据');
        antd.message.error(`反推分析失败: ${err.message}`);
      });
  };

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      title={
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <HistoryOutlined />
          <span>TraderProfiler · 交易者操作反推速查器 (10问情境还原)</span>
        </div>
      }
      width={780}
    >
      {/* 顶部输入控制栏 */}
      <div style={{ display: 'flex', gap: 10, margin: '14px 0 16px', alignItems: 'center' }}>
        <Input
          placeholder="输入股票代码（如 300308, 300502）"
          value={codesStr}
          onChange={(e) => setCodesStr(e.target.value)}
          style={{ flex: 2 }}
        />
        <Input
          type="date"
          value={dateStr}
          onChange={(e) => setDateStr(e.target.value)}
          style={{ flex: 1 }}
        />
        <Button type="primary" icon={<SearchOutlined />} onClick={handleRun} loading={loading}>
          还原情境
        </Button>
      </div>

      {loading ? (
        <div style={{ padding: '40px 0', textAlign: 'center' }}>
          <Spin description="正在提取历史板块、身位、梯队并运行 10 问反推…" />
        </div>
      ) : !report ? (
        <div style={{ padding: '30px 20px', textAlign: 'center', fontSize: 13 }}>
          {errorMsg ? (
            <div style={{ color: 'var(--down-color)', background: 'rgba(255, 77, 79, 0.08)', padding: '14px 18px', borderRadius: 6, border: '1px solid rgba(255, 77, 79, 0.2)' }}>
              ⚠️ {errorMsg}
            </div>
          ) : (
            <div style={{ color: 'var(--text-faint)' }}>
              输入当时操作的 1~5 只股票代码与基准日期，系统将基于该交易日的真实盘中全景快照还原当时的板块、题材、身位、梯队及选股一致性。
            </div>
          )}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, maxHeight: '65vh', overflowY: 'auto' }}>
          {/* 第 9 问：共同特征提取画像 */}
          <div
            style={{
              padding: '12px 16px',
              background: 'rgba(255, 255, 255, 0.03)',
              borderRadius: 6,
              border: '1px solid rgba(255, 255, 255, 0.06)',
            }}
          >
            <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6, display: 'flex', alignItems: 'center', gap: 6 }}>
              <CheckCircleOutlined style={{ color: 'var(--accent-color)' }} />
              <span>⑨ 共同结构特征与选股画像提炼</span>
            </div>
            <div style={{ fontSize: 12, lineHeight: 1.6, color: 'var(--text)' }}>
              {report.q9_commonStructure.insightSummary}
            </div>
          </div>

          {/* 第 10 问：次日及后续验证 */}
          <div
            style={{
              padding: '10px 14px',
              background: 'rgba(255, 255, 255, 0.02)',
              borderRadius: 6,
              fontSize: 12,
            }}
          >
            <span style={{ fontWeight: 600, marginRight: 8 }}>⑩ 次日及后续市场验证:</span>
            <span>{report.overallValidationText}</span>
          </div>

          {/* 各股票 1~8 问详情 Tab */}
          <Tabs
            size="small"
            items={report.profiles.map((p) => ({
              key: p.code,
              label: `${p.name}(${p.code})`,
              children: (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 12, padding: '4px 2px' }}>
                  <div className="profile-row">
                    <b style={{ color: 'var(--text-faint)' }}>① 当时板块/题材：</b>
                    <span>{p.q1_themes}</span>
                  </div>
                  <div className="profile-row">
                    <b style={{ color: 'var(--text-faint)' }}>② 当时板块排名：</b>
                    <span>{p.q2_sectorRank}</span>
                  </div>
                  <div className="profile-row">
                    <b style={{ color: 'var(--text-faint)' }}>③ 量能与宽度：</b>
                    <span>{p.q3_volumeBreadth}</span>
                  </div>
                  <div className="profile-row">
                    <b style={{ color: 'var(--text-faint)' }}>④ 情绪与梯队：</b>
                    <span>{p.q4_sentimentLadder}</span>
                  </div>
                  <div className="profile-row">
                    <b style={{ color: 'var(--text-faint)' }}>⑤ 当时个股身位：</b>
                    <span className="tag tag-accent">{p.q5_stockRole}</span>
                  </div>
                  <div className="profile-row">
                    <b style={{ color: 'var(--text-faint)' }}>⑥ 当时量价位置：</b>
                    <span>{p.q6_priceLocation}</span>
                  </div>
                  <div className="profile-row">
                    <b style={{ color: 'var(--text-faint)' }}>⑦ 资金活跃方向：</b>
                    <span>{p.q7_capitalFlow}</span>
                  </div>
                  <div className="profile-row">
                    <b style={{ color: 'var(--text-faint)' }}>⑧ 题材生命周期：</b>
                    <span className="tag tag-up">{p.q8_lifecycle}</span>
                  </div>
                  <div className="profile-row" style={{ marginTop: 4 }}>
                    <b style={{ color: 'var(--text-faint)' }}>⑩ 个股跟踪验证：</b>
                    <span style={{ color: 'var(--accent-color)' }}>{p.q10_validation}</span>
                  </div>
                </div>
              ),
            }))}
          />
        </div>
      )}
    </Modal>
  );
}
