/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, reporting status, and — when the Along service is installed — reading and committing the Along business state. */
import { z } from 'zod'
import type { HealthFollowup } from '../../along/health.ts'
import { alongTools, type AlongToolsHost } from '../../along/tools.ts'
import { assertAlongReport } from '../../along/completion.ts'
import type { AlongMaintenance } from '../../along/maintenance.ts'
import { liveTicket, type EngineForExecutor, type Ticket } from '../../core/index.ts'
import { IM_WORDS } from '../../infra/text.ts'
import { claimPull, readPull } from '../../sources/github-pull.ts'
import type { SourceContext } from '../../sources/host.ts'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { reportRelay, threadFollowedNotice } from '../notices.ts'
import type { Sessions } from '../sessions.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'

export interface ExecutorToolsHost {
  readonly engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext'>
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'atomic'>
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
  readonly github: SourceContext
  /** Along business tools' host binding (store reads, changeset commits, work-scope lookup); absent without the Along service, keeping the profile unchanged. */
  readonly along?: AlongToolsHost
  readonly maintenance?: AlongMaintenance
  readonly healthFollowup?: HealthFollowup
  sendReplies(): Promise<void>
}

export function executorTools(host: ExecutorToolsHost, ticket: Ticket): Tool[] {
  const ticketId = ticket.id
  const via=ticket.mandate?.basis?.via??host.store.tickets?.get(ticketId)?.mandate.basis.via
  if(via==='memory_review'&&!host.healthFollowup?.forTicket(ticketId)?.memoryReview)return []
  const maintenance = host.maintenance?.forTicket(ticketId) !== undefined
  const tools: Tool[] = [
    readTool('Read one page of a resource of this ticket that the resource parameter lists. Follow next_offset, and next_resource where a page names one.',
      true, (resource, offset, limit, signal) => readResource(host.resources, resource, offset, limit, ticketId, signal)),
    tool({
      name: 'orchestrator_ack',
      description: 'Acknowledge one original human request before substantial work, as the replies section says; it posts as a reply to that message.',
      schema: z.object({
        trigger_id: z.string(),
        text: AcknowledgementSchema.describe(`At most ${IM_WORDS} words; Markdown is supported.`),
      }).strict(),
      execute: async args => {
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.sendReplies()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id)!, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: 'Stop following an attached thread that is not about this ticket, as the work section says; its own threads cannot be dropped.',
      schema: z.object({
        thread: z.string().min(1).describe('The thread key, which trigger/<id> of one of its messages shows as thread, such as feishu:<chat>:<root> or github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
      }).strict(),
      execute: async args => { host.engine.markUnrelated(ticketId, args.thread, args.reason); return { removed: true, thread: args.thread } },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: 'Follow a related thread, such as an Issue or another PR, for context only.',
      schema: z.object({
        thread: z.string().describe('Thread key, such as github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
      }).strict(),
      execute: async args => host.store.atomic(() => {
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) throw new Error('A thread key is <source>:<id>, such as github:<number>')
        const followed = host.engine.followForContext(ticketId, { source: args.thread.slice(0, at), id: args.thread.slice(at + 1) })
        if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, args.thread, args.reason))
        return { followed, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: 'Hand back a message that asks for work beyond this ticket or for another one, for a fresh assessment; once per message. queued is false while another ticket still decides it, and for a message that was never this ticket\'s to decide, such as a bot\'s, which is assessed without it.',
      schema: z.object({
        trigger_id: z.string().min(1),
        reason: z.string().trim().min(1).max(300).describe('One sentence on what it asks for beyond this ticket.'),
      }).strict(),
      execute: async args => ({ trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }),
    }),
    tool({
      name: 'orchestrator_report',
      description: 'Report progress, ready, blocked, failed or dropped, as the work and handoff sections say.',
      schema: z.object({
        state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']),
        summary: z.string().min(1),
        human_action: z.string().trim().min(1).max(1000).nullish().describe('One concrete question for a person, also with state=progress; omit to keep the pending one, null to clear it.'),
        question_for_trigger_id: z.string().optional().describe('With human_action: the human message that raised the question, which is asked where that person wrote.'),
        pr_number: z.number().int().positive().nullish().describe(host.github.deployment.github ? `The ticket's PR: its source PR, or one by ${host.github.deployment.github.login} from a branch named after this ticket (DSH_SUPERAGENT_NAME).` : 'Unavailable without a configured GitHub Source; omit for Along work.'),
        reply_to_trigger_id: z.string().optional().describe('The explicit human question this report answers; never for ordinary progress.'),
      }).strict(),
      execute: async (args, signal) => {
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('Ticket ended (PR was closed or work finished); do not resume it')
        if(current.mandate.basis.via==='memory_review'){
          if(args.pr_number!=null||args.human_action!=null||args.reply_to_trigger_id||args.question_for_trigger_id)throw Error('Memory review reports cannot claim a PR or contact the user')
          if(!host.healthFollowup?.forTicket(ticketId)?.memoryReview)throw Error('memory_review_unavailable')
        }
        if (current.mandate.basis.via==='feedback_review' && args.pr_number!=null) throw Error('Task feedback cannot claim a pull request')
        host.maintenance?.assertReport(ticketId, args.state)
        host.healthFollowup?.assertReport(ticketId, args.state)
        const pull = args.pr_number != null ? await readPull(host.github, args.pr_number, signal) : undefined
        // Claim the PR, record the report, and queue the relay atomically so a rejected PR claim or invalid report leaves no partial state, and a recorded report always reaches the main Session.
        return host.store.atomic(() => {
          const refused = pull && claimPull(host.github, ticketId, pull)
          if (refused) throw new Error(refused)
          if(host.along)assertAlongReport(host.along,ticketId,args.state)
          const report = { state: args.state, summary: args.summary, ...(args.human_action !== undefined ? { question: args.human_action } : {}),
            ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
            ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}) }
          const updated = host.engine.report(ticketId, report)
          const relay = current.mandate.basis.via==='memory_review'||current.mandate.basis.via==='feedback_review' || maintenance || host.healthFollowup?.forTicket(ticketId) ? undefined : reportRelay(updated, report)
          if (relay) host.sessions.relay(relay.id, relay.text)
          const notification = relay ? 'orchestrator' : 'internal_only'
          return { reported: true, notification, ...(updated.attention ? { attention: updated.attention } : {}) }
        })
      },
    }),
    // The Along business tools (along_goal_read … along_changes_commit) when the Along service is installed;
    // registration is what makes them visible, the WORK_TOOLS allow-list only keeps them unmasked (§2.3.6).
    ...(maintenance ? host.maintenance!.tools(ticketId) : host.along !== undefined ? alongTools(host.along, ticketId) : []),
  ]
  if(host.store.tickets?.get(ticketId)?.mandate.basis.via==='feedback_review') return tools.filter(tool=>['along_goal_read','along_task_list','along_conversation_read','along_memory_search','along_feedback_alternative','orchestrator_report'].includes(tool.name))
  if(via==='memory_review')return tools.filter(tool=>['along_feedback_alternative','along_memory_review_context','along_memory_review_finish','along_goal_overview','along_schedule_suggest','along_goal_read','along_conversation_read','along_task_list','along_memory_search','along_task_update','orchestrator_report'].includes(tool.name))
  if(host.healthFollowup?.forTicket(ticketId)?.sourceReview)return tools.filter(tool=>['along_source_review_context','along_source_review_finish','along_goal_read','along_conversation_read','along_task_list','along_data_sources_catalog','along_changes_commit','along_task_update','along_task_cancel','orchestrator_report'].includes(tool.name))
  if(host.healthFollowup?.forTicket(ticketId)?.repair)return tools.filter(tool=>['along_task_review_context','along_task_review_finish','along_task_update','along_task_cancel','along_goal_read','along_conversation_read','along_task_list','along_changes_commit','orchestrator_report'].includes(tool.name))
  return maintenance ? tools.filter(tool => ['along_maintenance_run', 'orchestrator_report'].includes(tool.name)) : tools
}
