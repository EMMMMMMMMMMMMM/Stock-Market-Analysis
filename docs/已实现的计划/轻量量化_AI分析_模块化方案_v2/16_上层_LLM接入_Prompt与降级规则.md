# 上层：LLM 接入、Prompt 与降级规则

> 一句话：LLM 只解释程序已经算好的 Context；即使 LLM 完全不可用，Quant 主功能也必须正常工作。

# 1. 调用位置

唯一推荐拓扑：

```text
Browser
→ Node Backend
→ Context/Snapshot Service
→ LLM Provider
```

禁止前端直接持有 LLM API Key。

# 2. API

建议：

```http
POST /api/ai-analysis/explain
```

输入：

```json
{
  "snapshotId": "...",
  "questionId": "optional",
  "stream": true
}
```

后端根据 `snapshotId` 读取冻结数据。

# 3. SSE

`stream=true`：

```text
Content-Type: text/event-stream
```

流式输出自然语言。

SSE 失败时允许降级：

```text
普通 JSON 完整响应
```

不得影响原 Quant Drawer。

# 4. Prompt 结构

System 必须明确：

```text
1. Context 中数值是唯一事实来源。
2. 不得自行补算缺失数值。
3. 将“事实 / 推断 / 不确定性”分开。
4. relatedNews 只代表关联，不自动代表因果。
5. historical_explain 禁止使用 Outcome。
6. 数据为 null/unavailable 时必须说明未知。
```

User Payload 只放必要字段：

```text
target
trigger
core metrics
stage + reasons
primarySector
top related news
chain summary
risk
question
dataAsOf
```

# 5. Token 预算

V1 默认配置：

```text
maxInputTokens  = 6000
maxOutputTokens = 1200
```

不是硬编码，放配置。

裁剪顺序：

```text
永不裁：target / trigger / core metrics / dataAsOf / risk
先裁：低分新闻
再裁：低 confidence chain
再裁：次要 historical detail
```

# 6. 幻觉防护

LLM 输出不得成为新的 Quant 真值。

如果输出中出现 Context 不存在的新数值：

```text
标记 LLM_UNGROUNDED_FACT
UI 不写回 Snapshot
```

# 7. 超时与错误

建议 V1：

```text
timeout = configurable, default 20s
```

失败：

```text
LLM_TIMEOUT
LLM_PROVIDER_ERROR
LLM_STREAM_INTERRUPTED
```

UI：

```text
保留 Quant 数据
显示“AI解释暂不可用”
允许重试
```

# 8. 缓存

Key：

```text
snapshotId
+ questionId
+ promptVersion
+ modelId
```

相同快照和问题可复用解释。

# 9. 输出

LLM 建议结构：

```text
summary
evidence[]
uncertainties[]
risks[]
answer
```

数值证据必须能对应 Context 字段。

# 10. Checklist

> **状态**：以下 Checklist 已由 [`98_实施与验收记录.md`](./98_实施与验收记录.md) 收口确认为完成态。

- [x] backend proxy
- [x] no frontend API key
- [x] promptVersion
- [x] token budget
- [x] SSE
- [x] timeout fallback
- [x] ungrounded fact guard
- [x] Context-only facts
- [x] LLM failure 不阻塞 Quant
