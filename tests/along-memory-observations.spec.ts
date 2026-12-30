import { describe, expect, it } from 'vitest'
import { sleepOnsetMedian } from '../src/along/memory/observations.ts'

// Minutes are offsets from the 18:00 night-window start on a 1440-minute circle.
describe('observed sleep onset median', () => {
  it('keeps ordinary nights clustered around midnight unchanged', () => {
    // 23:40, 23:50, 00:10, 00:20, 00:30 -> 00:10
    expect(sleepOnsetMedian([340, 350, 370, 380, 390])).toBe(370)
    expect(sleepOnsetMedian([370, 370, 370, 370, 370])).toBe(370)
    expect(sleepOnsetMedian([340, 350, 370, 380])).toBeUndefined()
  })

  it('cuts the circle at the largest gap instead of averaging across the 18:00 boundary', () => {
    // 23:00, 23:10, 23:20, 17:00, 17:10, 17:20 -> circular median 20:10, not 08:10 (linear).
    expect(sleepOnsetMedian([300, 310, 320, 1380, 1390, 1400])).toBe(130)
    // Odd count with one late outlier is still dominated by the midnight cluster.
    expect(sleepOnsetMedian([300, 310, 320, 330, 1380])).toBe(310)
  })
})
