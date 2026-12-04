import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import type { AlongStore } from './store.ts'
import { ARRANGEMENT,type Arrangement } from './task-occurrence.ts'

const id=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/)
export const LINK=z.object({
  source_task_id:id,source:z.discriminatedUnion('kind',[
    z.object({kind:z.literal('occurrence'),id}).strict(),
    z.object({kind:z.literal('suggestion'),id,version:z.number().int().positive()}).strict()]),
  move:z.object({task_id:id,occurrence_id:id,revision:z.number().int().positive(),scheduled_at:z.iso.datetime({offset:true})}).strict().optional(),
  evidence:z.string().trim().min(2).max(300)
}).strict()
type Link=z.infer<typeof LINK>
const requestsLink = (text:string) => /联动|计入|同步|跟随|关联|算入|link|count toward/i.test(text)
  && !/不要|不用|别|如果|don't|do not/i.test(text)
export const LINK_DDL=`CREATE TABLE IF NOT EXISTS goal_event_link (
 id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES user(id),goal_id TEXT NOT NULL REFERENCES goal(id),
 task_id TEXT NOT NULL REFERENCES user_task(id),mandate_event TEXT NOT NULL,definition TEXT NOT NULL,
 dirty INTEGER NOT NULL DEFAULT 1,fact TEXT,notice TEXT,prior_window TEXT,applied_revision INTEGER,resume_revision INTEGER
);
CREATE INDEX IF NOT EXISTS linked_task ON goal_event_link(user_id,task_id);`

