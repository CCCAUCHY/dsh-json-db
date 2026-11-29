import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { GlobalStore, SessionDatabase } from '../lib/db.js'

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-json-db-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function redoFiles(directory) {
  return (await readdir(directory)).filter(name => /^redo-\d{6}\.jsonl$/.test(name)).sort()
}

async function firstLine(path) {
  return (await readFile(path, 'utf8')).split('\n')[0]
}

test('initial open creates an empty checkpoint and a header-only redo file', async (t) => {
  const directory = await fixture(t)
  const db = new SessionDatabase(directory)
  await db.open()
  assert.deepEqual((await readdir(directory)).sort(), ['checkpoint.json', 'redo-000001.jsonl'])
  const checkpoint = await readFile(join(directory, 'checkpoint.json'), 'utf8')
  assert.equal(checkpoint, '{}\n')
  const header = JSON.parse(await firstLine(join(directory, 'redo-000001.jsonl')))
  assert.equal(header.type, 'redo-header')
  assert.equal(header.file, 1)
  assert.equal(header.baseSeq, 0)
  assert.equal(header.checkpointHash, sha256(Buffer.from(checkpoint)))
  assert.equal((await db.read(['missing'])).found, false)
})

test('put and del append redo records and are replayed on reopen', async (t) => {
  const directory = await fixture(t)
  const db = new SessionDatabase(directory)
  await db.open()
  const put = await db.put(['notes', 'today'], { name: 'alice' }, { key: 'notes.today' })
  assert.equal(put.seq, 1)
  assert.equal((await db.read(['notes', 'today'])).value.name, 'alice')

  const overwrite = await db.put(['notes', 'today'], null, { key: 'notes.today' })
  assert.equal(overwrite.action, 'overwritten')
  assert.equal(overwrite.seq, 2)
  assert.equal((await db.read(['notes', 'today'])).value, null)

  const deleted = await db.del(['notes', 'today'], { key: 'notes.today' })
  assert.equal(deleted.deleted, true)
  assert.equal(deleted.seq, 3)
  assert.equal((await db.read(['notes', 'today'])).found, false)
  assert.equal((await db.del(['notes', 'today'], { key: 'notes.today' })).deleted, false)

  const redo = await redoFiles(directory)
  assert.equal(redo.length, 1)
  const lines = (await readFile(join(directory, redo[0]), 'utf8')).trim().split('\n')
  assert.equal(lines.length, 4)
  assert.deepEqual(lines.slice(1).map(line => JSON.parse(line).op), ['put', 'put', 'del'])

  const reopened = new SessionDatabase(directory)
  await reopened.open()
  assert.equal((await reopened.read(['notes', 'today'])).found, false)
  assert.equal(reopened.seq, 3)
})

test('seq and timestamp replay current redo records', async (t) => {
  const directory = await fixture(t)
  const db = new SessionDatabase(directory)
  await db.open()
  const first = await db.put(['notes', 'today'], 'first', { key: 'notes.today' })
  await new Promise(resolve => setTimeout(resolve, 12))
  const second = await db.put(['notes', 'other'], 'other', { key: 'notes.other' })
  assert.deepEqual([first.seq, second.seq], [1, 2])
  assert.equal((await db.read(['notes', 'today'], { seq: 1 })).value, 'first')
  assert.equal((await db.read(['notes', 'other'], { seq: 1 })).found, false)
  assert.equal((await db.read(['notes', 'other'], { seq: 2 })).value, 'other')
  assert.equal((await db.read(['notes', 'today'], { seq: 0 })).found, false)
  assert.equal((await db.read(['notes', 'today'], { timestamp: first.at })).value, 'first')
  assert.equal((await db.read(['notes', 'today'], { timestamp: '2000-01-01T00:00:00.000Z' })).found, false)
  await assert.rejects(db.read(['notes'], { seq: 1, timestamp: first.at }), /either seq or timestamp/)
  await assert.rejects(db.read(['notes', 'today'], { timestamp: '2026-11-31T00:00:00.000Z' }), /INVALID_TIMESTAMP/)
  await assert.rejects(db.read(['notes', 'today'], { timestamp: '2026-02-29T00:00:00.000Z' }), /INVALID_TIMESTAMP/)
})

