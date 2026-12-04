/** Time real concurrent registered-ticket lookups against newly started Hy-Memory owners. */
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {tmpdir} from 'node:os'
import {join, dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {performance} from 'node:perf_hooks'
import {AlongStore, MemoryService, HyMemoryBackend} from '../lib/along-memory.js'

const project=resolve(dirname(fileURLToPath(import.meta.url)),'..')
const [python,envFile,output]=process.argv.slice(2)
assert(python&&envFile&&output,'Pass the existing test Python, private provider env file and report path')
const checkout = spawnSync('git', ['-C',project,'rev-parse','--show-toplevel','--verify','HEAD'], {encoding:'utf8'})
const [topLevel, source] = checkout.status === 0 ? checkout.stdout.trim().split('\n') : []
const provenance = topLevel === project && /^[0-9a-f]{40}$/.test(source ?? '') ? {source} : {}
const rows=[]
for(let i=0;i<10;i++){
  const dir=mkdtempSync(join(tmpdir(),'along-cold-comparison-'))
  const store=new AlongStore(join(dir,'along.sqlite'))
  const sdk=new HyMemoryBackend({python,envFile,script:join(project,'scripts/along-memory-service.py'),
    dataDir:join(dir,'sdk'),workerRoot:join(dir,'worker'),timeoutMs:120000})
  let searches=0
  const backend={search:input=>{searches++;return sdk.search(input)},close:()=>sdk.close(),
    extract:input=>sdk.extract(input),clearUser:id=>sdk.clearUser(id)}
  const service=new MemoryService(store,backend)
  try{
    const lookup=(user,goal,ticket)=>service.search({userId:user,goalId:goal,ticketId:ticket},'学习安排')
    function seed(suffix,quote){
      const user='u_cold_'+suffix,goal='g_cold_'+suffix
      store.assertUser(user,'d_cold_'+suffix)
      store.insertGoal({userId:user,goalId:goal,domain:'custom'})
      const msg=store.appendMessage({userId:user,eventId:'source',role:'user',direction:'inbound',text:quote})
      const id='fixture_index_'+suffix
      const fact=store.memory.save(user,{topic:'学习安排',category:'preference',assertion:'explicit',quote,goalId:goal,
        sourceMessageIds:[msg.id],backendIds:[id],replaces:[],conflictsWith:[]},msg.seq,[id],'active')
      return {user,goal,id:fact.id}
    }
    const a=seed('red','我想在午休学习。'),b=seed('blue','我想在晚饭后学习。')
    async function measured(scope,ticket){
      const start=performance.now(),result=await lookup(scope.user,scope.goal,ticket)
      return {ms:performance.now()-start,degraded:result.degraded,own:result.memories.some(m=>m.id===scope.id),
        other:result.memories.some(m=>m.id!==scope.id)}
    }
    const [cold,coalesced,parallel]=await Promise.all([measured(a,'ticket_a'),measured(a,'ticket_b'),measured(b,'ticket_c')])
    rows.push({cold,coalesced,parallel,searches})
    for(const result of [cold,coalesced,parallel]){assert(result.own);assert(!result.other)}
    assert.equal(searches,1)
  }finally{
    await service.close()
    store.close()
    rmSync(dir,{recursive:true,force:true})
    mkdirSync(dirname(output),{recursive:true})
    writeFileSync(output,JSON.stringify({kind:'real-sdk-cold-worker-synthetic-index-and-scoped-sqlite',...provenance,rows},null,2)+'\n',{mode:0o600})
  }
}
