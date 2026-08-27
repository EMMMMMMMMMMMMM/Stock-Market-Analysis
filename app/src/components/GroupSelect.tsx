import { useState } from 'react';
import { Select } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import { MAX_GROUPS, useWatchlist, validateGroupName } from '../stores/watchlist';
import { antd } from '../antd-static';

interface GroupSelectProps {
  value?: string;
  onChange?: (value: string) => void;
  placeholder?: string;
}

/**
 * 分组下拉（el-select 风格：既可手选、也可直接键入新建）：
 * - 键入即过滤选项；输入内容非已有分组时呈现「创建分组「xx」」，点选或回车即创建并选中
 * - 下拉底部常驻提示「输入新分组名，回车即可创建」；校验不通过（重名/超长/保留字）以下拉内禁用项就地提示
 */
export default function GroupSelect({ value, onChange, placeholder }: GroupSelectProps) {
  const groups = useWatchlist((s) => s.groups);
  const addGroup = useWatchlist((s) => s.addGroup);
  const [search, setSearch] = useState('');

  const keyword = search.trim();
  const exists = keyword !== '' && groups.includes(keyword);
  const err = keyword !== '' && !exists ? validateGroupName(keyword, groups) : null;
  const full = groups.length >= MAX_GROUPS;

  const options = [
    ...(!keyword || '全部'.includes(keyword) ? [{ value: '', label: '全部' }] : []),
    ...groups.filter((g) => !keyword || g.includes(keyword)).map((g) => ({ value: g, label: g })),
    ...(keyword && !exists && !err && !full
      ? [{
          value: keyword,
          label: (
            <span style={{ color: 'var(--accent)' }}>
              <PlusOutlined style={{ marginRight: 4 }} />
              创建分组「{keyword}」
            </span>
          ),
        }]
      : []),
    ...(keyword && err ? [{ value: '__hint__', disabled: true, label: err }] : []),
  ];

  return (
    <Select
      value={value}
      placeholder={placeholder ?? '默认全部（支持输入 + 回车生成新分组）'}
      showSearch
      filterOption={false}
      searchValue={search}
      onSearch={setSearch}
      onOpenChange={(open) => { if (!open) setSearch(''); }}
      onChange={(v) => {
        if (v !== '' && !groups.includes(v)) {
          if (!addGroup(v)) {
            setSearch('');
            return;
          }
          antd.message.success(`已创建分组「${v}」`);
        }
        onChange?.(v);
        setSearch('');
      }}
      options={options}
      popupRender={(menu) => (
        <div>
          {menu}
          <div className="gs-hint">{full ? `已达 ${MAX_GROUPS} 个分组上限` : '输入新分组名，回车即可创建'}</div>
        </div>
      )}
    />
  );
}
