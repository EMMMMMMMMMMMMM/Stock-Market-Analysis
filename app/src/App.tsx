import { Routes, Route, Navigate } from 'react-router-dom';
import MainLayout from './layouts/MainLayout';
import Dashboard from './pages/Dashboard';
import StockCenter from './pages/StockCenter';
import StockDetail from './pages/StockDetail';
import SectorDetail from './pages/SectorDetail';
import Alerts from './pages/Alerts';
import Account from './pages/Account';
import Workbench from './pages/Workbench';
import Report from './pages/Report';
import ModelSettings from './pages/ModelSettings';
import ShortTerm from './pages/ShortTerm';

/** 全站路由：七大板块 + 板块详情 */
export default function App() {
  return (
    <Routes>
      <Route element={<MainLayout />}>
        <Route path="/" element={<Dashboard />} />
        <Route path="/stock" element={<StockCenter />} />
        <Route path="/stock/:code" element={<StockDetail />} />
        <Route path="/sector/:boardCode" element={<SectorDetail />} />
        <Route path="/alerts" element={<Alerts />} />
        <Route path="/account" element={<Account />} />
        <Route path="/workbench" element={<Workbench />} />
        <Route path="/short-term" element={<ShortTerm />} />
        <Route path="/report" element={<Report />} />
        <Route path="/model-settings" element={<ModelSettings />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