test('a full redo rotates into a checkpoint and keeps at most two redo files', async (t) => {
  const directory = await fixture(t)
  const db = new SessionDatabase(directory, { maxRedoBytes: 700 })
  await db.open()
  for (let index = 0; index < 30; index++) await db.put(['k'], index, { key: 'k' })

  const files = (await readdir(directory)).sort()
  assert.equal(files.filter(name => name === 'checkpoint.json').length, 1)
  assert.ok(files.filter(name => /^redo-\d{6}\.jsonl$/.test(name)).length <= 2)
  assert.equal(files.includes('state.json'), false)

  const checkpoint = await readFile(join(directory, 'checkpoint.json'), 'utf8')
  const parsed = JSON.parse(checkpoint)
  assert.deepEqual(parsed, { k: 29 })
  const redo = await redoFiles(directory)
  assert.equal(redo.length, 1)
  const header = JSON.parse(await firstLine(join(directory, redo[0])))
  assert.equal(header.checkpointHash, sha256(Buffer.from(checkpoint)))
  assert.ok(header.baseSeq > 0)

  assert.equal((await db.read(['k'])).value, 29)
  await assert.rejects(db.read(['k'], { seq: header.baseSeq - 1 }), /HISTORY_UNAVAILABLE/)

  const reopened = new SessionDatabase(directory)
  await reopened.open()
  assert.equal((await reopened.read(['k'])).value, 29)
  assert.equal(reopened.seq, 30)
})

test('checkpoint hash mismatch and malformed redo are rejected', async (t) => {
  const directory = await fixture(t)
  const db = new SessionDatabase(directory)
  await db.open()
  await db.put(['k'], 1, { key: 'k' })
  const redo = (await redoFiles(directory))[0]
  const lines = (await readFile(join(directory, redo), 'utf8')).trim().split('\n')
  const header = JSON.parse(lines[0])
  header.checkpointHash = '0'.repeat(64)
  await writeFile(join(directory, redo), [JSON.stringify(header), ...lines.slice(1)].join('\n') + '\n', 'utf8')
  const broken = new SessionDatabase(directory)
  await assert.rejects(broken.open(), /no redo file matches checkpoint/)
})

test('invalid checkpoint and state-only storage are rejected', async (t) => {
  const directory = await fixture(t)
  await writeFile(join(directory, 'checkpoint.json'), '{not json', 'utf8')
  await assert.rejects(new SessionDatabase(directory).open(), /checkpoint.json is not valid JSON/)

  const stateOnly = await fixture(t)
  await writeFile(join(stateOnly, 'state.json'), '{}\n', 'utf8')
  await assert.rejects(new SessionDatabase(stateOnly).open(), /state.json is not supported/)
})

test('array paths reject sparse writes and malformed redo paths', async (t) => {
  const directory = await fixture(t)
  const db = new SessionDatabase(directory)
  await db.open()
  await db.put(['items'], ['a', 'b'], { key: 'items' })
  await assert.rejects(db.put(['items', '5'], 'gap', { key: 'items.5' }), /sparse array/)
  await assert.rejects(db.put([], { root: true }), /put key must not be empty/)
  assert.deepEqual((await db.read(['items'])).value, ['a', 'b'])

  const redo = (await redoFiles(directory))[0]
  const lines = (await readFile(join(directory, redo), 'utf8')).trim().split('\n')
  lines.push(JSON.stringify({ v: 1, seq: 2, at: new Date().toISOString(), op: 'put', key: 'bad', path: ['items', '5'], value: 'x' }))
  await writeFile(join(directory, redo), lines.join('\n') + '\n', 'utf8')
  await assert.rejects(new SessionDatabase(directory).open(), /CORRUPT_REDO/)
})

test('legacy flat redo.jsonl is rejected', async (t) => {
  const directory = await fixture(t)
  await writeFile(join(directory, 'redo.jsonl'), '{}\n', 'utf8')
  await assert.rejects(new SessionDatabase(directory).open(), /redo.jsonl is not supported/)
})

test('read-only opens never create files or directories', async (t) => {
  const directory = await fixture(t)
  const namespace = join(directory, 'sessions', 'session-other')
  const db = new SessionDatabase(namespace)
  await db.open({ create: false })
  assert.equal((await db.read(['missing'])).found, false)
  await assert.rejects(readdir(namespace), /ENOENT/)
})

test('global.json is directly editable and has no redo log', async (t) => {
  const directory = await fixture(t)
  const store = new GlobalStore(directory)
  await store.ensure()
  assert.deepEqual(await store.read(), {})
  await writeFile(join(directory, 'global.json'), JSON.stringify({ notes: { today: true } }), 'utf8')
  assert.deepEqual(await store.read(), { notes: { today: true } })
  await assert.rejects(readFile(join(directory, 'global.redo.jsonl'), 'utf8'), /ENOENT/)
})
