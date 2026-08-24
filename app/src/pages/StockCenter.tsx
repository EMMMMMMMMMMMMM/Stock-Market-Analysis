import { Fragment, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Modal, Form, Input, Select, Popconfirm, Button } from 'antd';
import { PlusOutlined, RightOutlined } from '@ant-design/icons';
import { useWatchlist } from '../stores/watchlist';
import { antd } from '../antd-static';
import { lookupName } from '../mock/dict';
import { genIntraday } from '../mock/data';
import IntradayChart from '../components/IntradayChart';

/** 个股中心 · 自选股列表入口 */
export default function StockCenter() {
  const navigate = useNavigate();
  const { stocks, addStock, removeStock } = useWatchlist();
  const [group, setGroup] = useState('全部');
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [form] = Form.useForm();
  // 行内展开分时图的股票代码集合（可同时展开多个，点击行切换）
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const toggle = (c: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(c)) next.delete(c);
      else next.add(c);
      return next;
    });
  };

  const groups = useMemo(
    () => ['全部', ...new Set(stocks.map((s) => s.group))],
    [stocks],
  );
  const list = group === '全部' ? stocks : stocks.filter((s) => s.group === group);

  /** 代码输入时自动解析名称 */
  const resolvedName = code.length === 6 ? lookupName(code) : undefined;
  const known = Boolean(resolvedName);

  const onSubmit = async () => {
    const v = await form.validateFields();
    const name = (known ? resolvedName : v.name) as string;
    addStock({
      code: v.code,
      name,
      price: 10 + Math.random() * 90,
      changePct: +(Math.random() * 6 - 3).toFixed(2),
      volumeRatio: +(0.5 + Math.random() * 2).toFixed(2),
      turnover: +(Math.random() * 5).toFixed(2),
      group: v.group,
      signal: null,
    });
    antd.message.success(`已添加 ${name}(${v.code})`);
    form.resetFields();
    setCode('');
    setOpen(false);
  };

  return (
    <div className="page-wrap">
      <div className="dash-head">
        <div>
          <div className="page-title">个股中心 · 自选股</div>
          <div className="page-sub">共 {stocks.length} 只 · 点击行展开/收起分时图，可多只同时展开</div>
        </div>
        <button className="ghost-btn" onClick={() => setOpen(true)}>
          <PlusOutlined /> 添加自选
        </button>
      </div>

      {/* 分组切换 */}
      <div className="group-tabs">
        {groups.map((g) => (
          <button
            key={g}
            className={`group-tab ${g === group ? 'active' : ''}`}
            onClick={() => setGroup(g)}
          >
            {g}
            <span className="tab-count">
              {g === '全部' ? stocks.length : stocks.filter((s) => s.group === g).length}
            </span>
          </button>
        ))}
      </div>

      {/* 自选股表 */}
      <div className="panel">
        <table className="stock-table">
          <thead>
            <tr>
              <th>代码</th><th>名称</th><th className="num">现价</th>
              <th className="num">涨跌幅</th><th className="num">量比</th>
              <th className="num">换手率</th><th>信号</th><th>分组</th><th>操作</th>
            </tr>
          </thead>
          <tbody>
            {list.map((s) => (
              <Fragment key={s.code}>
                <tr
                  className={`row-click ${expanded.has(s.code) ? 'row-active' : ''}`}
                  onClick={() => toggle(s.code)}
                >
                  <td className="num">{s.code}</td>
                  <td>{s.name}</td>
                  <td className={`num ${s.changePct >= 0 ? 'up' : 'down'}`}>{s.price.toFixed(2)}</td>
                  <td className={`num ${s.changePct >= 0 ? 'up' : 'down'}`}>
                    {s.changePct >= 0 ? '+' : ''}{s.changePct.toFixed(2)}%
                  </td>
                  <td className="num">{s.volumeRatio.toFixed(2)}</td>
                  <td className="num">{s.turnover.toFixed(2)}%</td>
                  <td>
                    {s.signal === 'B' && <span className="tag tag-down">B 买入</span>}
                    {s.signal === 'S' && <span className="tag tag-up">S 卖出</span>}
                    {!s.signal && <span style={{ color: 'var(--text-faint)' }}>—</span>}
                  </td>
                  <td><span className="tag tag-accent">{s.group}</span></td>
                  <td className="op-cell" onClick={(e) => e.stopPropagation()}>
                    <button className="link-btn" onClick={() => navigate(`/stock/${s.code}`)}>详情</button>
                    <Popconfirm
                      title={`移除 ${s.name}？`}
                      onConfirm={() => { removeStock(s.code); antd.message.success('已移除'); }}
                    >
                      <button className="link-danger">移除</button>
                    </Popconfirm>
                  </td>
                </tr>
                {/* 行内分时图：点击行展开（可多只同时展开），再点收起 */}
                {expanded.has(s.code) && (
                  <tr className="peek-row">
                    <td colSpan={9}>
                      <div className="peek-quote">
                        <span className={`num peek-price ${s.changePct >= 0 ? 'up' : 'down'}`}>{s.price.toFixed(2)}</span>
                        <span className={`num ${s.changePct >= 0 ? 'up' : 'down'}`}>
                          {s.changePct >= 0 ? '+' : ''}{s.changePct.toFixed(2)}%
                        </span>
                        <span className="tag tag-accent">{s.group}</span>
                        {s.signal && (
                          <span className={`tag ${s.signal === 'B' ? 'tag-down' : 'tag-up'}`}>
                            {s.signal === 'B' ? 'B 买入信号' : 'S 卖出信号'}
                          </span>
                        )}
                        <span style={{ color: 'var(--text-faint)', fontSize: 12 }}>今日分时</span>
                      </div>
                      <IntradayChart data={genIntraday(s.code, s.price)} height={280} />
                      <div className="peek-foot">
                        <Button type="primary" icon={<RightOutlined />} onClick={() => navigate(`/stock/${s.code}`)}>
                          查看完整详情（K 线 / 指标 / 资金 / 消息面）
                        </Button>
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
            {list.length === 0 && (
              <tr><td colSpan={9} className="empty-cell">该分组暂无股票，点击右上角添加</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <Modal
        title="添加自选股"
        open={open}
        onOk={onSubmit}
        onCancel={() => setOpen(false)}
        okText="添加"
        cancelText="取消"
      >
        <Form form={form} layout="vertical" initialValues={{ group: '观察仓' }}>
          <Form.Item
            name="code"
            label="股票代码"
            rules={[{ required: true, message: '请输入 6 位代码' }, { pattern: /^\d{6}$/, message: '代码为 6 位数字' }]}
            extra={code.length === 6 ? (known ? `✓ 已识别：${resolvedName}` : '未收录代码，请在下方填写名称') : '输入代码自动识别名称'}
          >
            <Input
              placeholder="如 600519"
              maxLength={6}
              value={code}
              onChange={(e) => { setCode(e.target.value.replace(/\D/g, '')); form.setFieldValue('code', e.target.value.replace(/\D/g, '')); }}
            />
          </Form.Item>
          {code.length === 6 && !known && (
            <Form.Item name="name" label="股票名称（未收录代码需手填）" rules={[{ required: true, message: '请输入名称' }]}>
              <Input placeholder="如 贵州茅台" />
            </Form.Item>
          )}
          <Form.Item name="group" label="分组">
            <Select options={['核心持仓', '观察仓', '打板池'].map((g) => ({ value: g, label: g }))} />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