/** Reconcile source facts against the receiving goal’s explicitly authorized dependency. */
export class GoalEventLinks {
  constructor(private readonly db:DatabaseSync) {}
  /** Reveal only references the person named in the receiving goal's current linking instruction. */
  namedSources(store:AlongStore,user:string,goal:string,event?:string) {
    if (!event || store.findInboxEvent(user,event)?.eventType!=='along.user_message'
      || !store.isCurrentChatInput(user,event,goal)) return []
    const chat=store.getMessage(user,`msg:${user}:${event}`)
    if (!chat || !store.messageLinkedToGoal(chat.id,goal) || !requestsLink(chat.text)) return []
    const matches=this.db.prepare(`SELECT t.id,t.content,t.goal_id FROM user_task t JOIN goal g ON g.id=t.goal_id
      WHERE t.user_id=? AND g.user_id=? AND t.goal_id!=? AND g.status='active' AND t.status!='cancelled'
      AND length(trim(t.content))>0 AND instr(?,t.content)>0 ORDER BY t.id`).all(user,user,goal,chat.text)
    return matches.map(row=>{
      const task=String(row.id)
      const occurrences=store.occurrences.projected(task).map(o=>({id:o.id,result:o.result,scheduled_at:o.arrangement.scheduled_at}))
      const suggestions=store.suggestions.visible(user,String(row.goal_id),new Date().toISOString())
        .filter(s=>s.sourceTaskId===task).map(s=>({id:s.id,version:s.version}))
      return {task_id:task,content:String(row.content),occurrences,suggestions}
    })
  }
  authorize(store:AlongStore,user:string,goal:string,event:string,link:Link) {
    const chat=store.getMessage(user,`msg:${user}:${event}`),task=store.getTask(user,link.source_task_id)
    if (!chat || chat.role!=='user' || chat.audience!=='conversation' || !store.isCurrentChatInput(user,event,goal) ||
        !store.messageLinkedToGoal(chat.id,goal) || store.findInboxEvent(user,event)?.eventType!=='along.user_message' ||
        !task || task.goalId===goal || store.getGoal(user,task.goalId)?.status!=='active' || !chat.text.includes(link.evidence) ||
        !link.evidence.includes(task.content) || !requestsLink(link.evidence)) return false
    if (link.source.kind==='occurrence' ? !store.occurrences.byId(user,task.id,link.source.id) :
        !this.db.prepare('SELECT 1 FROM task_suggestion WHERE id=? AND version=? AND task_id=? AND user_id=? AND goal_id=?')
          .get(link.source.id,link.source.version,task.id,user,task.goalId)) return false
    if(link.move) {
      const dest=store.getTask(user,link.move.task_id),item=dest&&store.occurrences.byId(user,dest.id,link.move.occurrence_id)
      const clock=new Intl.DateTimeFormat('sv-SE',{timeZone:item?.timezone??'UTC',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(link.move.scheduled_at))
      const delegated=/(?:具体时间|改期时间|调整时间)(?:由你|你来|你|交给你)(?:决定|安排|定)|choose the new time/i.test(link.evidence)
      if ((!link.evidence.includes(clock) && !link.evidence.includes(link.move.scheduled_at) && !delegated) || dest?.goalId!==goal || dest.status!=='open' || !item || item.steps || item.sleep || item.health || item.result!=='pending' || item.revision!==link.move.revision ||
        !link.evidence.includes(dest.content) || !/调整|改到|改期|顺延|move|reschedule/i.test(link.evidence)) return false
    }
    const key=createHash('sha256').update(JSON.stringify([user,goal,task.id,link.source,link.move?.occurrence_id??''])).digest('hex')
    this.db.prepare(`INSERT INTO goal_event_link(id,user_id,goal_id,task_id,mandate_event,definition) VALUES(?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET mandate_event=excluded.mandate_event,definition=excluded.definition,
        dirty=1,resume_revision=NULL,applied_revision=NULL,prior_window=NULL
        WHERE goal_event_link.mandate_event!=excluded.mandate_event AND goal_event_link.notice='关联安排已变更，请通过聊天确认改期。'`).run(key,user,goal,task.id,event,JSON.stringify(link))
    return true
  }
  enqueue(user:string,task:string) {
    this.db.prepare(`UPDATE goal_event_link SET dirty=1 WHERE user_id=? AND (task_id=? OR json_extract(definition,'$.move.task_id')=?)`).run(user,task,task)
  }
  users() {
    return this.db.prepare('SELECT DISTINCT user_id FROM goal_event_link WHERE dirty=1').all().map(r=>String(r.user_id))
  }
  notes(user:string,goal:string) {
    return this.db.prepare('SELECT notice FROM goal_event_link WHERE user_id=? AND goal_id=? AND notice IS NOT NULL ORDER BY id').all(user,goal).map(r=>String(r.notice))
  }
  reconcile(store:AlongStore,user:string) {
    const rows=this.db.prepare(`SELECT * FROM goal_event_link WHERE user_id=?
      AND (dirty=1 OR json_extract(definition,'$.source.kind')='suggestion' AND notice IS NOT NULL AND fact IS NULL)
      ORDER BY id`).all(user)
    for (const row of rows) {
      try { store.atomic(()=>this.apply(store,user,row)) }
      catch { this.db.prepare('UPDATE goal_event_link SET dirty=1 WHERE id=?').run(row.id!) }
    }
  }
  private apply(store:AlongStore,user:string,row:Record<string,SQLOutputValue>) {
    const goal=String(row.goal_id),task=store.getTask(user,String(row.task_id)),link=JSON.parse(String(row.definition)) as Link
    let fact:string|null=null,notice:string|null=null,applied=row.applied_revision??null,prior=row.prior_window??null,resume=row.resume_revision??null
    if(task && store.getGoal(user,task.goalId)?.status==='active' && store.getGoal(user,goal)?.status==='active') {
      if(link.source.kind==='occurrence') {
        const item=store.occurrences.byId(user,task.id,link.source.id)
        if(item?.result==='completed') {
          fact=item.actionEventId??item.id
          notice=item.arrangement.title+' · '+new Intl.DateTimeFormat('zh-CN',{timeZone:item.timezone}).format(Date.parse(item.arrangement.scheduled_at))+' 已完成'
        }
      } else {
        const decision=this.db.prepare(`SELECT s.*,(SELECT MAX(n.version) FROM task_suggestion n WHERE n.id=s.id) AS latest FROM task_suggestion s
          WHERE id=? AND user_id=? AND task_id=? AND (version=? OR restored_from=?) ORDER BY version DESC LIMIT 1`)
          .get(link.source.id,user,task.id,link.source.version,link.source.version)
        if(decision && !decision.corrected_by && ['accepted','delegated'].includes(String(decision.state))) {
          fact=String(decision.decision_event);notice=task.content+' · 建议已接受'
        } else if(decision && decision.state==='pending' && decision.version===decision.latest && store.suggestions.visible(user,task.goalId,new Date().toISOString()).some(s=>s.id===decision.id && s.version===decision.version)) {
          notice=task.content+' · 待选建议'
        }
      }
      if(link.move) {
        const dest=store.getTask(user,link.move.task_id),item=dest&&store.occurrences.byId(user,dest.id,link.move.occurrence_id)
        const editable=dest?.goalId===goal && dest.status==='open' && item && item.result==='pending'
        if(fact && applied===null && editable && item.revision===(resume??link.move.revision)) {
          const window={...item.arrangement},delta=Date.parse(link.move.scheduled_at)-Date.parse(window.scheduled_at)
          for(const key of ['scheduled_at','prepare_at','action_at','action_until','confirm_until','remind_at'] as const)
            if(window[key]) window[key]=new Date(Date.parse(window[key])+delta).toISOString()
          // A relative move is not a new user mandate for a device-confirmed walking window.
          if (delta && window.walking_evidence) {
            delete window.walking_evidence
            window.detail='在调整后的活动时段内散步，完成后可手动确认。'
          }
          store.occurrences.reschedule(item,ARRANGEMENT.parse(window),item.timezone)
          prior=JSON.stringify(item.arrangement);applied=item.revision+1
        } else if(!fact && applied!==null) {
          if(editable && item.revision===applied && typeof prior==='string') {
            const restored=JSON.parse(prior) as Arrangement
            store.occurrences.reschedule(item,restored,item.timezone)
            if (restored.walking_evidence) store.reconcileWalking(user,{taskId:item.taskId})
            resume=item.revision+1
          }
          prior=null;applied=null
        } else if(fact && (!editable || item.revision!==(applied??resume??link.move.revision))) notice='关联安排已变更，请通过聊天确认改期。'
      }
    }
    this.db.prepare('UPDATE goal_event_link SET dirty=0,fact=?,notice=?,applied_revision=?,prior_window=?,resume_revision=? WHERE id=?')
      .run(fact,notice,applied,prior,resume,String(row.id))
    if(fact!==row.fact || notice!==row.notice || applied!==row.applied_revision)
      store.appendSync({userId:user,goalId:goal,kind:'goal_updated',payload:{link_id:row.id,source_event:fact}})
  }
}
