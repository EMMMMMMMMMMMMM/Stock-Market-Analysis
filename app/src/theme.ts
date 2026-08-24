import type { ThemeConfig } from 'antd';

/**
 * AntD 深色金融终端主题配置
 * 颜色与 global.css 令牌保持一致
 */
export const darkTheme: ThemeConfig = {
  algorithm: undefined, // 不用 antd 暗色算法，手动对齐终端令牌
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
  },
};
