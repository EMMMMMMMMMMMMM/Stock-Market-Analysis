# AgentFlow单次推进协议

### 一次继续的目标保持与进度记录核对（2026-11-03）

`next`在状态锁内建立`advanceRequest`，记录来源、目标、授权和唯一请求编号。临时切回历史依赖只改变当前验收节点，目标不变。必要依赖按顺序只读复验，PASS自动接续原目标；目标节点PASS才消费这次继续并沿原人工闸门，不扩大autoAdvance。复验FAIL／BLOCKED保留目标暂停；用户明确恢复后沿原轮次／预算处理。重复next拒绝，服务重启及交接包保留请求，不重新实施有历史PASS的节点。

旧批已经丢失原推进目标时，使用`agentflow_control(action=resume_next, advanceRestore={confirm:true,sourceTaskId,targetTaskId,expectedFingerprint,authorizationSource})`：要求原来源有真实成功实施及历史PASS、执行器退出确认、当前PASS人工等待、源／目标相邻且精确匹配。正式迁移恢复原意图并派发必要只读复验，不重建runId、不清零预算。只读复验通过后由服务接续到目标，无需再次要求用户回复继续。

台账更新使用`agentflow_control(action=record_progress, recordUpdate={expectedFingerprint,evidence,updates:[{file,beforeVersions:[旧文件版本],afterVersion,evidence}]})`逐文件精确核对；单一旧版本也可传beforeVersion。仅允许PROJECT_MEMORY、两栏README、生产总账及本批原计划；原计划必须与不可变批准原文在唯一文末进度区／Checklist之外一致。其他Markdown、AGENTS、源码和测试不豁免。多个历史回执持有不同记录版本时分别列入beforeVersions；过期指纹、未知旧版本、重复路径、符号链接、执行器存活及需求变化拒绝。

新回执登记明确的失效来源。记录核对只恢复能证明因本次记录变化或对应依赖而失效、且其余文件完全匹配的历史PASS；真实FAIL／BLOCKED和旧版原因不明的失效仍需只读验收。该入口不增加模型调用、不篡改历史裁定、不掩盖同时发生的源码修改。验收收尾先写记录，再核对记录基线，避免为了更新台账重新验收业务。状态及交接包的advanceRequest是原推进意图的权威来源，不能按临时currentTask重新推断目标。
