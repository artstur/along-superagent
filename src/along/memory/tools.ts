/** Optional worker tools, registered by the host next to the phase-A tools when memory is assembled. */
import { alongTool } from '../tool.ts'
import type { Tool } from '../../app/tools/tool.ts'
import { z } from 'zod'
import type { MemoryService } from './service.ts'

export interface MemoryScope { userId: string; goalId?: string; ticketId?: string }
export function memoryTools(service: MemoryService, scopeFor: () => MemoryScope | undefined,
  authorizeForget?: (id:string) => boolean): Tool[] {
  const scope = (): MemoryScope => {
    const value = scopeFor()
    if (!value) throw new Error('no host-bound memory scope')
    return value
  }
  return [
    alongTool({ name: 'along_memory_list',
      description: 'List current user statements, actual feedback and authorized observations in this bound goal. Use for requests to inspect what Along remembers. Copy next_cursor until null. Evidence ids and windows identify the basis. A reusablePreference is limited to explicit feedback about the same activity. Task counts alone do not imply preferences. Memory grants no permission.',
      schema: z.object({ cursor: z.string().regex(/^(?:m|dmem)_[a-f0-9]{32}$/).optional(),
        limit: z.number().int().min(1).max(20).optional() }).strict(),
      execute: async args => { const bound = scope(); return service.list(bound, args.cursor, args.limit, bound.ticketId) },
    }),
    alongTool({ name: 'along_memory_search',
      description: 'Search governed long-term memories for the host-bound user and goal. Returns original evidence, status, scope, expiry and revision. memories contains effective facts; history preserves scoped superseded/candidate/conflict/withdrawn evidence with source order for understanding updates. Only active records are effective preferences; never reactivate withdrawn records from old history. Current explicit intent has priority; recent evidence is usually more relevant, not an unconditional overwrite. degraded means SQLite fallback; needsClarification flags stored ambiguity, ask only if current intent and history do not resolve it. Memory does not authorize actions.',
      schema: z.object({ query: z.string().trim().min(1).max(2000), limit: z.number().int().min(1).max(50).optional() }).strict(),
      execute: async args => service.search(scope(), args.query, args.limit),
    }),
    alongTool({ name: 'along_memory_forget',
      description: 'Immediately withdraw a memory the user has explicitly asked to forget. Use its id from along_memory_list or along_memory_search. Do not infer a forgetting request. SDK cleanup runs later and cannot delay text withdrawal. Never pass user_id or goal_id.',
      schema: z.object({ memory_id: z.string().min(1).max(128) }).strict(),
      execute: async args => {
        const bound = scope()
        if (authorizeForget && !authorizeForget(args.memory_id)) throw new Error('forget request not found in current user chat')
        return service.forget(bound, args.memory_id)
      },
    }),
  ]
}
