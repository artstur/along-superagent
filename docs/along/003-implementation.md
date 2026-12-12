# Along 实施与验收

> 第 1 节是实现索引。后续章节保留各阶段的设计和验收条件，实际证据见对应实施记录。

## 1. 现有能力与扩展位置

| 能力 | 现状 | 依据与扩展位置 |
| --- | --- | --- |
| Trigger 与来源扩展 | Along Source、配对身份与事件接入已实现；手机真机联调待验 | [Trigger](../../src/core/model.ts)、[SourceKind](../../src/sources/kind.ts)、[阶段 A 集成](005-phase-a-integration.md) |
| 去重、订阅、评估与路由 | 复用核心机制，Along 聊天路由与绑定已接通 | [Intake](../../src/core/intake.ts)、[Engine](../../src/core/engine.ts) |
| Policy、Mandate 与主动模式 | 复用；Along 本地部署使用 `auto`，聊天、健康与维护规则已接通；默认核心配置仍为 `observe` | [授权设计](../002-authorization.md)、[Policy](../../src/policy.ts) |
| Ticket、Assignment、执行与恢复 | 复用 | [执行机制](../003-execution.md)、[DshExecutor](../../src/executor/dsh.ts) |
| Worker 工具 | 保留 `WORK_TOOLS`，Along 目标、任务与记忆工具已接入；维护工单使用专门工具 | [Sessions](../../src/app/sessions.ts) |
| Skill 注册 | 已有，不支持按派工固定版本 | `Sessions.bindSkills`、[Prompts](../../src/app/prompts.ts) |
| 非编程场景启动 | 已支持显式启用 Along、关闭 GitHub 的本地部署 | [Setup](../../src/app/setup.ts)、[Runtime](../../src/app/runtime.ts) |
| 定时调度 | 记忆维护使用持久批次和 DSH 工单，支持按本地时间每日调度或按上海整点检查；完整复盘与 Skill 作业待实现 | [定时维护](008-scheduled-maintenance.md) |
| 业务存储、完整对话、记忆治理 | 阶段 A 基座、记忆治理、Runtime/Worker 工具与定时记忆维护已实现 | 独立 Along 业务模块与 `along.sqlite`；[记忆实施记录](006-memory-implementation.md) |
| Hy-Memory | 固定版本安装、Runtime 生命周期装配及中文合成样例验证已实现；全面质量与长期稳定性待验收 | [Python 记忆进程与 Memory Service](006-memory-implementation.md) |
| 健康 7 类摘要 | 原生队列补传[授权摘要](022-health-context.md)，Router 逐目标判断是否派工。真机后台机会单独验收 | [HealthKitReader](https://github.com/artstur/Along/blob/main/ios/AlongHealth/Sources/HealthKitReader.swift) |
| 主动健康复查与任务结果 | 已支持按目标本地日期持久去重的复查；执行结果作为任务证据交付，不混入直接聊天 | [主动健康编排与任务结果](024-proactive-health-and-results.md)、[执行结果投影](../../src/along/task-execution.ts) |
| 任务完成与历史分页 | 人工反馈通过 `along.message` 的 `task.completed` 提交。健康达标可直接结算期次并通知。历史按目标翻页，保留期次与执行摘要。 | [Inbox](../../src/along/inbox.ts)、[期次与通知](026-task-lifecycle.md#定时步行和完成通知)、[执行记录投影](013-task-execution-history.md) |
| 原请求恢复与任务结果已读 | 按原事件查询或恢复请求，已读确认绑定结果发布与修订 | [任务生命周期契约](026-task-lifecycle.md#原请求连续执行与结果发现2026-12-04) |
| 聊天图片 | 每条消息可暂存一张图片，已接收的事件绑定附件，由目标聊天 Worker 按实际推理模型能力取图 | [上传与投递](#聊天图片的暂存与投递) |
| 私有数据读取与等待 | 已实现：来源事实与私有读取按用户／目标／任务范围授权，数据未就绪时持久等待并可凭新的可信证明恢复，不靠反复调模型 | [来源状态](../../src/along/source-state.ts)、[私有读取等待](020-private-read-wait.md) |
| 地理位置 | iPhone 定位和到访按账号持久入库，相关工单按需读取 | [位置接口](016-source-state.md#paired-iphone-location) |
| 业务库 schema | schema 26 加入记忆文档与补录，27–28 加入工单记忆读取及目标复评，29 加入聊天图片暂存。当前版本取 `ALONG_SCHEMA_VERSION` | [业务库 schema](../../src/along/schema.ts)、[迁移](../../src/along/migrate.ts) |
| 自动生效 | 当前页面同步并展示已校验变更，用户可通过聊天纠正，或确认删除当前目标 | [Along 目标与聊天](https://github.com/artstur/along/blob/main/docs/goal-agent-flow.md)、[阶段 B 测试](../../tests/along-phaseB.spec.ts) |
| 个人工作区冷交接 | 保留 Agent 侧归档工具和数据契约。日常连接使用普通云端配对，App 和 Host 已停用冷交接入口 | [冷交接归档](019-personal-cloud-handoff.md) |

Along Host 与 Along Agent 的新协议已有合成数据验证；真机配对、离线重连与后台机会是否通过，以相应版本的验收记录为准，不从 Agent 测试推定。[Along 当前技术链路](https://github.com/artstur/Along/blob/main/docs/goal-agent-flow.md)是兼容核对入口。

### 从聊天消息追到投递结果

排查时用同一次发送的 `event_id`。手机现场只读取已有记录，复现使用隔离账号和测试消息。

| 用户看到什么 | 去哪里核对 | 下一步由什么决定 |
| --- | --- | --- |
| 消息待同步 | [App 事件队列](https://github.com/artstur/Along/blob/main/web/agent-client.mjs) 的 `queueEvent` 和 `flushEventQueue` 保存原信封。[Host](https://github.com/artstur/Along/blob/main/host/agent-host.mjs) 从配对会话取得身份并代理请求。 | 回执丢失时用原事件号重发。`accepted` 或 `duplicate` 允许手机移出待发队列。 |
| 消息已提交，尚无回复 | [Inbox](../../src/along/inbox.ts) 把原文、同步记录和待投递记录写在同一个事务里。[投递循环](../../src/along/delivery.ts) 用稳定的 `along:<user_id>:<event_id>` 将请求交给 [DSH Intake](../../src/core/intake.ts)。 | 在 `orchestrator.sqlite` 查该 Trigger 的 disposition。若核心已记录拒绝、`along.sqlite` 尚未写回，租约届满后重投仍应按原拒绝原因收尾，并为这条聊天同步一次 `delivery_failed`。已受理的 Trigger 同号重投按送达收尾。 |
| Agent 已经处理，手机还没看到结果 | [工单关联](../../src/along/worklink.ts) 可从 Trigger 找到 Ticket 和 Assignment，再核对 [ChangeSet](../../src/along/changeset.ts)、[执行记录](../../src/along/runrecord.ts) 及 [workspaceSync](../../src/along/store.ts)。 | 手机拉取 `/sync`，持久保存当前页后确认游标。直接回复回到原会话，后台执行结果归原任务。对话与后台消息的归属见[聊天边界](011-conversation-boundary.md)。 |

运行 `pnpm exec vitest run tests/along-phaseA.spec.ts tests/along-phaseA-verify.spec.ts` 可检查正常建任务、重复提交、投递重启及离线重连。投递恢复的验收同时覆盖两个结果：最初受理的请求不产生第二份工作，最初拒绝的请求重启后仍同步一次失败。

### 聊天图片的暂存与投递

`POST /along-source/api/chat/images/stage` 从 Host 的可信绑定取得身份，按账号、设备、事件和工作区版本暂存图片。就绪探针返回 `chatImages: 1`。Inbox 受理 `along.user_message` 时在同一事务绑定 `attachment_id`。暂存表 `chat_image_stage` 属于 schema 29，冷交接包排除该表。[Agent API](../../src/along/api.ts) · [暂存表](../../src/along/chat-image-schema.ts)

投递时以 `agent.model.current()` 读取下一次推理实际使用的模型，再核对图像输入能力。Worker 从已受理的事件取图并保存为 DSH 附件，Router 和业务同步只见 `has_image`。模型解析期间收到中止信号时，沿用执行层的中止处理，可重试。取图、模型能力或附件保存发生终态失败时，原消息收到 `delivery_failed`，该暂存行退出投递。[图片投递](../../src/along/chat-image-delivery.ts) · [双端验收契约](https://github.com/artstur/along/blob/main/docs/stage-b-tech-design.md#2026-12-05-对话支持上传图片ats-216)

## 2. 阶段

第一期包含阶段 0 到 E。

### 阶段 0：前置验证（全部通过才进入 A）

1. 没有 GitHub 配置时 DSH 能启动。
2. `along` Source 在 `auto` 规则下能接单。
3. Worker 的环境变量、工作目录和提示词里没有 Kimi Token、配对 Token 和 DSH 管理凭证；`along.sqlite` 与 Hy-Memory 数据目录不在 Worker 工作目录内。
4. Worker 能用 DSH 已接入的 Skill 与工具，同时能调用新注册的 Along 工具。
5. 选定版本的 Hy-Memory 能在这台 Mac 上安装并常驻（含 Kuzu 依赖），配置的 LLM 与 Embedding 端点可用。
6. 定下批量作业的调度方式（进程内计时器或 launchd）。

阶段 0 已验证本地启动、Source 派工、真实 Worker / Skill / 探针工具和记忆接口冒烟，并选定进程内调度；没有据此标记整套架构通过。开发依赖与实际 Harness 版本不同，完整兼容性及 Hy-Memory 长时间常驻稳定性仍待补验。剩余技术验证和对应阶段见 [验证记录 §5](004-phase0-validation.md#5-剩余技术验证)。

### 阶段 A–E

| 阶段 | 范围 | 验收场景 |
| --- | --- | --- |
| A：骨架与数据契约 | `along.sqlite`、配对、事件 Inbox、对象版本、WorkLink、执行记录登记 | 重启后能查目标、任务和完整对话；重复事件不产生重复工作；每次 Worker 结束都有执行记录且未调用模型 |
| B：对话到自动维护 | `along.user_message`、目标与任务 Skill、ChangeSet 自动提交、按需通知；目标与任务经校验自动生效，用户通过聊天纠正，也可在目标对话中确认删除目标 | 明确行动意图自动建目标，仅描述现象先回应，缺少意图才询问；聊天纠正生效；「改回去」通过新 ChangeSet 恢复；过时提交不覆盖当前意图；普通进度只展示，需要回答、近期安排有实质变化或执行受阻时可告知用户；跨目标安排遵守明确优先级和硬约束，其余由 Agent 协调 |
| C：健康持续跟进 | 7 类摘要接入新协议、按变化语义筛选、合并、主动规则、多目标拆分 | 重复、乱序、跨窗、修订、旧工单和暂停场景去向正确；一条摘要影响两个目标时各自提交，一个冲突不影响另一个 |
| D：长期记忆 | Hy-Memory 接入、记忆更新与带状态的历史上下文、批量提取、明确忘记、故障降级 | 达到 [记忆与技能 §2.5](002-memory-and-skills.md#25-阶段-d-的质量门槛) 的门槛；Hy-Memory 停掉时仍能用有效记忆规划 |
| E：批量复盘与 Skill | 定时作业、分组复盘、自动发布、版本固定、自动回退 | 每条执行记录有去向；新版本被下一轮实际使用，在途执行不变；错过周期只补跑一次；问题版本自动回退 |

阶段 B 同时更新 Along 的 README、`docs/goal-agent-flow.md` 和相关测试，使其描述迁移后的行为。

## 3. 追踪与回归

事件工作区的目标卡片通过 `goal.context` 中最多一个 `{kind:"goal_summary",text:"…"}` 条目读取面向用户的说明。它概括用户授权的核心结果，最多 120 字符、单行，不写数据来源、历史读数或过程记录。Worker 在建立或变更目标时通过现有 ChangeSet 写入或更新，任务变化沿用现有目标版本；普通上下文依旧可以是字符串或有期限的条目。目标历史和同步继续使用原有目标版本。回归验证建立、更新和同步读回，同时验证重复或无效摘要会被拒绝。

涉及 Worker 的工作按事件、筛选理由、DSH Decision / Ticket / Assignment、输入与业务版本、ChangeSet 和同步结果追踪。健康摘要可直接结算期次，按[期次证据和通知](026-task-lifecycle.md#定时步行和完成通知)核对，无需等待 Worker。日志不记录 Token。

关键回归：

- 同一目标的两个工作不重复处理同一句话。
- 健康事件不恢复被人工停止的工单，不解除暂停。
- 首期不实现额外的健康授权撤回与关联历史清理流程（D15）；数据不可用、未同步与实际为零仍需区分。
- 一个目标的 ChangeSet 原子提交；多目标之间互不阻塞；跨目标协调遵守明确优先级和硬约束，无法同时满足硬约束时才询问（D14）。
- 手机重试不重复创建任务；手机离线时变更照常生效，重连可取回。
- 聊天纠正使旧结果失效。
- 「我想改善睡眠」自动建目标；「最近睡得不好」先回应，不直接建目标；明确意图后不再要求确认。
- 普通进度和 `keep` 保持静默。到时提醒、推荐、任务结果与健康达标按[通知通道](https://github.com/artstur/along/blob/main/docs/agent-architecture.md#任务与通知职责)分别验收，遵守通知权限与系统执行机会。
- 忘记记忆不删除历史聊天；撤回后在上下文装配、重启、重新提取旧聊天与重处理旧事件后均不复活。
- 忘记偏好不自动取消目标或重排现有任务，后续规划不再使用该偏好（D16）。
- 批量作业重跑不重复生成 Skill 版本，失败不影响用户结果。
- 不设置应用侧每日预算或累计模型用量上限，不以自设预算暂停工作（D17）。
- 备份恢复后历史、记忆与待处理工作一致。

## 4. 接管现有手机数据

先备份，以稳定 ID 幂等导入，核对目标、任务和对话，再切换写入入口。新旧适配器不同时消费同一输入；回退时停用新投递并保留数据库，不用清库回到旧模式。
