import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseGetKey, parseWriteKey } from '../lib/keys.js'

test('plain keys address the current session', () => {
  assert.deepEqual(parseGetKey('notes.today'), { namespace: 'session', id: null, path: ['notes', 'today'] })
  assert.throws(() => parseGetKey('@self.notes'), /invalid DSH session id/)
})

test('@ selectors distinguish global and session ids', () => {
  assert.deepEqual(parseGetKey('@global.notes.today'), { namespace: 'global', path: ['notes', 'today'] })
  assert.deepEqual(parseGetKey('@global'), { namespace: 'global', path: [] })
  assert.deepEqual(parseGetKey('@session-11111111-1111-1111-1111-111111111111.notes'), { namespace: 'session', id: 'session-11111111-1111-1111-1111-111111111111', path: ['notes'] })
  assert.deepEqual(parseGetKey('@14018285-f956-43e2-a4af-a0e6943309d4.notes'), { namespace: 'session', id: '14018285-f956-43e2-a4af-a0e6943309d4', path: ['notes'] })
  assert.throws(() => parseGetKey('@session:session-abc.notes'), /invalid DSH session id/)
  assert.throws(() => parseGetKey('@session-abc.notes'), /invalid DSH session id/)
})

test('malformed get keys are rejected', () => {
  assert.throws(() => parseGetKey(''), /must not be empty/)
  assert.throws(() => parseGetKey('notes..today'), /empty path/)
  assert.throws(() => parseGetKey('.notes'), /empty path/)
  assert.throws(() => parseGetKey('notes.'), /empty path/)
  assert.throws(() => parseGetKey('@'), /after "@"/)
  assert.throws(() => parseGetKey('@.notes'), /after "@"/)
  assert.throws(() => parseGetKey('@global.'), /empty path/)
  assert.throws(() => parseGetKey('@main@x.bash'), /invalid DSH session id/)
  assert.throws(() => parseGetKey('@main.bash'), /invalid DSH session id/)
})

test('put and del keys reject @ and empty paths', () => {
  assert.deepEqual(parseWriteKey('notes.today'), ['notes', 'today'])
  assert.throws(() => parseWriteKey('@global.notes'), /must not contain "@"/)
  assert.throws(() => parseWriteKey('notes@today'), /must not contain "@"/)
  assert.throws(() => parseWriteKey(''), /must not be empty/)
  assert.throws(() => parseWriteKey('a..b'), /empty path/)
})
