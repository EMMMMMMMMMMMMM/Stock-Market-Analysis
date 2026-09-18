import { useEffect, useState } from 'react';
import { Modal, Button, Checkbox, Select, Spin, message } from 'antd';
import { ImportOutlined, ReloadOutlined } from '@ant-design/icons';
import {
  fetchSectorRadarList,
  fetchSectorStocksWithRoles,
  type SectorRadarCardData,
  type SectorMemberWithRole,
} from '../api/marketPanels';
import { LIFECYCLE_META } from '../core/lifecycle';
import { MAINLINE_DESC } from '../core/sectorRadar';
import { useWatchlist } from '../stores/watchlist';

interface Props {
  open: boolean;
  onCancel: () => void;
}

/** 观察视角切换定义 */
const RADAR_TABS = [
  { key: 'all', label: '全部板块' },
  { key: 'mainline', label: '主线候选' },
  { key: 'new_starter', label: '新起爆' },
  { key: 'persistent', label: '强持续' },
  { key: 'active', label: '高活跃' },
];

/**
 * 从强势板块雷达导入候选至自选/观察池弹窗
 * 设计方案 v1.1 第十七节 StockCenter 协同：支持批量勾选各核心身位个股导入
 */
export default function ImportFromRadarModal({ open, onCancel }: Props) {
  const { groups, addStock } = useWatchlist();
  const [boardKind, setBoardKind] = useState<'industry' | 'concept'>('industry');
  const [activeTab, setActiveTab] = useState('mainline');
  
  // 板块列表状态
  const [boards, setBoards] = useState<SectorRadarCardData[]>([]);
  const [boardsLoading, setBoardsLoading] = useState(false);
  const [boardsErr, setBoardsErr] = useState(false);

  // 选中的板块
  const [selectedBoard, setSelectedBoard] = useState<SectorRadarCardData | null>(null);

  // 板块成分股与身位状态
  const [members, setMembers] = useState<SectorMemberWithRole[]>([]);
  const [membersLoading, setMembersLoading] = useState(false);

  // 勾选的代码
  const [checkedCodes, setCheckedCodes] = useState<string[]>([]);
  // 目标分组（默认「观察池」）
  const [targetGroup, setTargetGroup] = useState<string>('观察池');

  // 加载板块雷达
  const loadBoards = () => {
    setBoardsLoading(true);
    setBoardsErr(false);
    fetchSectorRadarList(boardKind, activeTab)
      .then((data) => {
        setBoards(data);
        if (data.length > 0) {
          setSelectedBoard(data[0]);
        } else {
          setSelectedBoard(null);
        }
      })
      .catch(() => setBoardsErr(true))
      .finally(() => setBoardsLoading(false));
  };

  useEffect(() => {
    if (open) {
      loadBoards();
      setCheckedCodes([]);
    }
  }, [open, boardKind, activeTab]);

  // 加载当前选中板块的核心成员
  useEffect(() => {
    if (!selectedBoard) {
      setMembers([]);
      return;
    }
    setMembersLoading(true);
    fetchSectorStocksWithRoles(selectedBoard.boardCode, 20)
      .then((res) => {
        setMembers(res);
        // 默认选中前两名核心（如情绪核心与容量核心）
        const defaultSelected = res.slice(0, 2).map((m) => m.code);
        setCheckedCodes((prev) => Array.from(new Set([...prev, ...defaultSelected])));
      })
      .catch(() => setMembers([]))
      .finally(() => setMembersLoading(false));
  }, [selectedBoard]);

  // 勾选/反选单只
  const toggleCode = (code: string) => {
    setCheckedCodes((prev) =>
      prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code]
    );
  };

  // 全选/全不选当前板块成分
  const handleSelectAllCurrent = (checked: boolean) => {
    const curCodes = members.map((m) => m.code);
    if (checked) {
      setCheckedCodes((prev) => Array.from(new Set([...prev, ...curCodes])));
    } else {
      setCheckedCodes((prev) => prev.filter((c) => !curCodes.includes(c)));
    }
  };

  // 提交批量导入
  const handleImport = () => {
    if (checkedCodes.length === 0) {
      message.warning('请先勾选待导入的候选股');
      return;
    }

    let count = 0;
    // 从已加载的 members 中查找或使用已知的代码名称
    for (const code of checkedCodes) {
      const found = members.find((m) => m.code === code);
      const name = found ? found.name : code;
      addStock({
        code,
        name,
        group: targetGroup === '默认全部' ? '' : targetGroup,
        signal: null,
      });
      count++;
    }

    message.success(`已成功导入 ${count} 只候选股票至「${targetGroup}」`);
    onCancel();
  };

  const groupOptions = [
    { label: '观察池（推荐）', value: '观察池' },
    { label: '默认全部（不分组）', value: '默认全部' },
    ...groups.filter((g) => g !== '观察池').map((g) => ({ label: g, value: g })),
  ];

  return (
    <Modal
      title={
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <ImportOutlined style={{ color: 'var(--accent-color)' }} />
          <span>从强势板块雷达导入候选</span>
        </div>
      }
      open={open}
      onCancel={onCancel}
      width={780}
      footer={[
        <div
          key="footer-row"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            width: '100%',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 13, color: 'var(--text-faint)' }}>目标自选分组:</span>
            <Select
              style={{ width: 140 }}
              size="small"
              value={targetGroup}
              options={groupOptions}
              onChange={(val) => setTargetGroup(val)}
            />
            <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>
              已勾选 <b style={{ color: 'var(--accent-color)' }}>{checkedCodes.length}</b> 只
            </span>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button onClick={onCancel}>取消</Button>
            <Button
              type="primary"
              disabled={checkedCodes.length === 0}
              onClick={handleImport}
            >
              一键导入自选
            </Button>
          </div>
        </div>,
      ]}
    >
      <div style={{ marginBottom: 12, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', gap: 6 }}>
          <Button
            size="small"
            type={boardKind === 'industry' ? 'primary' : 'default'}
            onClick={() => setBoardKind('industry')}
          >
            行业板块
          </Button>
          <Button
            size="small"
            type={boardKind === 'concept' ? 'primary' : 'default'}
            onClick={() => setBoardKind('concept')}
          >
            概念题材
          </Button>
        </div>

        <div style={{ display: 'flex', gap: 4 }}>
          {RADAR_TABS.map((t) => (
            <Button
              key={t.key}
              size="small"
              type={activeTab === t.key ? 'dashed' : 'text'}
              style={{
                color: activeTab === t.key ? 'var(--accent-color)' : 'var(--text-faint)',
                borderColor: activeTab === t.key ? 'var(--accent-color)' : 'transparent',
              }}
              onClick={() => setActiveTab(t.key)}
            >
              {t.label}
            </Button>
          ))}
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '260px 1fr', gap: 12, minHeight: 380 }}>
        {/* 左侧：板块列表 */}
        <div
          style={{
            borderRight: '1px solid var(--border-color)',
            paddingRight: 10,
            overflowY: 'auto',
            maxHeight: 380,
          }}
        >
          {boardsLoading ? (
            <div style={{ textAlign: 'center', padding: '50px 0', color: 'var(--text-faint)' }}>
              <Spin size="small" /> 板块雷达扫描中…
            </div>
          ) : boardsErr ? (
            <div style={{ textAlign: 'center', padding: '40px 0', color: 'var(--text-faint)' }}>
              <div>数据拉取失败</div>
              <Button size="small" icon={<ReloadOutlined />} onClick={loadBoards} style={{ marginTop: 8 }}>
                重试
              </Button>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {boards.map((b) => {
                const isSelected = selectedBoard?.boardCode === b.boardCode;
                return (
                  <div
                    key={b.boardCode}
                    onClick={() => setSelectedBoard(b)}
                    style={{
                      padding: '8px 10px',
                      borderRadius: 4,
                      cursor: 'pointer',
                      background: isSelected ? 'rgba(74, 222, 128, 0.1)' : 'rgba(255, 255, 255, 0.02)',
                      border: isSelected ? '1px solid var(--accent-color)' : '1px solid transparent',
                      transition: 'all 0.15s ease',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ fontWeight: isSelected ? 600 : 400 }}>{b.boardName}</span>
                      <span className={`num ${b.changePct >= 0 ? 'up' : 'down'}`} style={{ fontSize: 13 }}>
                        {b.changePct >= 0 ? '+' : ''}
                        {b.changePct.toFixed(2)}%
                      </span>
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        marginTop: 4,
                        fontSize: 11,
                        color: 'var(--text-faint)',
                      }}
                    >
                      <span>综合 {b.totalScore}分</span>
                      <span>{LIFECYCLE_META[b.lifecycle.currentStage]?.label ?? '未知'}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 右侧：板块成员与身位矩阵勾选 */}
        <div style={{ overflowY: 'auto', maxHeight: 380, paddingLeft: 4 }}>
          {selectedBoard ? (
            <>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginBottom: 10,
                  paddingBottom: 6,
                  borderBottom: '1px solid var(--border-color)',
                }}
              >
                <div>
                  <b style={{ fontSize: 14 }}>{selectedBoard.boardName}</b>
                  <span className="tag tag-accent" style={{ marginLeft: 8 }}>
                    {MAINLINE_DESC[selectedBoard.mainlineType]?.label ?? '观察'}
                  </span>
                  <span style={{ fontSize: 12, color: 'var(--text-faint)', marginLeft: 8 }}>
                    成交 {selectedBoard.amount}亿 · 上涨比{' '}
                    {Math.round((selectedBoard.upCount / (selectedBoard.upCount + selectedBoard.downCount || 1)) * 100)}%
                  </span>
                </div>
                <Checkbox
                  onChange={(e) => handleSelectAllCurrent(e.target.checked)}
                  checked={
                    members.length > 0 && members.every((m) => checkedCodes.includes(m.code))
                  }
                  indeterminate={
                    members.some((m) => checkedCodes.includes(m.code)) &&
                    !members.every((m) => checkedCodes.includes(m.code))
                  }
                >
                  本组全选
                </Checkbox>
              </div>

              {membersLoading ? (
                <div style={{ textAlign: 'center', padding: '40px 0', color: 'var(--text-faint)' }}>
                  <Spin size="small" /> 正在识别板块核心身位…
                </div>
              ) : members.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '40px 0', color: 'var(--text-faint)' }}>
                  暂无成分股信息
                </div>
              ) : (
                <table className="stock-table" style={{ fontSize: 12 }}>
                  <thead>
                    <tr>
                      <th style={{ width: 40 }}>选择</th>
                      <th>代码</th>
                      <th>名称</th>
                      <th>身位角色</th>
                      <th className="num">涨跌幅</th>
                      <th className="num">成交额</th>
                    </tr>
                  </thead>
                  <tbody>
                    {members.map((m) => {
                      const isChecked = checkedCodes.includes(m.code);
                      return (
                        <tr
                          key={m.code}
                          style={{
                            cursor: 'pointer',
                            background: isChecked ? 'rgba(74, 222, 128, 0.05)' : 'transparent',
                          }}
                          onClick={() => toggleCode(m.code)}
                        >
                          <td>
                            <Checkbox checked={isChecked} onChange={() => toggleCode(m.code)} />
                          </td>
                          <td className="num">{m.code}</td>
                          <td>{m.name}</td>
                          <td>
                            <span
                              className={`tag ${
                                m.role.role === 'emotion_core'
                                  ? 'tag-up'
                                  : m.role.role === 'capacity_core'
                                  ? 'tag-accent'
                                  : ''
                              }`}
                            >
                              {m.role.label}
                            </span>
                          </td>
                          <td className={`num ${m.changePct >= 0 ? 'up' : 'down'}`}>
                            {m.changePct >= 0 ? '+' : ''}
                            {m.changePct.toFixed(2)}%
                          </td>
                          <td className="num">{m.amount}亿</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </>
          ) : (
            <div style={{ textAlign: 'center', padding: '50px 0', color: 'var(--text-faint)' }}>
              请在左侧选择板块以查看核心候选
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
