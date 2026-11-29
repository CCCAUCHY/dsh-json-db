import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import * as nativeExecutor from '@deepseek-ai/dsh-tool-executor-native'
import * as jsonDb from '../index.js'

async function setup(t, config = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-json-db-plugin-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const rootCtx = new Context()
  t.after(() => rootCtx.fiber.dispose())
  await rootCtx.plugin(SystemPrompt, {})
  await rootCtx.plugin(ToolsService)
  await rootCtx.plugin(nativeExecutor)
  await rootCtx.plugin(jsonDb, { prefix: 'db_', dataDir, ...config })
  return { rootCtx, dataDir }
}

function agent(id) {
  return { id }
}

function execFor(value) {
  return { agent: value, signal: new AbortController().signal }
}

test('registers the three database tools with the configured prefix', async (t) => {
  const { rootCtx } = await setup(t)
  assert.equal(typeof rootCtx.tools.get('db_get')?.execute, 'function')
  assert.equal(typeof rootCtx.tools.get('db_put')?.execute, 'function')
  assert.equal(typeof rootCtx.tools.get('db_del')?.execute, 'function')
  assert.equal(rootCtx.tools.get('get'), undefined)
  assert.equal(rootCtx.tools.get('put'), undefined)
  assert.equal(rootCtx.tools.get('del'), undefined)
})

