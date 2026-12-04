import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { MEMORY_REPAIR_PLAN_FILE, memoryRepairReceiptPrefix, memoryRepairStatusFromFile, prepareMemoryRepairFromFile } from '../src/along/memory/repair.ts'
import { AlongStore } from '../src/along/store.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import type { MemoryStatus } from '../src/along/memory/model.ts'

const user = 'u_synthetic', other = 'u_unrelated', broad = '综合日常偏好'
const directories: string[] = []
let runtime: Host | undefined
afterEach(async () => {
  await runtime?.stop()
  runtime = undefined
  directories.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }))
})

function fixture(olderStatus: MemoryStatus = 'active') {
  const dir = mkdtempSync(join(tmpdir(), 'along-repair-'))
  directories.push(dir)
  const dataDir = join(dir, 'along-data'), path = join(dataDir, 'along.sqlite')
  const store = new AlongStore(path)
  store.assertUser(user, 'd_synthetic'); store.assertUser(other, 'd_other')
  let ordinal = 0
  const save = (owner: string, quote: string, topic: string, category: 'fact' | 'preference', status: MemoryStatus) => {
    const evidence = store.appendMessage({ userId: owner, eventId: 'synthetic-' + ++ordinal,
      role: 'user', direction: 'inbound', text: quote })
    return store.atomic(() => store.memory.save(owner, { quote, topic, category, assertion: 'explicit',
      sourceMessageIds: [evidence.id], replaces: [], conflictsWith: [], backendIds: [] }, evidence.seq, ['legacy-index-node'], status))
  }
  const old = save(user, '我想持续记录每周运动次数。', broad, 'preference', olderStatus)
  expect(store.resetWorkspace(user, 'synthetic-reset', 0)).toMatchObject({ version: 1 })
  store.memory.setStatus(user, old.id, 'conflict')
  const newer = save(user, '长期将提醒安排在晚上八点。', broad, 'preference', 'conflict')
  const question = save(user, '能不能把原记录导出来看看？', '数据导出', 'fact', 'active')
  const candidate = save(user, '我需要马上更改提醒吗？', '提醒更改', 'fact', 'candidate')
  const untouched = save(other, '每周六运动。', broad, 'preference', 'active')
  const request = { userId: user, operations: [
    { kind: 'downgrade_question', id: question.id },
    { kind: 'split_conflict', members: [{ id: old.id, topic: '运动次数记录偏好' }, { id: newer.id, topic: '提醒时段偏好' }] },
  ] }
  const file = join(dir, 'request.json')
  const prepare = (input: unknown = request) => {
    writeFileSync(file, JSON.stringify(input), { mode: 0o600 })
    return prepareMemoryRepairFromFile(dataDir, file)
  }
  const readReceipt = (hash: string) => {
    const snapshot = new DatabaseSync(path, { readOnly: true })
    try { return snapshot.prepare('SELECT value FROM meta WHERE key=?').get(memoryRepairReceiptPrefix(user) + hash)?.value }
    finally { snapshot.close() }
  }
  return { dir, dataDir, store, save, old, newer, question, candidate, untouched, request, file, prepare, readReceipt }
}

it('prepares without writes, restores only compatible selected conflicts, and durably applies once', () => {
  const f = fixture()
  try {
    const before = f.store.memory.memories(user)
    const plan = f.prepare()
    expect(plan.changes.map(change => [change.id, change.before, change.after])).toEqual([
      [f.question.id, 'active', 'candidate'], [f.old.id, 'conflict', 'active'], [f.newer.id, 'conflict', 'active'],
    ])
    expect(JSON.stringify(plan)).not.toContain(f.question.content)
    expect(JSON.stringify(plan)).not.toContain(f.old.content)
    expect(f.store.memory.memories(user)).toEqual(before)
    expect(f.readReceipt(plan.digest)).toBeUndefined()
    const planFile = join(f.dir, 'reviewed.json')
    writeFileSync(planFile, JSON.stringify(plan), { mode: 0o600 })
    expect(memoryRepairStatusFromFile(f.dataDir, planFile)).toEqual({ status: 'ready', digest: plan.digest, changed: 0 })
    const result = f.store.memory.applyRepair(plan)
    expect(result).toMatchObject({ status: 'applied', changed: 3, digest: plan.digest })
    expect(f.readReceipt(plan.digest)).toBe(result.appliedAt)
    expect(memoryRepairStatusFromFile(f.dataDir, planFile)).toEqual(result)
    expect(f.store.memory.effective(user).map(row => [row.id, row.topic])).toEqual([
      [f.old.id, '运动次数记录偏好'], [f.newer.id, '提醒时段偏好'],
    ])
    const after = f.store.memory.memories(user)
    const demoted = after.find(row => row.id === f.question.id)
    expect(demoted).toEqual({ ...f.question, status: 'candidate', revision: f.question.revision + 1 })
    expect(after.find(row => row.id === f.candidate.id)).toEqual(f.candidate)
    expect(f.store.memory.memories(other)).toEqual([f.untouched])
    expect(f.store.memory.sources(user, f.old.sourceMessageIds)).toEqual([])
    expect(f.store.memory.applyRepair(plan)).toMatchObject({ status: 'already_applied', changed: 0 })
    expect(f.store.memory.memories(user)).toEqual(after)
  } finally { f.store.close() }
})

