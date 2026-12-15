/** The opt-in provider fixture's payload shape: tools ride only when a caller passes any (ATS-262 image probe passes none). */
import { expect,it,vi } from 'vitest'
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { liveProvider } from './fixtures/along-live-provider.ts'

it('omits tools and tool_choice for a tool-free probe and keeps them for a caller with tools',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'along-live-provider-'))
  const envFile=join(directory,'env')
  writeFileSync(envFile,'MEMORY_LLM_BASE_URL=https://model.example.com/v1\nMEMORY_LLM_API_KEY=synthetic-key\nMEMORY_LLM_MODEL=synthetic-model\n',{mode:0o600})
  const bodies:Record<string,unknown>[]=[]
  vi.stubGlobal('fetch',vi.fn(async(_url:unknown,init:{body:string})=>{
    bodies.push(JSON.parse(init.body) as Record<string,unknown>)
    return {ok:true,json:async()=>({choices:[{message:{content:'ok'}}]})}
  }))
  try {
    const provider=liveProvider(envFile)
    await provider.infer([{role:'user',content:'hi'}],[])
    await provider.infer([{role:'user',content:'hi'}],[{type:'function',function:{name:'synthetic',parameters:{}}}])
    expect(bodies[0]).not.toHaveProperty('tools')
    expect(bodies[0]).not.toHaveProperty('tool_choice')
    expect(bodies[1]).toMatchObject({tools:[{type:'function',function:{name:'synthetic',parameters:{}}}],tool_choice:'auto'})
  } finally { vi.unstubAllGlobals(); rmSync(directory,{recursive:true,force:true}) }
})
