import type { GovernedMemory } from './model.ts'
import type { DerivedMemory } from './observations.ts'

// Local recall can match the user's words when the optional semantic index is unavailable.
const segmenter = new Intl.Segmenter('zh', {granularity:'word'})
const stop = new Set('的 了 我 你 他 她 这 那 是 在 也 就 都 把 到 再 请 不 要 和 有 按 会 可 想 给 让 以 后 帮我 我们 可以 今天 这次 这个 那个 下次 当前 以后 安排 根据 之前 帮忙 进行 如何 什么 怎么 一下 a an the to in of on at and or please my me i you for this that'.split(' '))
const normalize = (text:string) => text.normalize('NFKC').toLowerCase()
export function memoryTerms(query:string): string[] {
  const text=normalize(query)
  const terms=new Set([...segmenter.segment(text)].filter(t=>t.isWordLike && !stop.has(t.segment)).map(t=>t.segment))
  // Common query categories also find a specific recorded example in an unindexed statement.
  if (/运动|锻炼|exercise/u.test(text)) for (const word of ['健身','训练','散步','徒步','跑步','骑行','游泳','workout']) terms.add(word)
  if (/常住|居住|住址|residence/u.test(text)) for (const word of ['居住','住址','常住','住在','residence']) terms.add(word)
  return [...terms]
}
function relevance(text:string, terms:string[]):number {
  const normalized=normalize(text)
  let words:Set<string>|undefined
  let score=0
  for(const term of terms) {
    if (!normalized.includes(term)) continue
    if (term.length>1 && /\p{Script=Han}/u.test(term)) {score+=term.length;continue}
    words??=new Set([...segmenter.segment(normalized)].filter(t=>t.isWordLike).map(t=>t.segment))
    if(words.has(term))score+=term.length
  }
  return score
}
export function relevantStatements(rows:GovernedMemory[],terms:string[]):GovernedMemory[] {
  return rows.map(row=>({row, score:relevance(row.topic+' '+row.content,terms)}))
    .filter(x=>x.score>0).sort((a,b)=>b.score-a.score || b.row.sourceSeq-a.row.sourceSeq).map(x=>x.row)
}
const observationNames:Record<string,string>={
  sleep:'睡眠 入睡 作息 sleep',workout:'运动 训练 健身 散步 锻炼 workout',steps:'步数 步行 steps',
  weight:'体重 称重 weight',active_energy:'活动消耗 热量 能量 active energy',
  resting_heart_rate:'静息心率 心率 resting heart rate',wrist_temperature:'手腕温度 腕温 wrist temperature',
}
export function relevantObservations(rows:DerivedMemory[], terms:string[], taskId?:string):DerivedMemory[] {
  return rows.map(row=>{
    const notes=Array.isArray(row.data.recent)?row.data.recent.flatMap(x=>typeof x?.note==='string'?[x.note]:[]):[]
    const label=row.kind==='feedback' ? ['反馈 feedback',row.data.activity,...notes].join(' ') : observationNames[row.attributeKey.split('.')[1]!] ?? row.attributeKey
    const sameTask=taskId && (row.data.taskId===taskId || Array.isArray(row.data.taskIds) && row.data.taskIds.includes(taskId))
    return {row,score:sameTask?Infinity:relevance(label,terms)}
  }).filter(x=>x.score>0).sort((a,b)=>b.score-a.score).map(x=>x.row)
}
