import { Tooltip } from 'antd';
import { useAlerts } from '../stores/alerts';
import { surgeMarkOfTrade, type SurgeMark } from '../core/surgeAlerts';

/** 归因档位文案（纯事实表述，不含因果推断） */
const REL_TEXT: Record<SurgeMark['rel'], string> = {
  after: '异动后',
  before: '异动前',
  'same-day': '当日异动',
  'next-day': '昨异动',
};

/** Tooltip 说明：锚点事件摘要 + 档位语义（改版须与单测模板锁定同步） */
const REL_DESC: Record<SurgeMark['rel'], string> = {
  after: '异动时刻早于交易时刻，可能为看到异动后的手动操作',
  before: '交易时刻早于全部异动，明确排除异动驱动',
  'same-day': '同日异动但交易未记录时刻，先后不可辨',
  'next-day': '前一交易日异动、次日交易（复盘后处理路径）',
};

interface Props {
  trade: { code: string; time: string };
}

/**
 * 交易记录异动留痕徽标（归因护栏，设计方案 §3.6）
 * 渲染时查 alerts 事件表（零 schema 改动），无关联事件返回 null；
 * 徽标区分系统交易与异动后手动干预，保证 IS 样本归因清晰
 */
export default function SurgeDayBadge({ trade }: Props) {
  const events = useAlerts((s) => s.events);
  const mark = surgeMarkOfTrade(events, trade);
  if (!mark) return null;
  const arrow = mark.dir === 'up' ? '↑' : '↓';
  return (
    <Tooltip
      title={
        <div style={{ fontSize: 12, lineHeight: '18px' }}>
          <div>{mark.summary}</div>
          <div style={{ opacity: 0.75 }}>{REL_DESC[mark.rel]}{mark.count > 1 ? `（关联窗口内共 ${mark.count} 条）` : ''}</div>
        </div>
      }
    >
      <span
        style={{
          marginLeft: 6,
          fontSize: 10,
          padding: '0 5px',
          borderRadius: 8,
          whiteSpace: 'nowrap',
          cursor: 'default',
          color: mark.dir === 'up' ? '#ff6b5e' : '#4ec97e', // 方向箭头按 A 股涨红跌绿
          background: 'rgba(255, 210, 30, 0.14)',
          border: '1px solid rgba(255, 210, 30, 0.55)',
        }}
      >
        ⚡{REL_TEXT[mark.rel]}{mark.count > 1 ? `×${mark.count}` : ''} {arrow}
      </span>
    </Tooltip>
  );
}
