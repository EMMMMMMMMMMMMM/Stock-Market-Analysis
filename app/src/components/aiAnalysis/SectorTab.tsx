/**
 * 轻量量化 + AI 分析闭环 v2.2 - 板块与身位 Tab (SectorTab)
 * 依据 11_上层：展示领涨/中军身位打分及板块共振关系
 */

import React from 'react';
import { Card, Progress, Typography, Tag, Space, Alert } from 'antd';
import { ApartmentOutlined, CrownOutlined } from '@ant-design/icons';
import type { AnalysisSnapshot } from '../../core/quant';

const { Text } = Typography;

interface SectorTabProps {
  snapshot: AnalysisSnapshot;
}

const RESONANCE_MAP: Record<string, { label: string; color: string; desc: string }> = {
  stock_leads_sector: { label: '个股领跑板块', color: 'volcano', desc: '个股超额收益跑赢板块，进攻主动性极强' },
  sector_drives_stock: { label: '板块带动个股', color: 'blue', desc: '板块整体强势上攻，个股跟随大势贝塔共振' },
  synchronous: { label: '健康同步共振', color: 'green', desc: '双方节奏高度吻合，量价良性匹配' },
  independent: { label: '个股独立走强', color: 'purple', desc: '所属板块偏弱但个股独立走强，谨防孤军深入' },
  divergent: { label: '走势明显背离', color: 'orange', desc: '个股与板块方向脱节或严重背离' },
};

export const SectorTab: React.FC<SectorTabProps> = ({ snapshot }) => {
  const m = snapshot.metrics || {};
  const leaderScore = typeof m.leaderScore === 'number' ? m.leaderScore : 0;
  const centerScore = typeof m.centerScore === 'number' ? m.centerScore : 0;
  const roleType = m.roleType as string || 'unknown';
  const resonance = (m.resonanceState as string) || 'synchronous';
  const resonanceConfig = RESONANCE_MAP[resonance] || RESONANCE_MAP.synchronous;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* 板块联动与共振大卡片 */}
      <Card
        title={
          <Space>
            <ApartmentOutlined style={{ color: '#63b3ed' }} />
            <span style={{ color: '#e2e8f0', fontSize: 14 }}>板块联动与共振判定</span>
          </Space>
        }
        style={{ background: '#1a1f2c', borderColor: '#2d3748' }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
          <div>
            <Text style={{ color: '#a0aec0', fontSize: 12 }}>共振状态</Text>
            <div style={{ marginTop: 4 }}>
              <Tag color={resonanceConfig.color} style={{ fontSize: 14, padding: '3px 10px' }}>
                {resonanceConfig.label}
              </Tag>
            </div>
          </div>
          {snapshot.sectorCode && (
            <div style={{ textAlign: 'right' }}>
              <Text style={{ color: '#a0aec0', fontSize: 12 }}>归属主导板块</Text>
              <div style={{ marginTop: 4 }}>
                <Text style={{ color: '#63b3ed', fontWeight: 600 }}>{snapshot.sectorCode}</Text>
              </div>
            </div>
          )}
        </div>
        <Alert
          message={resonanceConfig.desc}
          type="info"
          showIcon
          style={{ background: '#141824', borderColor: '#2d3748', color: '#cbd5e0' }}
        />
      </Card>

      {/* 身位识别与打分 */}
      <Card
        title={
          <Space>
            <CrownOutlined style={{ color: '#ecc94b' }} />
            <span style={{ color: '#e2e8f0', fontSize: 14 }}>身位识别与承载模型 (Role Score)</span>
          </Space>
        }
        style={{ background: '#1a1f2c', borderColor: '#2d3748' }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
              <Text style={{ color: '#e2e8f0' }}>领涨龙头评分 (Leader)</Text>
              <Text style={{ color: '#e2e8f0', fontWeight: 600 }}>{leaderScore} / 100</Text>
            </div>
            <Progress
              percent={leaderScore}
              strokeColor={{ '0%': '#f56565', '100%': '#ed8936' }}
              showInfo={false}
            />
            <Text style={{ color: '#718096', fontSize: 11 }}>超额RS、连贯性、新高突破与涨停连板综合加权</Text>
          </div>

          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
              <Text style={{ color: '#e2e8f0' }}>中军核心评分 (Center)</Text>
              <Text style={{ color: '#e2e8f0', fontWeight: 600 }}>{centerScore} / 100</Text>
            </div>
            <Progress
              percent={centerScore}
              strokeColor={{ '0%': '#3182ce', '100%': '#63b3ed' }}
              showInfo={false}
            />
            <Text style={{ color: '#718096', fontSize: 11 }}>大市值体量、成交额沉淀、趋势稳定性与同步率</Text>
          </div>

          <div style={{ marginTop: 8, padding: 10, background: '#141824', borderRadius: 6 }}>
            <Text style={{ color: '#a0aec0', fontSize: 12 }}>判定建议身位：</Text>
            <Tag color="cyan" style={{ marginLeft: 8 }}>
              {roleType === 'leader' ? '领涨标杆' : (roleType === 'center' ? '大容量中军' : '常规跟随/独立')}
            </Tag>
          </div>
        </div>
      </Card>
    </div>
  );
};
