/** Durable bounded aggregate windows from accepted, current trading_history reads. */
import type { DatabaseSync } from 'node:sqlite'
import type { OKXHistoryReport } from './okx-history.ts'

export const OKX_MEMORY_DDL = `
CREATE TABLE IF NOT EXISTS okx_memory_window (
 user_id TEXT NOT NULL REFERENCES user(id), goal_id TEXT NOT NULL REFERENCES goal(id),
 generation INTEGER NOT NULL, revision INTEGER NOT NULL, request_id TEXT NOT NULL REFERENCES source_state_read(id),
 window_start TEXT NOT NULL, window_end TEXT NOT NULL, complete INTEGER NOT NULL CHECK(complete IN (0,1)),
 fills INTEGER NOT NULL, orders INTEGER NOT NULL, bills INTEGER NOT NULL, fees TEXT NOT NULL,
 PRIMARY KEY(user_id,goal_id,generation,window_start,window_end)
);
CREATE INDEX IF NOT EXISTS okx_memory_recent ON okx_memory_window(user_id,goal_id,generation,window_end DESC,revision DESC);
`

const RETENTION_MS = 180 * 86_400_000
const MAX_WINDOWS = 32
type Scope = { userId: string; goalId: string; generation: number }
type Receipt = Scope & { revision: number; requestId: string }
type Fees = { amounts: Record<string, string>; complete: boolean }
const iso = (value: string | number) => new Date(value).toISOString()

export function readTradingWindowFees(value: string): Fees | undefined {
  if (value.length > 20_000) return undefined
  let decoded: unknown
  try { decoded = JSON.parse(value) } catch { return undefined }
  if (!decoded || typeof decoded !== 'object') return undefined
  const { amounts, complete } = decoded as Partial<Fees>
  if (Object.keys(decoded).length !== 2 || typeof complete !== 'boolean' || !amounts || typeof amounts !== 'object' || Array.isArray(amounts)) return undefined
  const fields = Object.entries(amounts)
  if (fields.length > 100 || fields.some(([currency, amount]) =>
    !/^[A-Z0-9]{1,24}$/.test(currency) || typeof amount !== 'string'
      || amount.length > 170 || !/^-?\d+(?:\.\d+)?$/.test(amount))) return undefined
  return { amounts, complete }
}

function sumDecimals(values: string[]): string {
  const parts = values.map(value => {
    const [whole, fraction = ''] = value.replace(/^-/, '').split('.')
    return { mantissa: BigInt(whole! + fraction) * (value.startsWith('-') ? -1n : 1n), scale: fraction.length }
  })
  const scale = Math.max(0, ...parts.map(part => part.scale))
  const total = parts.reduce((sum, part) => sum + part.mantissa * 10n ** BigInt(scale - part.scale), 0n)
  const digits = (total < 0n ? -total : total).toString().padStart(scale + 1, '0')
  const sign = total < 0n ? '-' : ''
  if (scale === 0) return sign + digits
  const whole = digits.slice(0, -scale), fraction = digits.slice(-scale).replace(/0+$/, '')
  return sign + whole + (fraction ? '.' + fraction : '')
}

function reportFees(report: OKXHistoryReport): Fees {
  const groups = report.groups.fills
  if (!report.coverage.complete || report.coverage.groupsTruncated || groups.some(group => !group.feeCcy)
    || groups.reduce((count, group) => count + group.fillCount, 0) !== report.totals.fills) return { amounts: {}, complete: false }
  const totals = new Map<string, string[]>(), unknown = new Set<string>()
  for (const { feeCcy, feeCashflow, missingValues } of groups) {
    if (feeCashflow === null || missingValues > 0) unknown.add(feeCcy)
    else {
      const values = totals.get(feeCcy) ?? []
      values.push(feeCashflow)
      totals.set(feeCcy, values)
    }
  }
  return { amounts: Object.fromEntries([...totals].filter(([currency]) => !unknown.has(currency))
    .map(([currency, values]) => [currency, sumDecimals(values)])), complete: unknown.size === 0 }
}

