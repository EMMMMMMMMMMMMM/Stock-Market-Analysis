/**
 * 待复盘残差抽屉组件 (DisciplineResidualDrawer.tsx)
 * 职责：
 * 1. 展开展示已闭环但无法落入主归因的计划清单；
 * 2. 严守项目红线：绝对不展示金额、收益率或算法胜负裁定。
 */

import React from 'react';
import { Drawer, Table } from 'antd';
import type { ColumnsType } from 'antd/es/table';

interface ResidualItem {
  planId: string;
  code: string;
  codeName?: string;
  note: string;
}

interface DisciplineResidualDrawerProps {
  open: boolean;
  onClose: () => void;
  residualList: ResidualItem[];
}

export const DisciplineResidualDrawer: React.FC<DisciplineResidualDrawerProps> = ({
  open,
  onClose,
  residualList,
}) => {
  const columns: ColumnsType<ResidualItem> = [
    {
      title: '计划 ID',
      dataIndex: 'planId',
      key: 'planId',
      width: 140,
      render: (t: string) => <span style={{ fontFamily: 'monospace', fontSize: 11 }}>{t}</span>,
    },
    {
      title: '标的',
      key: 'code',
      width: 130,
      render: (_: any, r: ResidualItem) => (
        <span>
          <strong style={{ marginRight: 4 }}>{r.codeName || r.code}</strong>
          <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>{r.code}</span>
        </span>
      ),
    },
    {
      title: '残差特征说明',
      dataIndex: 'note',
      key: 'note',
      render: (t: string) => <span style={{ color: 'var(--text-faint)' }}>{t}</span>,
    },
  ];

  return (
    <Drawer
      title="待复盘残差清单（仅清单记录，不作金额与算法成败裁定）"
      open={open}
      onClose={onClose}
      size={480}
    >
      <div style={{ marginBottom: 12, fontSize: 12, color: 'var(--text-faint)', lineHeight: 1.6 }}>
        说明：本清单记录当月已进入终态但未落入「系统漏扫、执行摩擦、人工干预、AI 未复核」四大主归因的计划，
        用于月末人工对账，绝不作为算法优劣判断依据。
      </div>
      <Table
        dataSource={residualList}
        columns={columns}
        rowKey="planId"
        size="small"
        pagination={{ pageSize: 8, size: 'small' }}
        locale={{ emptyText: '当月暂无待复盘残差计划' }}
      />
    </Drawer>
  );
};
