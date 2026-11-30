# Private OKX history reports

User-authorized iPhone native code collects fixed official read-only fills and account bills, retains credentials in the same device Keychain, and uploads normalized bounded rows to the paired Host. The Host validates the strict history snapshot and computes exact decimal per-currency/per-instrument report data. This Agent receives only a task-scoped `trading_history` report; source events carry capability metadata, never raw records. The existing `trading_account_summary` path remains compatible.

A ready history report states its fixed observation window, every API stream's complete/truncated/unavailable coverage, counts, exact signed fee cashflows, ordinary derivative trade bill PnL/fee components, separate funding cashflows, small bounded examples and limitations. Report freshness is its windowEnd, not a recent connection time. Unknown/withdrawn capability, source revision/grant changes, cancellation, new input or archive invalidate private reads as before. History output is not automatically full account profit, return, Sharpe, drawdown or strategy efficacy. Spot requires opening cost basis. Fill/bill fees are alternative evidence; do not add both. Different currencies are not summed. Transfers, interest, settlements, liquidation and ADL cashflows are not silently ordinary trading profit. An instrument/tag group does not establish the user's strategy identity; user rules or explicit mapping remain required.

The source schema allows unique registered capability IDs. Schema15 adds the reviewed capability-set to the existing durable source-goal-review row, defaulting historical reviews to the summary capability. New history availability can bootstrap one bounded metadata-only review per source generation/capability set even if the old goal already has typed human tasks. Existing open history subscriptions take precedence. The review can create a separate useful Agent task, never rewrite or complete old human actions, and cannot read private values itself. No fake user message or new framework is introduced. Repeated ready revisions/restart do not duplicate a review.

A task first reads `along_task_context`, then `along_source_read` with `capability:"trading_history"`. The existing Host-bound identity/task/revision/input/occurrence and freshness checks apply. Pending/stale/unavailable remains durable Host waiting; no model polling loop or manufactured empty dataset. Only ready data with matching windowEnd is usable. A typed private-history research task finishes with its actual source_request_id and qualitative text; the Host renders a fixed numerical fact segment from that report and binds completion/history to the same occurrence. It does not fabricate web citations or relax public recommendation evidence. Report fields already contain deterministic aggregation; the general calculator does not accept arbitrary history paths as scalar evidence. Model explanations must quote the actual report and its limits. Private raw fields/IDs/tags never enter public search, logs, notifications, memories or ordinary automatic audit notes.

Acceptance uses isolated Runtime/API/registered tools: legacy summary review followed by new history, preserved human tasks and count0, one history review, actual ready read, saved researched result/count1, duplicate/restart idempotence, summary compatibility and revoke/foreign-scope rejection. Full repository typecheck/test/build and actual phone/model acceptance are distinct evidence.

Companion contract: Along `docs/okx-trade-history.md`. Official semantics: [API guide](https://www.okx.com/docs-v5/en/), [pagination](https://www.okx.com/docs-v5/trick_en/). Async downloadable archives requiring POST remain outside this GET-only iteration.

## Regression closure before release

Independent fixed-f726 review reproduced private history tags reaching the registered public search provider and legal long monetary fact lines being cut at the 1200-character result limit. A live isolated model run also exposed a source bootstrap queued while the original direct planner was still constructing its history subscription, causing a second subscription. These are release blockers; old candidate test success does not cover them.

Required invariants: declared history tasks expose no public web tools; already-registered public tool closures recheck current occurrence history taint before outbound dispatch, including after asynchronous DNS. Ordinary public research without private history remains available. Numerical facts are selected as complete lines under a budget with explicit omitted-group markers; coverage and strategy limitations stay first and interpretation retains visible space. History bootstrap yields to active direct planning, rechecks existing subscriber facts before dispatch/write, and never deduplicates or rewrites distinct legitimate direct-user tasks. Focused red/green/reversal Runtime tests and independent fixed-commit verification precede final package/model/device acceptance.

## Existing private-result detail repair

A user reported an existing task but no visible result after the actual private history execution had already settled and its original result message was acknowledged. Backend execution success and user-visible result display are separate acceptance facts. Repair only the read projection and client consumption; do not rerun the source read, create another execution, inject a user chat or change the saved numerical result.

The private research execution record must carry its actual stored result message event as the existing opaque `recommendationEventId` compatibility field. Public recommendation executions already use that field; for a private history report it links to a real task-result event and does not claim web evidence or manufacture a recommendation. Derive it from the already joined owned message row, preserving current user/goal/task/occurrence/finish-evidence checks and execution count. No private read request identifier is exposed and no database schema changes. Current goal-detail snapshots recompute this projection so the client can replay the already acknowledged original result and match it inside the exact task detail. Rendering remains escaped plain text, not a general unbound background-message surface.

Acceptance: first record the missing result-event link in the existing actual Runtime/API/registered history-finish test (red on the old projection); independent fixed-snapshot verification precedes the minimal projection fix. A reversal must fail the same assertion. Existing public recommendations, calculation receipts, human completion records, replay/restart and scope/privacy guards remain covered. Real phone visibility is verified separately after unified delivery.

## 记忆中的跨窗口观测

设备上传现有只读报告。Agent 仅在已授权工单的可信报告结果实际被接收且处于 `ready` 时，在同一 SQLite 事务保存规范化窗口。记录含用户、目标、授权代次、报告版本、真实窗口、完整性、成交/委托/账单计数及已明确币种的手续费现金流小计。报告里的示例成交、订单标识、账单标识、标签、凭证和原始逐笔值不进入此表。每个用户、目标、代次最多保存最近 32 个窗口，写入时清理结束超过 180 日的记录，读取时也排除过期记录。

优先用当前完整报告与最近的完整、等长、较早窗口比较。同一个窗口的刷新或重复结果更新原记录。两个实际窗口可能重叠，输出保留两段边界及重叠标记，变化只描述滚动统计的差异。由于当前设备读取接近 90 天的滚动窗口，无法把相邻刷新解释为两个独立周期。币种分别保留，仅在两段都有可核对的该币种手续费时给出差额。覆盖不全、窗口不可比较或缺数据时返回真实原因。公开搜索、普通记忆清单和别的目标均不获得这个结果。

比较仍需当前工单实际读取原报告，过去的窗口只在同一授权代次可用。撤权、断开、换授权代次及目标归档时清理保存的窗口，工作区重置随目标归档一起清理。Schema 25 只新增窗口表，冷交接按原来的一次性来源挂起规则处理；版本 18 至 24 的包导入时新表为空。首期从接纳的报告逐步形成窗口历史，三方部署和真实采集结果单独验证。

首次启动 Schema 25 前，用现有冷备份脚本在停写状态保存 Agent 业务库和 DSH 状态，核对 manifest、表计数和快照可读性。Schema 24 的进程会拒绝已经迁移的库。优先用兼容 Schema 25 的修复版本回退行为。确需启动旧二进制时，先保全迁移后的库并核对新增写入的迁移或补放方案，再用停写快照恢复旧版本。仅回退容器镜像无法降级数据库。 [停写备份流程](005-phase-a-integration.md#3-迁移备份along-agent-scriptsalong-backupmjsbc-09-0107)

验收使用真实来源读取/结果入口和合成报告，覆盖同窗重放与更正、等长重叠窗口、覆盖不足、授权更换/撤权、目标及账号隔离、重启和冷交接。
