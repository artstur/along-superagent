# Along Agent 文档导航

文档分为当前代码说明、产品设计与阶段记录。验收记录中的日期、版本和测试条数描述当时快照；自动化成功不代表已完成 iPhone 真机或后台验收。

## 当前实现与开发

| 阅读目的 | 入口 |
| --- | --- |
| 启动独立的本地开发环境 | [本地运行](../README.md#本地运行) |
| 排查聊天待同步、投递重启或结果未出现 | [从聊天消息追到投递结果](along/003-implementation.md#从聊天消息追到投递结果) |
| 核对图片暂存和 Worker 图像能力 | [聊天图片的暂存与投递](along/003-implementation.md#聊天图片的暂存与投递) |
| 核对原请求恢复和结果已读 | [原请求连续执行与结果发现](along/026-task-lifecycle.md#原请求连续执行与结果发现2026-12-04) |
| 核对目标聊天与后台编排的可见性边界 | [聊天边界、兼容迁移与验收](along/011-conversation-boundary.md) |
| 理解长期记忆、个人文档和历史补录 | [长期记忆接线](along/006-memory-implementation.md)、[我的记忆](along/006-memory-implementation.md#我的记忆文档)、[维护调度](along/008-scheduled-maintenance.md) |
| 修复存量的错误记忆 | [存量记忆修复](along/governed-memory-repair.md) |
| 部署云端或核对历史冷交接 | [Along 部署手册](https://github.com/artstur/Along/blob/main/deploy/README.md)、[冷交接归档](along/019-personal-cloud-handoff.md) |
| 核对按目标推荐的数据源及健康变化的跟进 | [数据源推荐](along/011-goal-data-sources.md)、[健康数据汇总](along/022-health-context.md)、[主动健康编排与任务结果](along/024-proactive-health-and-results.md) |
| 核对 iPhone 定位和到访的接收与读取 | [账号私有位置事件](along/016-source-state.md#paired-iphone-location) |
| 核对已实现范围和待验项 | [实施与验收](along/003-implementation.md) 第 1 节 |
| 核对配对账号的昵称与工作区重置 | [Along 设置与账号规则](https://github.com/artstur/Along/blob/main/docs/user-settings.md)，桥接路由见 [Along API](../src/along/api.ts) |
| 核对任务完成、历史分页与私有数据等待 | [实施与验收](along/003-implementation.md) 第 1 节、[执行记录投影](along/013-task-execution-history.md) |
| 核对待办窗口、步行证据与达标通知 | [任务生命周期](along/026-task-lifecycle.md)、[定时步行和完成通知](along/026-task-lifecycle.md#定时步行和完成通知) |
| 核对跨任务反馈与偏好证据 | [同目标跨任务反馈](along/025-cross-task-feedback.md) |
| 核对 OKX 成交账单报告与策略复盘边界 | [私有历史报告](along/021-okx-history.md) |
| 查找 DSH 核心模块与测试 | [代码架构索引](007-architecture.md)；Along 入口为 [`src/along/`](../src/along/) 和 [`src/app/runtime.ts`](../src/app/runtime.ts) |

## 产品决策与目标设计

| 文档 | 用途 |
| --- | --- |
| [决策记录](along/000-decisions.md) | 已定决策与替代关系 |
| [目标架构](along/001-architecture.md) | 系统边界与后续设计，不能整体视为已实现 |
| [记忆与技能](along/002-memory-and-skills.md) | 治理契约、质量门槛与尚待实现的复盘 / Skill 能力 |
| [实施与验收](along/003-implementation.md) 第 2–4 节 | 阶段范围、验收标准与迁移要求 |

## 阶段实现与当时验收

这些文件保留方案、实现落点与后续补记，日期、版本与 schema 只对应当时的代码。

- [Mac 本地运行图（2026-11-16 快照）](along/009-current-runtime.md)
- [阶段 0：技术验证](along/004-phase0-validation.md)
- [Linux 云端部署实测（V-1 通过）](along/023-linux-cloud-deployment.md)
- [阶段 A：存储、事件与桥接](along/005-phase-a-integration.md)
- [阶段 D：长期记忆实施](along/006-memory-implementation.md)
- [阶段 B：聊天与自动生效](along/007-phase-b-integration.md)
- [阶段 C：健康变化跟进](https://github.com/artstur/Along/blob/main/docs/stage-c-tech-design.md)
- [跨会话记忆、目标协同与验收 Prompt](along/027-memory-coordination.md)
- [定时记忆维护](along/008-scheduled-maintenance.md)
- [代码质量与文档整理记录](along/010-code-quality.md)
- [联网研究与推荐](along/010-live-research.md)
- [Agent 编排任务时安排提醒](along/011-reminder-planning.md)
- [Worker schema 恢复](along/011-worker-schema-recovery.md)
- [显式每周任务完成](along/012-weekly-completion.md)
- [目标编排与执行契约](along/014-orchestration-foundation.md)
- [新目标编排验收矩阵](along/014b-orchestration-evaluation.md)
- [确定性计算能力](along/015-calculation.md)
- [Along prompt 与能力索引](along/017-prompts-and-skills.md)
- [私有任务触发修复评审](along/017-task-trigger-review.md)
- [窄口径存量任务改写](along/018-single-task-mutations.md)
- [存量目标首次就绪续跑](along/019-source-ready-bootstrap.md)
- [私有读取等待与刷新凭证恢复](along/020-private-read-wait.md)

## 保留的 GitHub / 飞书编程 Agent 指南

这组指南面向编程 Agent 部署；本机开发 Along 事件协议无需 GitHub Agent 账号。

- 产品与安装：[中文功能概览](overview.zh-CN.md)、[安装引导](../SETUP.md)。
- 原理与行为：[设计原则](000-philosophy.md)、[领域模型](001-domain.md)、[授权](002-authorization.md)、[执行](003-execution.md)。
- 配置与运维：[提示词](004-prompts.md)、[管理面板](005-panel.md)、[部署](006-deployment.md)。
- 开发：[代码架构](007-architecture.md)、[来源扩展](008-cookbook.md)。
