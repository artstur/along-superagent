
import { expect, it } from 'vitest'
import { nextDailyTime, hasDailyMandate } from '../src/along/task-schedule.ts'

it('renews at the delegated civil time across DST gaps and folds, leap day, and an offline period', () => {
  const zone='America/New_York'
  const wall='2026-03-07T07:30:00Z' // 02:30 before the DST gap
  const gap=nextDailyTime(wall,zone,Date.parse(wall))
  expect(gap).toBe('2026-03-08T07:30:00.000Z')
  expect(nextDailyTime(gap,zone,Date.parse(gap),wall)).toBe('2026-03-09T06:30:00.000Z')
  expect(nextDailyTime('2026-10-31T05:30:00Z',zone,Date.parse('2026-10-31T06:00Z'))).toBe('2026-11-01T05:30:00.000Z')
  expect(nextDailyTime('2024-02-27T15:00Z','Asia/Shanghai',Date.parse('2024-02-29T10:00Z'))).toBe('2024-02-29T15:00:00.000Z')
  expect(hasDailyMandate('请每晚提醒我复盘')).toBe(true)
  expect(hasDailyMandate('每天晚上十点提醒我睡觉，不要太晚。')).toBe(true)
  for(const text of ['只在今天提醒我','我每天走路','不用每天提醒','禁止每天提醒我。','我每天上班，明天提醒我取快递。','如果每天提醒我会怎么样','每天跑步。仅今天提醒我。']) expect(hasDailyMandate(text)).toBe(false)
})

// 「别忘了/不要忘了/don't forget」否定的是「忘记」，不是提醒动作：这是明确的每日提醒请求。
it('reads a forget-idiom as an affirmative daily mandate and still refuses real negations', () => {
  for (const text of ['每天别忘了提醒我喝水', '每天不要忘了提醒我吃药', '别忘了每天提醒我喝水', "Don't forget to remind me daily"])
    expect(hasDailyMandate(text), text).toBe(true)
  for (const text of ['不要每天提醒我', '每天不用提醒我', '别提醒我', '禁止每天提醒我'])
    expect(hasDailyMandate(text), text).toBe(false)
})
