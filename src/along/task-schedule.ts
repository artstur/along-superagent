const day = 86_400_000
function civilClock(zone: string) {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: zone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
  return (instant: number) => {
    const p = Object.fromEntries(fmt.formatToParts(instant).map(({ type, value }) => [type, Number(value)]))
    return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!)
  }
}

function resolveCivil(target:number, civil:(instant:number)=>number):number {
  const offsets = [-day, day].map(delta => civil(target + delta) - (target + delta))
  const candidates = [...new Set(offsets)].map(offset => target - offset)
      .filter(instant => civil(instant) >= target).sort((a, b) => civil(a) - civil(b) || a - b)
  return candidates[0]!
}

export function civilDayBounds(at:string,zone:string,boundaryHour=0):[string,string] {
  const clock=civilClock(zone), offset=boundaryHour*3_600_000
  const dayStart=Math.floor((clock(Date.parse(at))-offset)/day)*day+offset
  return [new Date(resolveCivil(dayStart,clock)).toISOString(),new Date(resolveCivil(dayStart+day,clock)).toISOString()]
}

/** Shift each window from its original local clock, including across gaps and overlaps. */
export function civilMinutesAfter(at:string,zone:string,minutes:number):string {
  const clock=civilClock(zone)
  return new Date(resolveCivil(clock(Date.parse(at))+minutes*60_000,clock)).toISOString()
}

export function shiftCivilWeeks(original:string,zone:string,weeks:number):string {
  const at=Date.parse(original)
  if (!weeks) return new Date(at).toISOString()
  const civil=civilClock(zone)
  return new Date(resolveCivil(civil(at)+weeks*7*day,civil)+new Date(at).getUTCMilliseconds()).toISOString()
}

/** One civil-time occurrence each local day. During a DST gap move forward by the gap;
 * in an overlap use the earlier instant. Skip missed days after a host outage. */
export function nextDailyTime(original: string, zone: string, now: number, wallTime = original, weekday?: number): string {
  const civil=civilClock(zone)
  const local = civil(Date.parse(original)), time = civil(Date.parse(wallTime)) % day
  let date = Math.max(Math.floor(local / day) + 1, Math.floor(civil(now) / day))
  for (;;) {
    if (weekday !== undefined && ((new Date(date * day).getUTCDay() || 7) !== weekday)) { date++; continue }
    const target = date * day + time
    const candidate=resolveCivil(target,civil)
    if (candidate>now) return new Date(candidate).toISOString()
    date++
  }
}

/** The Worker identifies the mandate semantically. Require explicit daily language in the cited
 * original user instruction too: a daily goal metric alone never establishes a daily notification. */
export function hasDailyMandate(text: string): boolean {
  const daily = /每日|每天|每晚|每早|每晨|\bdaily\b|\bevery (?:day|morning|night|evening)\b/i
  const action = /提醒|安排|续排|推荐|通知|叫我|到点叫|督促|推送|\b(?:remind|schedul|recommend|notif|alert)/i
  const declined = /禁止|严禁|勿|别|不要|不用|取消|停止|不必|无需|不想|不再|不需要|不允许|不能|假如|如果|假设|例如|举例|是否|要不要|don't|do not|never|forbid|stop|cancel|what if|for example|if i/i
  return text.split(/[，,。！？!?;；\n]/).some(clause => {
    const verb = action.exec(clause)
    if (!verb || !daily.test(clause)) return false
    // A constraint after the requested action ("不要太晚") qualifies an affirmative mandate.
    // A daily habit in a different clause supplies no cadence for a one-off reminder.
    // 「别忘了/不要忘了/don't forget」否定的是「忘记」而不是提醒动作，先去掉这几种惯用语再判否定。
    const before = clause.slice(0, verb.index).replace(/(?:别|不要|勿|不)?忘了|\b(?:don't|do not|never)\s+forget(?:ting)?\b/gi, '')
    return !declined.test(before)
      && !/仅一次|只提醒一次|一次性|只[要在限]?[今这]天|one.off|just once|only once/i.test(clause)
  })
}