it('rejects stale or modified plans without even downgrading the first selected statement', () => {
  const f = fixture()
  try {
    const plan = f.prepare()
    expect(() => f.store.memory.applyRepair({ ...plan, digest: 'a'.repeat(64) })).toThrow('memory_repair_plan_changed')
    f.store.memory.setStatus(user, f.newer.id, 'superseded')
    expect(() => f.store.memory.applyRepair(plan)).toThrow('memory_repair_ineligible_record')
    const planFile = join(f.dir, 'reviewed.json')
    writeFileSync(planFile, JSON.stringify(plan), { mode: 0o600 })
    expect(memoryRepairStatusFromFile(f.dataDir, planFile)).toEqual({ status: 'skipped', digest: plan.digest, changed: 0,
      reason: 'memory_repair_ineligible_record' })
    expect(f.readReceipt(plan.digest)).toBeUndefined()
    expect(f.store.memory.effective(user)).toEqual([f.question])
  } finally { f.store.close() }
})

it('rejects scope tampering, topic collisions, withdrawn memories and the reset fence', () => {
  const f = fixture()
  try {
    expect(() => f.prepare({ ...f.request, userId: other })).toThrow('memory_repair_ineligible_record')
    f.save(user, '维护运动记录。', '运动次数记录偏好', 'preference', 'active')
    expect(() => f.prepare()).toThrow('memory_repair_topic_in_use')
    f.store.memory.forget(user, f.old.id)
    expect(() => f.prepare()).toThrow('memory_repair_ineligible_record')
  } finally { f.store.close() }
  const g = fixture('conflict')
  try { expect(() => g.prepare()).toThrow('memory_repair_workspace_reset') }
  finally { g.store.close() }
})

it('requires owner-only regular files and never follows request symlinks', () => {
  const f = fixture()
  try {
    f.prepare()
    chmodSync(f.file, 0o644)
    expect(() => prepareMemoryRepairFromFile(f.dataDir, f.file)).toThrow('memory_repair_insecure_file')
    const alias = join(f.dir, 'symlink.json')
    symlinkSync(f.file, alias)
    expect(() => prepareMemoryRepairFromFile(f.dataDir, alias)).toThrow('memory_repair_file_unreadable')
  } finally { f.store.close() }
})

it('includes only a scoped repair timestamp receipt in dedicated handoff data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'along-repair-handoff-'))
  directories.push(dir)
  const store = new AlongStore(join(dir, 'along.sqlite'))
  const userId = 'u_abcdefab', deviceId = 'd_abcdefab'
  try {
    store.assertUser(userId, deviceId)
    const goal = store.insertGoal({ userId, domain: 'custom' })
    const source = store.appendMessage({ userId, eventId: 'repair-handoff-source', role: 'user', direction: 'inbound', text: '当前需要跑一次吗？' })
    const question = store.atomic(() => store.memory.save(userId, { quote: source.text, topic: '跑步', category: 'fact',
      assertion: 'explicit', sourceMessageIds: [source.id], replaces: [], conflictsWith: [], backendIds: [] }, source.seq, [], 'active'))
    const requestFile = join(dir, 'request.json')
    writeFileSync(requestFile, JSON.stringify({ userId, operations: [{ kind: 'downgrade_question', id: question.id }] }), { mode: 0o600 })
    const plan = prepareMemoryRepairFromFile(dir, requestFile)
    const result = store.memory.applyRepair(plan)
    const packet = store.exportPersonalHandoff({ sourceUserId: userId, sourceDeviceId: deviceId, goalIds: [goal.id],
      targetOrigin: 'https://along.example.com', migrationId: 'synthetic-repair-handoff',
      createdAt: '2026-11-30T00:00:00.000Z', activationPermitSHA256: 'a'.repeat(64), hostCompanionSHA256: 'b'.repeat(64) })
    expect(packet.data.meta).toContainEqual({ key: memoryRepairReceiptPrefix(userId) + plan.digest, value: result.appliedAt })
  } finally { store.close() }
})

it('consumes a valid plan under the real startup path and leaves the runtime available on invalid plans', async () => {
  const f = fixture(), plan = f.prepare()
  f.store.close()
  const stateDir = join(f.dir, 'state')
  mkdirSync(stateDir)
  const configuration = new Store(join(stateDir, 'orchestrator.sqlite'))
  configuration.saveSettings({ ...configuration.settings(),
    sources: { along: { enabled: true, config: {} }, github: { enabled: false, config: {} } } })
  configuration.close()
  const staged = join(f.dataDir, MEMORY_REPAIR_PLAN_FILE)
  writeFileSync(staged, '{"bad-plan":true}', { mode: 0o600 })
  runtime = await startRuntime(undefined, { dir: stateDir, alongStateDir: f.dataDir })
  expect(runtime.runtime.along!.service.alongStore.memory.effective(user)).toEqual([f.question])
  await runtime.stop(); runtime = undefined
  writeFileSync(staged, JSON.stringify(plan))
  runtime = await startRuntime(undefined, { dir: stateDir, alongStateDir: f.dataDir })
  expect(runtime.runtime.along!.service.alongStore.memory.effective(user).map(row => row.id).sort()).toEqual([f.old.id, f.newer.id].sort())
  const receipt = f.readReceipt(plan.digest)
  expect(receipt).toEqual(expect.any(String))
  await runtime.stop(); runtime = undefined
  runtime = await startRuntime(undefined, { dir: stateDir, alongStateDir: f.dataDir })
  expect(f.readReceipt(plan.digest)).toBe(receipt)
  expect(runtime.runtime.along!.service.alongStore.memory.memories(user).find(row => row.id === f.question.id)?.revision).toBe(2)
})
