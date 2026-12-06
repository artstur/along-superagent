import type { DatabaseSync } from 'node:sqlite'
import type { Recommendation } from './recommendation.ts'
import type { AlongStore } from './store.ts'

export const ISSUE_DDL=`CREATE TABLE IF NOT EXISTS task_decision_context (
 task_id TEXT PRIMARY KEY REFERENCES user_task(id),occurrence_id TEXT REFERENCES task_occurrence(id),
 subject TEXT,dispatch_id TEXT,reason TEXT,observed_at TEXT
);`
const reasons:Record<string,string>={
 WEB_PROVIDER_CREDENTIAL_MISSING:'检索服务授权失效',WEB_PROVIDER_UNAVAILABLE:'检索服务不可用',
 WEB_PROVIDER_CONFIGURED_MISSING:'检索服务未配置',WEB_PROVIDER_MISCONFIGURED:'检索服务配置无效',
 WEB_FETCH_TIMEOUT:'读取网页超时',RESEARCH_TIMEOUT:'联网查询超时',WEB_ABORTED:'本次联网查询已取消'
}
/** Keep dispatch failure receipts and project them onto the bound decision. */
export class TaskIssueStore {
  constructor(private readonly db:DatabaseSync) {}
  bind(task:string,occurrence:string,subject:'weather'|'route') {
    this.db.prepare('INSERT INTO task_decision_context(task_id,occurrence_id,subject) VALUES(?,?,?)').run(task,occurrence,subject)
  }
  observe(store:AlongStore,user:string,taskId:string,dispatch:string,ticket:string,at:string,state:'failed'|'blocked') {
    const task=store.getTask(user,taskId)
    if(!task || task.trigger?.actor!=='agent') return
    const request=this.db.prepare("SELECT status FROM research_request WHERE user_id=? AND goal_id=? AND ticket_id=? AND status NOT IN ('started','ok') ORDER BY at DESC,rowid DESC LIMIT 1").get(user,task.goalId,ticket)
    const reason=reasons[String(request?.status)]??(state==='blocked'?'执行受阻，尚未取得结果':'本次执行失败，未产出结果')
    const write=this.db.prepare(`INSERT INTO task_decision_context(task_id,dispatch_id,observed_at,reason) VALUES(?,?,?,?)
      ON CONFLICT(task_id) DO UPDATE SET dispatch_id=excluded.dispatch_id,observed_at=excluded.observed_at,reason=excluded.reason
      WHERE task_decision_context.observed_at IS NULL OR task_decision_context.observed_at<excluded.observed_at`).run(taskId,dispatch,at,reason)
    if(write.changes) store.appendSync({userId:user,goalId:task.goalId,taskId,kind:'task_updated',payload:{task_id:taskId,execution_failure:{reason,at,dispatch_id:dispatch}}})
  }
  researchResult(store:AlongStore,user:string,goal:string,task:string,dispatch:string,result:Recommendation,at:string) {
    const context=this.db.prepare('SELECT subject FROM task_decision_context WHERE task_id=?').get(task)
    const checks=result.options.flatMap(o=>o.checks.filter(c=>c.kind==='weather'))
    if (context?.subject==='weather' && (!checks.length || checks.some(check=>check.status==='unknown'))) {
      const written=this.db.prepare('UPDATE task_decision_context SET dispatch_id=?,reason=?,observed_at=? WHERE task_id=? AND (observed_at IS NULL OR observed_at<=?)').run(dispatch,'未取得完整有效的天气依据',at,task,at)
      // 与 observe() 同样带上 dispatch_id：task-execution.ts 按 dispatch_id 归属回执，
      // 缺了它这条失败回执既清不掉，也可能被错认到窗口内另一个 dispatch 上。
      if(written.changes) store.appendSync({userId:user,goalId:goal,taskId:task,kind:'task_updated',payload:{task_id:task,execution_failure:{reason:'未取得完整有效的天气依据',at,dispatch_id:dispatch}}})
    } else if (result.status==='ready' || checks.length && checks.every(c=>c.status!=='unknown') && context?.subject==='weather') {
      this.settled(store,user,goal,task,dispatch,at)
    }
  }
  /** A dispatch that ends with a durable result clears only the failures it can outrank. */
  settled(store:AlongStore,user:string,goal:string,task:string,dispatch:string,at:string) {
    const row=this.db.prepare('SELECT dispatch_id FROM task_decision_context WHERE task_id=? AND reason IS NOT NULL').get(task)
    if(!row) return
    const failed=row.dispatch_id===null||row.dispatch_id===undefined?'':String(row.dispatch_id)
    // The same dispatch retrying into a durable result recovers in place; a receipt without dispatch scope keeps the time guard.
    if(!failed||failed===dispatch) { this.recovered(store,user,goal,task,at); return }
    // An older dispatch finishing late must never erase a newer failure.
    const failedAt=this.dispatchedAt(failed),settledAt=this.dispatchedAt(dispatch)
    if(failedAt&&settledAt&&failedAt<settledAt) this.recovered(store,user,goal,task,at)
  }
  private dispatchedAt(dispatch:string):string|undefined {
    const row=this.db.prepare('SELECT created_at FROM task_trigger_occurrence WHERE dispatch_event_id=? ORDER BY created_at DESC LIMIT 1').get(dispatch)
      ??this.db.prepare('SELECT created_at FROM health_dispatch WHERE event_id=?').get(dispatch)
    return row&&row.created_at!==null&&row.created_at!==undefined?String(row.created_at):undefined
  }
  recovered(store:AlongStore,user:string,goal:string,task:string,at:string) {
    const changed=this.db.prepare("UPDATE task_decision_context SET reason=NULL,observed_at=? WHERE task_id=? AND reason IS NOT NULL AND observed_at<=?").run(at,task,at)
    if(changed.changes)store.appendSync({userId:user,goalId:goal,taskId:task,kind:'task_updated',payload:{task_id:task}})
  }
  forTask(task:string) {
    const r=this.db.prepare('SELECT reason,observed_at FROM task_decision_context WHERE task_id=? AND reason IS NOT NULL').get(task)
    return r&&{reason:String(r.reason),at:String(r.observed_at)}
  }
  affected(user:string,goal:string) {
    return this.db.prepare(`SELECT c.occurrence_id,c.subject FROM task_decision_context c
      JOIN user_task t ON t.id=c.task_id JOIN task_occurrence o ON o.id=c.occurrence_id JOIN user_task a ON a.id=o.task_id
      WHERE t.user_id=? AND t.goal_id=? AND a.user_id=t.user_id AND a.goal_id=t.goal_id AND t.status!='cancelled'
      AND a.status='open' AND o.result='pending' AND c.reason IS NOT NULL`).all(user,goal)
      .map(r=>({occurrenceId:String(r.occurrence_id),text:r.subject==='weather'?'天气待核实':'路线待核实'}))
  }
}
