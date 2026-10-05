// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import IntradayPlaybackButton from '../IntradayPlaybackButton';
import type { IntradayItem } from '../../core/types';

const data: IntradayItem[] = [{ time: '15:00', price: 10, avg: 10, volume: 10, prevClose: 10 }];
const label = '收盘后分时播放动效';
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('独立分时播放按钮门控', () => {
  it('未收盘禁用，跨过上海15点自动开放，不依赖行情刷新', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-30T06:59:59Z'));
    const onPlay = vi.fn();
    render(<IntradayPlaybackButton data={data} available onPlay={onPlay} />);
    const button = screen.getByRole('button', { name: label });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onPlay).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1_000));
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  it('已收盘但无数据、无近收盘点或数据失败均禁用', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-30T07:01:00Z'));
    const onPlay = vi.fn();
    const { rerender } = render(<IntradayPlaybackButton data={[]} available onPlay={onPlay} />);
    expect(screen.getByRole('button', { name: label })).toBeDisabled();
    rerender(<IntradayPlaybackButton data={[{ ...data[0], time: '14:54' }]} available onPlay={onPlay} />);
    expect(screen.getByRole('button', { name: label })).toBeDisabled();
    rerender(<IntradayPlaybackButton data={data} available={false} onPlay={onPlay} />);
    expect(screen.getByRole('button', { name: label })).toBeDisabled();
    expect(onPlay).not.toHaveBeenCalled();
  });

  it('时钟回到未收盘且界面尚未刷新时，点击仍被拦截', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-30T07:01:00Z'));
    const onPlay = vi.fn();
    render(<IntradayPlaybackButton data={data} available onPlay={onPlay} />);
    const button = screen.getByRole('button', { name: label });
    expect(button).toBeEnabled();
    vi.setSystemTime(new Date('2026-09-30T06:59:00Z'));
    fireEvent.click(button);
    expect(onPlay).not.toHaveBeenCalled();
  });
});
