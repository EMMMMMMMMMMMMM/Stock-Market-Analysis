import { useEffect } from 'react';
import { Layout, Menu } from 'antd';
import {
  DashboardOutlined,
  StockOutlined,
  AlertOutlined,
  WalletOutlined,
  ScheduleOutlined,
  BarChartOutlined,
  SettingOutlined,
} from '@ant-design/icons';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import StaticBridge from '../components/StaticBridge';
import AlertEngine from '../components/AlertEngine';
import { useWatchlist } from '../stores/watchlist';
import { useAlerts } from '../stores/alerts';

const { Header, Content } = Layout;

const NAV_ITEMS = [
  { key: '/', icon: <DashboardOutlined />, label: '今日看板' },
  { key: '/stock', icon: <StockOutlined />, label: '个股中心' },
  { key: '/alerts', icon: <AlertOutlined />, label: '预警中心' },
  { key: '/account', icon: <WalletOutlined />, label: '账户交易' },
  { key: '/workbench', icon: <ScheduleOutlined />, label: '交易工作台' },
  { key: '/short-term', icon: <BarChartOutlined />, label: '短线研究' },
  { key: '/report', icon: <BarChartOutlined />, label: '策略报表' },
  { key: '/model-settings', icon: <SettingOutlined />, label: '模型设置' },
];

/** 全局布局：顶栏导航 + 内容区 */
export default function MainLayout() {
  const navigate = useNavigate();
  if (typeof window !== 'undefined') (window as any).__SPA_NAVIGATE__ = navigate;
  const { pathname } = useLocation();
  // 个股详情页高亮「个股中心」
  const activeKey = pathname.startsWith('/stock')
    ? '/stock'
    : pathname;

  // 启动同步：自选股/预警规则迁移到服务端（服务端常驻引擎的输入），失败回退本地缓存
  useEffect(() => {
    useWatchlist.getState().syncFromServer();
    useAlerts.getState().loadAll();
  }, []);

  return (
    <Layout style={{ minHeight: '100vh' }}>
      <Header
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 24,
          background: 'var(--panel)',
          borderBottom: '1px solid var(--border-soft)',
          position: 'sticky',
          top: 0,
          zIndex: 100,
          padding: '0 24px',
          height: 56,
          lineHeight: '56px',
        }}
      >
        <StaticBridge />
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 20 }}>📈</span>
          <span style={{ fontSize: 16, fontWeight: 700, letterSpacing: 0.5 }}>
            StockRadar
          </span>
          <span
            className="tag tag-accent"
            style={{ marginLeft: 4, fontSize: 11 }}
          >
            个人终端
          </span>
        </div>
        <Menu
          mode="horizontal"
          selectedKeys={[activeKey]}
          items={NAV_ITEMS}
          onClick={({ key }) => navigate(key)}
          style={{ flex: 1, minWidth: 0, background: 'transparent', borderBottom: 'none' }}
        />
        <span style={{ color: 'var(--text-faint)', fontSize: 12 }}>
          行情源：腾讯/东财公开接口
        </span>
      </Header>
      <Content>
        <AlertEngine />
        <Outlet />
      </Content>
    </Layout>
  );
}