test('get/put/del persist session values, report actions, and replay history', async (t) => {
  const { rootCtx, dataDir } = await setup(t)
  const operator = agent('session-1')
  const exec = execFor(operator)
  const put = rootCtx.tools.get('db_put')
  const get = rootCtx.tools.get('db_get')
  const del = rootCtx.tools.get('db_del')

  const created = await put.execute({ key: 'notes.today', value: { name: 'alice', age: 20 } }, exec)
  assert.equal(created.action, 'created')
  assert.equal(created.created, true)
  assert.equal(created.seq, 1)

  const read = await get.execute({ key: 'notes.today' }, exec)
  assert.deepEqual(read.value, { name: 'alice', age: 20 })

  await new Promise(resolve => setTimeout(resolve, 12))
  const overwritten = await put.execute({ key: 'notes.today', value: true }, exec)
  assert.equal(overwritten.action, 'overwritten')
  assert.equal(overwritten.overwritten, true)
  assert.equal(overwritten.seq, 2)

  const replay = await get.execute({ key: 'notes.today', seq: 1 }, exec)
  assert.deepEqual(replay.value, { name: 'alice', age: 20 })
  assert.equal(Object.hasOwn(replay, 'seq'), false)
  assert.equal(Object.hasOwn(replay, 'timestamp'), false)
  const timed = await get.execute({ key: 'notes.today', timestamp: created.timestamp }, exec)
  assert.deepEqual(timed.value, { name: 'alice', age: 20 })
  assert.equal(timed.seq, 1)
  assert.equal(timed.timestamp, created.timestamp)
  await assert.rejects(get.execute({ key: 'missing' }, exec), /KEY_NOT_FOUND/)

  const removed = await del.execute({ key: 'notes.today' }, exec)
  assert.equal(removed.deleted, true)
  await assert.rejects(get.execute({ key: 'notes.today' }, exec), /KEY_NOT_FOUND/)
  await assert.rejects(del.execute({ key: 'notes.today' }, exec), /KEY_NOT_FOUND/)

  const namespace = join(dataDir, 'sessions', 'session-1')
  const checkpoint = JSON.parse(await readFile(join(namespace, 'checkpoint.json'), 'utf8'))
  assert.deepEqual(checkpoint, {})
  const redoName = readdir(namespace).then(names => names.find(name => name.startsWith('redo-') && name.endsWith('.jsonl')))
  const redo = (await readFile(join(namespace, await redoName), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(redo.slice(1).map(item => item.op), ['put', 'put', 'del'])
  assert.deepEqual(redo.slice(1).map(item => item.seq), [1, 2, 3])
})

test('a failed del does not create a namespace', async (t) => {
  const { rootCtx, dataDir } = await setup(t)
  const del = rootCtx.tools.get('db_del')
  await assert.rejects(del.execute({ key: 'missing' }, execFor(agent('session-empty'))), /KEY_NOT_FOUND/)
  await assert.rejects(readdir(join(dataDir, 'sessions', 'session-empty')), /ENOENT/)
})

test('sessions can read each other but cannot write another namespace; global is read-only', async (t) => {
  const { rootCtx, dataDir } = await setup(t)
  const first = agent('session-1')
  const second = agent('22222222-2222-2222-2222-222222222222')
  const get = rootCtx.tools.get('db_get')
  const put = rootCtx.tools.get('db_put')

  await assert.rejects(get.execute({ key: '@22222222-2222-2222-2222-222222222222.secret' }, execFor(first)), /KEY_NOT_FOUND/)
  await put.execute({ key: 'secret', value: 'b-value' }, execFor(second))
  const other = await get.execute({ key: '@22222222-2222-2222-2222-222222222222.secret' }, execFor(first))
  assert.equal(other.value, 'b-value')
  assert.equal(other.namespace, 'session:22222222-2222-2222-2222-222222222222')

  await assert.rejects(put.execute({ key: '@22222222-2222-2222-2222-222222222222.secret', value: 'changed' }, execFor(first)), /must not contain "@"/)

  await writeFile(join(dataDir, 'global.json'), JSON.stringify({ notes: { today: true } }), 'utf8')
  const global = await get.execute({ key: '@global.notes.today' }, execFor(first))
  assert.equal(global.value, true)
  assert.equal(global.namespace, 'global')
  assert.equal(Object.hasOwn(global, 'seq'), false)
  assert.equal(Object.hasOwn(global, 'timestamp'), false)
  assert.equal(await readFile(join(dataDir, 'global.redo.jsonl'), 'utf8').then(() => true, () => false), false)
  await assert.rejects(get.execute({ key: '@global.notes.today', seq: 1 }, execFor(first)), /UNSUPPORTED_HISTORY/)
  await assert.rejects(put.execute({ key: '@global.notes.today', value: false }, execFor(first)), /must not contain "@"/)
  await assert.rejects(get.execute({ key: '@global.missing' }, execFor(first)), /KEY_NOT_FOUND/)
})

test('agent.id fallback supports subagent sessions', async (t) => {
  const { rootCtx } = await setup(t)
  const subagent = { id: '14018285-f956-43e2-a4af-a0e6943309d4' }
  const result = await rootCtx.tools.get('db_put').execute({ key: 'sub.key', value: 'ok' }, execFor(subagent))
  assert.equal(result.namespace, 'session:14018285-f956-43e2-a4af-a0e6943309d4')
  assert.equal((await rootCtx.tools.get('db_get').execute({ key: 'sub.key' }, execFor(subagent))).value, 'ok')
})

test('unknown tool arguments are rejected', async (t) => {
  const { rootCtx } = await setup(t)
  const exec = execFor(agent('session-1'))
  await assert.rejects(rootCtx.tools.get('db_get').execute({ key: 'x', foo: 1 }, exec), /does not accept argument/)
  await assert.rejects(rootCtx.tools.get('db_put').execute({ key: 'x', value: 1, foo: 1 }, exec), /does not accept argument/)
  await assert.rejects(rootCtx.tools.get('db_del').execute({ key: 'x', foo: 1 }, exec), /does not accept argument/)
})

test('empty prefix exposes the bare get/put/del names', async (t) => {
  const { rootCtx } = await setup(t, { prefix: '' })
  assert.equal(typeof rootCtx.tools.get('get')?.execute, 'function')
  assert.equal(typeof rootCtx.tools.get('put')?.execute, 'function')
  assert.equal(typeof rootCtx.tools.get('del')?.execute, 'function')
})


