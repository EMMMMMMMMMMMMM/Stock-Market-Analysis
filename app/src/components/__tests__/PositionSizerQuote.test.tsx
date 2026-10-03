// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PositionSizer from '../PositionSizer';

vi.mock('antd', () => ({
  InputNumber: ({ value, onChange, ...props }: { value: number | null; onChange: (value: number | null) => void }) =>
    <input aria-label="数值" value={value ?? ''} onChange={(event) => onChange(event.target.value === '' ? null : Number(event.target.value))} {...props} />,
  Select: () => null,
}));
vi.mock('@ant-design/icons', () => ({ SyncOutlined: () => null }));
vi.mock('../../stores/position', () => ({
  usePositionConfig: () => ({ capital: 100_000, riskPct: 1, setCapital: vi.fn(), setRiskPct: vi.fn() }),
  tierSizeOf: () => null,
}));
vi.mock('../../stores/account', () => ({ useAccount: (selector: (state: { accounts: never[] }) => unknown) => selector({ accounts: [] }) }));

afterEach(() => cleanup());

describe('仓位计算器报价失效', () => {
  it('自动入场价随有效报价清空与恢复，手动报价保持用户输入', () => {
    const view = render(<PositionSizer code="600519" price={100} stop={90} />);
    const entry = screen.getAllByLabelText('数值')[2] as HTMLInputElement;
    expect(entry.value).toBe('100');
    view.rerender(<PositionSizer code="600519" price={null} stop={90} />);
    expect(entry.value).toBe('');
    expect(screen.getByText('请填写账户资金与入场价')).toBeTruthy();
    view.rerender(<PositionSizer code="600519" price={101} stop={90} />);
    expect(entry.value).toBe('101');
    fireEvent.change(entry, { target: { value: '95' } });
    view.rerender(<PositionSizer code="600519" price={null} stop={90} />);
    expect(entry.value).toBe('95');
    fireEvent.click(screen.getByText('用现价重置'));
    expect(entry.value).toBe('');
  });
});
