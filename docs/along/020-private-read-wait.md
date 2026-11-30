# Durable private-read waiting and refreshed proof recovery

A dispatched calculation waiting on a persisted private source request must wait for Host data, not invoke a model every retry interval. This bounded repair reuses the existing read outbox and HealthFollowup retry loop. A Host-only metadata query uses the exact user/goal/task revision/input version/Ticket/execution-key scope; it does not expose private data or call taskContext to pretend a Worker read occurred. Unfulfilled current-grant/current-revision reads suspend automatic retries. Fresh authorized data or a legitimate new source/input context restores the existing retry path; ordinary failures without private requests retain normal retry. Cancellation/revocation/old occurrences still fail closed, and independent tasks keep running.

A second candidate defect is tested before changing anything: a new verified source proof for identical numeric input may collide with a prior private receipt. If reproduced, retain the old proof unchanged and bind a new receipt to a Host-verified proof digest. Same proof remains idempotent, public input digests remain unchanged, and one occurrence can publish/count only once. No new model schema, scheduling framework or weakening of different-evidence refusal.

Acceptance uses actual Runtime/registered tools/API plus controlled clock and synthetic source data; it is not natural-time execution, a real account, device or production acceptance. Preserve original red evidence, verify pending/stale/unavailable over several retry windows, resume on actual ready, and retain duplicate/revocation/cancel bounds. No production data or phone actions are permitted in this child task.

Actual outcome: both defects reproduced first (pending/stale/unavailable retried at61seconds; identical values under a new source revision/grant collided with old receipt evidence). Nine new registered Runtime cases now cover multi-window wait, fresh same-occurrence100.2USD recovery, same-proof observed-at refresh idempotency, new-proof/new-receipt recovery without rewriting the first proof, ordinary no-read failure retry, a new-version single retry then durable wait, and cancelled delayed-result refusal. Existing different-evidence, freshness, privacy and independent-task guards remain unchanged. Full check:102files1797tests/typecheck/build passed. Clocks/cache responses are controlled synthetic inputs; no overnight, real account or phone claim.

## OKX 读取就绪后续跑

云端记录确认，两项 OKX 自动任务先取得 `pending`，结束当轮模型执行，几秒内 Host 已回填 `ready`。通用恢复把空闲工单先记成失败才重试，用户详情又将每次尝试独立展示。

- 有效读取使用现有完整工单与期次作用域。等待中的读取继续暂停执行。Host 验证并持久化就绪回执后请求 Runtime 检查同一工单，复用持久的工单输入投递唤醒空闲 Worker。用读取请求及回执标识去重，定时检查覆盖回执与 Worker 空闲的先后顺序和重启恢复。
- 原 Worker 重新走 `along_source_read` 与 `along_task_finish`；唤醒输入只携带状态提示。过期、越权、撤销或失效期次不会通过这条路径，真正的执行失败仍用原恢复流程。
- 任务详情按期次汇总。持久执行结果覆盖同一期次的重试记录；没有产出的在途私有读取显示等待或重试。后台审计保留。新失败回执携带派发标识，旧回执只在同用户、目标、任务的执行时间段唯一匹配时归并。
- 验收先复现 `pending → ready → 误报失败`，再验证原工单和执行期次就绪后只唤醒一次，保存一份结果。回放两次重试后成功、另一轮仍重试、不可匹配的旧失败以及已撤销读取。