export function recordTradingWindow(db: DatabaseSync, read: Receipt, report: OKXHistoryReport, now: number): void {
  db.prepare(`INSERT INTO okx_memory_window(user_id,goal_id,generation,revision,request_id,window_start,window_end,complete,fills,orders,bills,fees)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,goal_id,generation,window_start,window_end) DO UPDATE SET
      revision=excluded.revision,request_id=excluded.request_id,complete=excluded.complete,fills=excluded.fills,
      orders=excluded.orders,bills=excluded.bills,fees=excluded.fees WHERE excluded.revision>okx_memory_window.revision`)
    .run(read.userId, read.goalId, read.generation, read.revision, read.requestId, iso(report.windowStart), iso(report.windowEnd),
      Number(report.coverage.complete), report.totals.fills, report.totals.orders, report.totals.bills, JSON.stringify(reportFees(report)))
  db.prepare(`DELETE FROM okx_memory_window WHERE user_id=? AND goal_id=? AND generation=? AND
      (window_end<? OR rowid NOT IN (SELECT rowid FROM okx_memory_window WHERE user_id=? AND goal_id=? AND generation=?
        ORDER BY window_end DESC,revision DESC,rowid DESC LIMIT ?))`)
    .run(read.userId, read.goalId, read.generation, iso(now - RETENTION_MS), read.userId, read.goalId, read.generation, MAX_WINDOWS)
}

/** Use only after the current ready receipt has passed source authorization. */
export function compareTradingWindow(db: DatabaseSync, scope: Scope, report: OKXHistoryReport, now: number) {
  if (!report.coverage.complete) return { status: 'insufficient' as const, reason: 'current_coverage_incomplete' }
  const end = Date.parse(report.windowEnd), start = Date.parse(report.windowStart)
  const rows = db.prepare(`SELECT * FROM okx_memory_window WHERE user_id=? AND goal_id=? AND generation=?
      AND complete=1 AND window_end>=? AND window_end<? ORDER BY window_end DESC,revision DESC,rowid DESC`)
    .all(scope.userId, scope.goalId, scope.generation, iso(now - RETENTION_MS), iso(end))
  const older = rows.find(row => Date.parse(String(row.window_end)) - Date.parse(String(row.window_start)) === end - start)
  if (!older) return { status: 'insufficient' as const, reason: 'no_equal_length_complete_window' }
  const priorFees = readTradingWindowFees(String(older.fees))
  if (!priorFees) return { status: 'insufficient' as const, reason: 'stored_window_unavailable' }
  const currentFees = reportFees(report)
  const currencies = Object.keys(currentFees.amounts).filter(currency => Object.hasOwn(priorFees.amounts, currency)).sort()
  const fees = currencies.slice(0, 10).map(currency => {
    const previous = priorFees.amounts[currency]!, current = currentFees.amounts[currency]!
    return { currency, previous, current, delta: sumDecimals([current, previous.startsWith('-') ? previous.slice(1) : '-' + previous]) }
  })
  const counts = (previous: number, current: number) => ({ previous, current, delta: current - previous })
  return {
    status: 'active' as const,
    method: 'equal_length_complete_report_totals',
    windowsOverlap: Date.parse(String(older.window_end)) >= start,
    interpretation: 'Changes compare rolling report totals. Overlapping time is shared and these changes do not establish returns.',
    previous: { start: String(older.window_start), end: String(older.window_end), requestId: String(older.request_id),
      revision: Number(older.revision) },
    current: { start: iso(start), end: iso(end) },
    fills: counts(Number(older.fills), report.totals.fills),
    orders: counts(Number(older.orders), report.totals.orders),
    bills: counts(Number(older.bills), report.totals.bills),
    fees, feesPartial: !currentFees.complete || !priorFees.complete || currencies.length > 10
      || currencies.length !== Object.keys(currentFees.amounts).length || currencies.length !== Object.keys(priorFees.amounts).length,
  }
}
