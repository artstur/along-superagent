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

// Rank the original quotation as a guardrail. This does not turn a candidate or an inferred dislike into an effective rule.
const limitsChoice = /不要|不能|不得|不可以|不可|拒绝|不再|绝不|避免|排除|禁止|不接受|不允许|不希望|不想|不喜欢|只(?:能|可|做|接受|在)|必须|至少|最多|仅限|\b(?:never|avoid|except|cannot|can't|must|only|no|not|don't|without)\b/iu
const family=(record:GovernedMemory)=>JSON.stringify([record.goalId,record.topic])
export const isLimit=(row:GovernedMemory)=>row.category==='temporary' || limitsChoice.test(row.content)

// Account temporary statements are read candidates for a time decision. Semantic
// applicability is judged from the source quotation, never from a phrase whitelist.
const daypart=String.raw`(?:凌晨|清早|清晨|早晨|早间|早上|上午|午间|午休|中午|下午|傍晚|晚上|晚间|夜间|白天|\d{1,2}(?::\d{2}|点|时))`
const englishTime=String.raw`(?:mornings?|noon|lunchtimes?|afternoons?|evenings?|nights?|\d{1,2}(?::\d{2})?\s*[ap]m)`
const personalWindow=new RegExp([
  String.raw`(?:^|[。，,；;])\s*(?:(?:今天|今[早晚]|这周|本周|这几天)?我?|我(?:今天|这周|本周))\s*(?:只(?:能|有|在)|仅(?:能|在)|不能)\s*在?${daypart}(?:前|后|才)?(?:活动|安排(?:事情|活动)?|有空|有时间|方便)(?=$|[。，,；;！!？?])`,
  String.raw`\bI(?:'m| am)? (?:only )?(?:available|free|unavailable) (?:only )?(?:(?:in|at|after|before) )?(?:the )?${englishTime}(?=$|[.,;!?])`,
].join('|'),'iu')
export function planningAvailability(row:GovernedMemory) {
  if(row.planningScope)return row.planningScope==='availability'
  // Preserve the previously shipped canonical fallback only for unclassified
  // legacy rows. Paraphrases are classified once by normal semantic extraction.
  return personalWindow.test(row.content) || /(?:只|才|没|不).{0,18}(?:有空|有时间|抽得出时间)(?:[。.!！]?$)|(?:only (?:free|available)|unavailable)\b/iu.test(row.content.trim())
}
const timeChoice=new RegExp(String.raw`什么时候|何时|(?:哪|什么).{0,3}(?:时间|时段)|日程|排期|(?:选|安排|合适|适合|改到|改成|挪到).{0,100}${daypart}|${daypart}.{0,60}(?:选|安排|合适|适合)|\b(?:when|schedule|reschedule)\b`,'iu')
export function currentAvailability(rows:GovernedMemory[],query:string,scheduledAt?:string) {
  if (!scheduledAt && !timeChoice.test(query)) return []
  return rows.filter(row=>row.category==='temporary' && row.goalId===undefined && planningAvailability(row)
    && (!scheduledAt || !row.expiresAt || Date.parse(scheduledAt)<Date.parse(row.expiresAt))).sort((a,b)=>b.sourceSeq-a.sourceSeq).slice(0,8)
}

/** Keep the bounded decision window from filling with newer ordinary preferences about the same activity. */
export function decisionWindow(ranked:GovernedMemory[], active:GovernedMemory[], history:GovernedMemory[], goalId:string|undefined, limit:number) {
  const corrected=new Set(history.filter(row=>row.status==='superseded').map(family))
  const important=(row:GovernedMemory)=>isLimit(row) || corrected.has(family(row))
  const relevant=new Set(ranked)
  // A goal-scoped explicit constraint remains a candidate for that goal even when the task uses a pronoun.
  if (goalId) for (const row of active) if (row.goalId===goalId && important(row)) relevant.add(row)
  const required:GovernedMemory[]=[],ordinary:GovernedMemory[]=[]
  for (const row of relevant) (important(row)?required:ordinary).push(row)
  const ordered=[...required,...ordinary]
  return {items:ordered.slice(0,limit),remaining:Math.max(0,ordered.length-limit),remainingConstraints:Math.max(0,required.length-limit),
    nextTopics:[...new Set(required.slice(limit).map(row=>row.topic))].slice(0,4)}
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
