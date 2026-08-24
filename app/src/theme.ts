import { theme } from 'antd';
import type { ThemeConfig } from 'antd';

/**
 * AntD 深色金融终端主题配置
 * 核心必须用 darkAlgorithm：浮层/悬停/选中态等派生色才会按暗色计算，
 * 否则下拉、气泡确认框等弹出层会出现亮色穿透
 */
export const darkTheme: ThemeConfig = {
  algorithm: theme.darkAlgorithm,
  token: {
    colorPrimary: '#4c8dff',
    colorBgContainer: '#141925',
    colorBgElevated: '#1a2130',
    colorBgLayout: '#0b0e14',
    colorText: '#e6eaf2',
    colorTextSecondary: '#8b93a7',
    colorBorder: '#232b3d',
    colorBorderSecondary: '#1c2436',
    borderRadius: 6,
    fontFamily: '-apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
  },
  components: {
    Menu: {
      itemBg: 'transparent',
      itemColor: '#8b93a7',
      itemSelectedColor: '#e6eaf2',
      itemSelectedBg: 'rgba(76, 141, 255, .14)',
      horizontalItemSelectedColor: '#4c8dff',
    },
    Table: {
      headerBg: '#1a2130',
      rowHoverBg: '#1a2130',
    },
    Modal: {
      contentBg: '#141925',
      headerBg: '#141925',
    },
    Select: {
      optionSelectedBg: 'rgba(76, 141, 255, .18)',
      optionActiveBg: '#232b3d',
    },
    Tabs: {
      itemSelectedColor: '#4c8dff',
      inkBarColor: '#4c8dff',
    },
  },
};
