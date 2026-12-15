import {readFileSync,statSync} from 'node:fs'

/** Opt-in test credentials stay outside the synthetic conversation, tools and report. */
export function liveProvider(envPath:string|undefined) {
  if (!envPath || (statSync(envPath).mode & 0o077)!==0) throw new Error('Provide an owner-only test provider env file')
  const env:Record<string,string>={}
  for (const line of readFileSync(envPath,'utf8').split('\n')) {
    const match=/^(MEMORY_LLM_[A-Z_]+)=(.*)$/.exec(line)
    if (match) env[match[1]!]=match[2]!.trim().replace(/^(['"])(.*)\1$/,'$2')
  }
  const base=new URL(env.MEMORY_LLM_BASE_URL!),key=env.MEMORY_LLM_API_KEY,model=env.MEMORY_LLM_MODEL
  if (base.protocol!=='https:' || base.search || base.username || base.password || !key || !model) throw new Error('Invalid test model configuration')
  const endpoint=base.href.replace(/\/$/,'')+'/chat/completions'
  return {model,apiHost:base.hostname,async infer(messages:unknown[],tools:unknown[]) {
    const payload:Record<string,unknown>={model,messages,stream:false,[env.MEMORY_LLM_OUTPUT_TOKEN_PARAMETER??'max_tokens']:3000}
    // 无工具的探测（图片出站）不带 tools：部分端点拒绝空数组加 tool_choice。
    if(tools.length){payload.tools=tools;payload.tool_choice='auto'}
    if (env.MEMORY_LLM_OMIT_TEMPERATURE!=='true') payload.temperature=0.2
    if (env.MEMORY_LLM_EXTRA_BODY) Object.assign(payload,JSON.parse(env.MEMORY_LLM_EXTRA_BODY))
    const response=await fetch(endpoint,{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(60000)})
    if (!response.ok) throw new Error('model_http_'+response.status)
    const data=await response.json() as {choices?:{message:{content?:string;tool_calls?:{id:string;function:{name:string;arguments:string}}[]}}[];usage?:unknown}
    const message=data.choices?.[0]?.message
    if (!message) throw new Error('model_missing_message')
    return {message,usage:data.usage}
  }}
}
