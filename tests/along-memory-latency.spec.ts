import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach,beforeEach,expect,it,vi } from 'vitest'
import { AlongStore } from '../src/along/store.ts'
import { MemoryService } from '../src/along/memory/service.ts'
import { INTERACTIVE_RECALL_WAIT_MS } from '../src/along/memory/interactive-recall.ts'
import type { MemoryBackend } from '../src/along/memory/model.ts'

let dir:string,store:AlongStore,service:MemoryService
const first={userId:'u_first',goalId:'g_first',ticketId:'ticket_a'}
const second={userId:'u_second',goalId:'g_second',ticketId:'ticket_b'}
function seed(scope:typeof first,text:string) {
  store.assertUser(scope.userId,'test_device')
  if(!store.getGoal(scope.userId,scope.goalId))store.insertGoal({...scope,domain:'custom'})
  const message=store.appendMessage({userId:scope.userId,eventId:'source_'+text,role:'user',direction:'inbound',text})
  return store.memory.save(scope.userId,{quote:text,topic:text,category:'preference',assertion:'explicit',sourceMessageIds:[message.id],
    backendIds:['index_'+text],replaces:[],conflictsWith:[]},message.seq,['index_'+text],'active')
}
function backend(search:MemoryBackend['search']) {
  service=new MemoryService(store,{search,extract:async()=>({backendIds:[],candidates:[]}),clearUser:async()=>{},close:async()=>{}})
}
function deferred<T>() {
  let resolve!:(value:T)=>void
  const promise=new Promise<T>(done=>{resolve=done})
  return {promise,resolve}
}
beforeEach(()=>{
  vi.useFakeTimers({toFake:['Date','setTimeout','clearTimeout']})
  dir=mkdtempSync(join(tmpdir(),'along-recall-'));store=new AlongStore(join(dir,'along.sqlite'))
})
afterEach(async()=>{await service?.close();store.close();rmSync(dir,{recursive:true,force:true});vi.useRealTimers()})

it('serves a 13-second cold search at the worker deadline, coalesces its callers and releases the backend when warm',async()=>{
  const row=seed(first,'我喜欢午后学习')
  const search=vi.fn<MemoryBackend['search']>()
  search.mockImplementationOnce(()=>new Promise(resolve=>setTimeout(()=>resolve(row.backendIds),13_000))).mockResolvedValue(row.backendIds)
  backend(search)
  const start=Date.now(),a=service.search(first,'学习'),b=service.search({...first,ticketId:'another_ticket'},'学习')
  let completed=false;void a.then(()=>{completed=true})
  await vi.advanceTimersByTimeAsync(INTERACTIVE_RECALL_WAIT_MS-1)
  expect(completed).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  for (const result of await Promise.all([a,b])) {
    expect(result.degraded).toBe(true)
    expect(result.memories.map(x=>x.id)).toEqual([row.id])
  }
  expect(Date.now()-start).toBe(900)
  expect(search).toHaveBeenCalledTimes(1)
  expect((await service.search(first,'学习')).degraded).toBe(true)
  expect((await service.search(first,'午后')).degraded).toBe(true)
  expect(search).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(13_000-INTERACTIVE_RECALL_WAIT_MS)
  expect((await service.search(first,'学习')).degraded).toBe(false)
  expect(search).toHaveBeenCalledTimes(2)
})
it('while one user waits, a second user gets only their own local evidence and no additional queued SDK work',async()=>{
  const a=seed(first,'我用白板学习'),b=seed(second,'我在公交上学习')
  const pending=deferred<string[]>(),search=vi.fn(()=>pending.promise)
  backend(search)
  const waiting=service.search(first,'学习')
  const start=Date.now()
  const result=await service.search(second,'学习')
  expect(Date.now()-start).toBe(0)
  expect(result.degraded).toBe(true);expect(result.memories.map(row=>row.id)).toEqual([b.id])
  expect(search).toHaveBeenCalledTimes(1)
  pending.resolve([...b.backendIds,...a.backendIds])
  expect((await waiting).memories.map(row=>row.id)).toEqual([a.id])
})
it('withdrawn evidence is never returned at timeout or revived by a late SDK answer',async()=>{
  const removed=seed(first,'学习用白板'),kept=seed(first,'学习用纸')
  const late=deferred<string[]>()
  const search=vi.fn<MemoryBackend['search']>().mockImplementationOnce(()=>late.promise).mockResolvedValue([...removed.backendIds,...kept.backendIds])
  backend(search)
  const waiting=service.search(first,'学习')
  await vi.advanceTimersByTimeAsync(100)
  store.memory.forget(first.userId,removed.id)
  await vi.advanceTimersByTimeAsync(INTERACTIVE_RECALL_WAIT_MS-100)
  const result=await waiting
  expect(result.degraded).toBe(true);expect(result.memories.map(row=>row.id)).toEqual([kept.id])
  late.resolve(removed.backendIds);await vi.advanceTimersByTimeAsync(1)
  expect((await service.search(first,'学习')).memories.map(row=>row.id)).toEqual([kept.id])
})
it('offline errors release the slot immediately; an explicit non-Worker caller retains the normal SDK wait',async()=>{
  const kept=seed(first,'学习需要安静')
  const search=vi.fn<MemoryBackend['search']>().mockRejectedValueOnce(new Error('offline'))
    .mockImplementationOnce(()=>new Promise(resolve=>setTimeout(()=>resolve(kept.backendIds),13_000)))
  backend(search)
  expect((await service.search(first,'学习')).degraded).toBe(true)
  const start=Date.now(),explicit=service.search({userId:first.userId,goalId:first.goalId},'学习')
  let completed=false;void explicit.then(()=>{completed=true})
  await vi.advanceTimersByTimeAsync(INTERACTIVE_RECALL_WAIT_MS)
  expect(completed).toBe(false)
  await vi.advanceTimersByTimeAsync(13_000-INTERACTIVE_RECALL_WAIT_MS)
  expect((await explicit).degraded).toBe(false)
  expect(Date.now()-start).toBe(13_000)
  expect(search).toHaveBeenCalledTimes(2)
})
it('shares the decision deadline and rebuilds a scoped fallback from SQLite while the optional index is cold',async()=>{
  seed(first,'平时留在午休锻炼')
  const msg=store.appendMessage({userId:first.userId,eventId:'weekday',text:'更乐意周二进行',role:'user',direction:'inbound'})
  const scoped=store.memory.save(first.userId,{quote:msg.text,topic:'时间窗口',goalId:first.goalId,category:'preference',
    assertion:'explicit',sourceMessageIds:[msg.id],backendIds:[],replaces:[],conflictsWith:[]},msg.seq,[],'active')
  const foreign=seed(second,'严禁清早占用时间')
  const late=deferred<string[]>(),search=vi.fn(()=>late.promise)
  backend(search)
  const query='活动如何排',a=service.decisionHints(first,query),b=service.decisionHints(first,query)
  await vi.advanceTimersByTimeAsync(INTERACTIVE_RECALL_WAIT_MS)
  for (const hints of await Promise.all([a,b])) {
    const result=service.context(first,[],{query,hints})
    expect(result.recall?.degraded).toBe(true)
    expect(result.memories.map(row=>row.id)).toEqual([scoped.id])
  }
  expect(search).toHaveBeenCalledTimes(1)
  late.resolve(foreign.backendIds)
})
