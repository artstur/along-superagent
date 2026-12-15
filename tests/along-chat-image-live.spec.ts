/**
 * Opt-in real inference for a chat message that carries an image (ATS-262). Never uses a formal phone or cloud workspace.
 *
 * What this proves: the real endpoint accepts ONE user message holding both the text and the staged image bytes of an
 * accepted Along event, and the committed Worker prompt makes it answer with a meal analysis instead of a question.
 * What it does not prove: DSH's own provider adapter (pinned by tests/along-chat-image-delivery.spec.ts and
 * src/app/delivery.ts) and the phone end-to-end path, which stay manual acceptance steps.
 */
import { expect,it } from 'vitest'
import { mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname,extname,join,resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { AlongStore } from '../src/along/store.ts'
import { createInbox } from '../src/along/inbox.ts'
import { composeAlongPrompt } from '../src/app/along-prompts.ts'
import { defaultPrompts } from '../src/app/prompts.ts'
import { bundledSkills } from '../src/app/skill-files.ts'
import { liveProvider } from './fixtures/along-live-provider.ts'

const enabled=process.env.ALONG_LIVE_CHAT_IMAGE_EVAL==='1'
const MEDIA_TYPES:Record<string,string>={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif'}
const TEXT='这是我的午餐，帮我看看。我的目标是「每周三次力量训练，控制体重」。'
// 探针不注册工具，而 Worker 提示词要求先读会话：不声明这一点，模型会把工具调用标记当正文吐出来，
// 得到的就不是答复（2026-12-15 首次实跑即如此）。只改探测输入，断言不变。
const PROBE_NOTE='（本次探测不注册任何工具：请直接用中文给出这一餐的分析，不要调用工具。）'

it.skipIf(!enabled)('sends the accepted event text and its staged image as one user message to the real model',async()=>{
 const provider=liveProvider(process.env.ALONG_LIVE_CHAT_IMAGE_ENV_FILE)
 const imagePath=process.env.ALONG_LIVE_CHAT_IMAGE_FILE
 const expected=(process.env.ALONG_LIVE_CHAT_IMAGE_EXPECT??'').split(',').map(item=>item.trim()).filter(Boolean)
 if(!imagePath||!expected.length) throw new Error('Provide ALONG_LIVE_CHAT_IMAGE_FILE and ALONG_LIVE_CHAT_IMAGE_EXPECT')
 const mediaType=MEDIA_TYPES[extname(imagePath).toLowerCase()]
 if(!mediaType) throw new Error('Unsupported image type')
 const data=new Uint8Array(readFileSync(imagePath))
 const directory=mkdtempSync(join(tmpdir(),'along-chat-image-live-'))
 const store=new AlongStore(join(directory,'along.sqlite'))
 try {
  const userId='u_live_image',deviceId='d_live_image',eventId='evt-live-image'
  store.assertUser(userId,deviceId)
  const staged=store.stageChatImage({userId,deviceId,eventId,workspaceVersion:0,mediaType,data})
  expect(staged.conflict).toBe(false)
  expect(createInbox(store).acceptEvent({event_id:eventId,schema_version:'1',event_type:'along.user_message',
    occurred_at:new Date().toISOString(),timezone:'Asia/Shanghai',workspace_version:0,
    payload:{event_type:'along.user_message',text:TEXT,attachment_id:staged.attachment_id}} as never,{userId,deviceId})).toMatchObject({status:'accepted'})
  // 服务端归属取图：出站的字节必须来自已接收事件的暂存行，而不是调用方手里的文件。
  const resolved=store.chatImageBytes(userId,eventId)
  expect(resolved?.data.byteLength).toBe(data.byteLength)
  const system=composeAlongPrompt(defaultPrompts(),{role:'worker'})+'\n\n## Loaded skill '+bundledSkills.alongHealth.name+'\n'+bundledSkills.alongHealth.content
  const base64=Buffer.from(resolved!.data).toString('base64')
  const {message,usage}=await provider.infer([{role:'system',content:system},
    {role:'user',content:[{type:'text',text:TEXT+'\n'+PROBE_NOTE},{type:'image_url',image_url:{url:`data:${resolved!.mediaType};base64,${base64}`}}]}],[])
  const reply=message.content??''
  const report={kind:'real-model-chat-image',model:provider.model,apiHost:provider.apiHost,
    promptSha256:createHash('sha256').update(system).digest('hex'),imageSha256:createHash('sha256').update(data).digest('hex'),
    usage:usage??{},reply,named:expected.filter(word=>reply.includes(word)),endsWithQuestion:/[?？]\s*$/.test(reply),
    boundary:'Actual inference with the committed Worker prompt and the accepted event staged bytes in one user message. Not a production phone, DSH provider adapter, cloud deployment or notification delivery.'}
  const output=resolve(process.env.ALONG_LIVE_CHAT_IMAGE_OUTPUT??'.artifacts/chat-image-live.json')
  mkdirSync(dirname(output),{recursive:true})
  writeFileSync(output,JSON.stringify(report,null,2)+'\n',{mode:0o600})
  expect(reply.length).toBeGreaterThan(0)
  expect(reply.length).toBeLessThanOrEqual(1200)
  expect(report.named.length).toBeGreaterThan(0)
  expect(report.endsWithQuestion).toBe(false)
  // 图片字节不进业务同步，也不进这份报告。
  const sample=base64.slice(0,64)
  expect(JSON.stringify(store.workspaceSync(userId,0,200,1)).includes(sample)).toBe(false)
  expect(JSON.stringify(report).includes(sample)).toBe(false)
 } finally { store.close(); rmSync(directory,{recursive:true,force:true}) }
},300000)
