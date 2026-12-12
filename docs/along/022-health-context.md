# 健康摘要与证据边界

`along.health_summary_updated` 沿用 `schema_version: 1`、`summarizer_version: along-health-v1` 和七类标量摘要。iPhone 按用户选择和 `contextReview` 授权附加可选的 `context`。仅睡眠与健身记录支持该字段，旧摘要仍可读取。原始样本、样本 ID、坐标和轨迹不进入事件。[设备采集规则](https://github.com/artstur/along/blob/main/docs/device-data-sources.md#健康事件保留已授权上下文汇总) · [字段与数值校验](../../src/along/health-context.ts)

| 类型 | 观测范围 | 使用限制 |
| --- | --- | --- |
| `sleep` | 7 天参考、最新夜与前一夜时长、实际入睡和醒来边界。有最新夜时长时可含睡眠段数、最长连续时长及分期。 | `latestWindowOpen` 描述最新统计窗。窗口结束时间不能代替醒来时刻，前一夜时长不能证明最新夜按时入睡。 |
| `workout` | 28 天窗口，最多 40 组 `patterns` 和 7 条可选的 `recentSessions`。每次含活动类型、起止时间、有效分钟和室内外标记，可带距离、能耗、心率及用力程度。 | 按次判定用 `durationMinutes`，暂停时间不能计入。缺失的可选值保持未知。分组统计或整周总量无法证明一次指定活动。 |

## 期次判定与目标复评

- `health_summary.context` 保存通过校验的汇总。已有任务按自己的窗口和规则核对证据，可直接完成相应期次。[定时步行和完成通知](026-task-lifecycle.md#定时步行和完成通知)
- [目标复评](024-proactive-health-and-results.md#router-admission-for-health-observations)另行判断是否派工。标量相同但观测时段有实质变化时可触发复评。单独刷新 `metric_version` 不构成新事实。Worker 可比较同目标、同输入版本上次评估的事实、时间和当前有效性。
- 调整提醒时核对同目标已受理的原话和后续更正。Agent 可在原授权内调整自行选择的准备时间，仍须遵守用户固定时刻、撤销和一次性限制。没有调整依据时保留原计划。

## 内部复查

`requestReassessment` 仅复查已完成的纯健康派工。要求同账号、目标、当前 `inputVersion`、有界的 `reviewKey` 和明确原因。沿原 `readSnapshot` 创建可审计的新派工，`health_dispatch` 用 `reassessment_of` 和 `reassessment_reason` 保留来源与原因。同一键幂等，原决定和观测保持不变。拒绝跨目标、未完成、其他类型或递归复查。手机和 Worker 均无调用入口。

## 步数、活动能量、体重等观测记忆

读取授权目标已有的 `health_summary`。步数和活动能量只累计本地结束且已完整观测的自然日，以最新有效修订去重。体重、静息心率和腕温按真实观测时刻匹配，在同一时区的同一天只取最后一次，复读同一测量不会增加天数。对照最近和前一段各 7 个结束的本地日，每段至少 2 个有效日才比较日均，输出有效天数、单位和来源。缺失值不补零，真实零步数计入。最后一次可信拒绝授权之前的来源不进入统计。无新增手机采集、权限或原始样本上传。

验收覆盖开日不计入、迟到更正、同一测量重传、真实零与缺失、授权撤回及有界恢复、跨账号和跨目标读取拒绝。设备是否持续产生这些摘要需要在真机另行核对。
