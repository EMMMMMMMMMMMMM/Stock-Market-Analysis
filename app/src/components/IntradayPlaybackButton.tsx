import { useEffect, useState } from 'react';
import { Button, Tooltip } from 'antd';
import { CaretRightOutlined } from '@ant-design/icons';
import type { IntradayItem } from '../core/types';
import { canPlayIntradayAfterClose } from '../core/intradayInsight';

interface Props { data: IntradayItem[]; available: boolean; onPlay: () => void }

export default function IntradayPlaybackButton({ data, available, onPlay }: Props) {
  const [afterClose, setAfterClose] = useState(() => canPlayIntradayAfterClose(new Date(), data));
  useEffect(() => {
    const check = () => setAfterClose(canPlayIntradayAfterClose(new Date(), data));
    check();
    // 独立检查收盘边界，行情停止轮询后也能及时开放按钮。
    const timer = setInterval(check, 1_000);
    return () => clearInterval(timer);
  }, [data]);

  return <Tooltip title="收盘后分时播放动效">
    <span style={{ display: 'inline-flex' }}>
      <Button size="small" icon={<CaretRightOutlined />} aria-label="收盘后分时播放动效"
        disabled={!available || !afterClose} onClick={() => {
          if (available && canPlayIntradayAfterClose(new Date(), data)) onPlay();
        }} />
    </span>
  </Tooltip>;
}
