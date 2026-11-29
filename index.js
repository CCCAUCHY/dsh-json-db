/**
 * dsh-json-db: a session-scoped JSON database with redo history and a
 * read-only global file.
 *
 * The bundle leaves `cordis.patch.yml` empty. A user mounts this plugin in a
 * profile or agent-preset patch and configures the tool prefix and optional
 * data directory there.
 *
 * @module dsh-json-db
 */

import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { GlobalStore, SessionDatabase, createSessionDatabaseCache, resolveDataDir, sessionNamespaceDir } from './lib/db.js'
import { DbError } from './lib/errors.js'
import { getAtPath } from './lib/json.js'
import { parseGetKey, parseWriteKey } from './lib/keys.js'

/** Plugin name used by the loader row. */
export const name = 'dsh-json-db'

/** The plugin only needs the tool registry. */
export const inject = ['tools']

/** Deployment configuration. */
export const Config = z.object({
  /** Prefix prepended to get/put/del; empty keeps the bare names. */
  prefix: z.string().default(''),
  /** Data directory; empty means $DSH_HOME/.dsh-json-db. Relative paths resolve against DSH_HOME. */
  dataDir: z.string().default(''),
  /** Maximum bytes per redo file before rotation/checkpointing. */
  redoMaxBytes: z.number().default(16 * 1024 * 1024),
})

const GET_DESCRIPTION = [
  'Read one value from the JSON database.',
  '',
  'key is a dotted path. "notes.today" reads your own session namespace. "@<full-session-id>.notes" reads another session (read-only; the full id is the exact value of exec.agent.id (top-level ids may start with "session-"; child-agent ids may be bare UUIDs)). "@global.notes" reads the user-edited global.json. Missing keys fail.',
  '',
  'seq or timestamp replays the addressed session namespace\'s put/del history. Pass at most one. seq is the session-wide journal sequence shared by all keys, not a per-key write count; seq 0 is the empty state only for the initial checkpoint, and values above the latest are clamped. Older positions fail with HISTORY_UNAVAILABLE. timestamp accepts an ISO-8601 timestamp string or epoch milliseconds; timestamps before the current checkpoint fail with HISTORY_UNAVAILABLE. The result seq/timestamp identify the replay position, not necessarily the addressed key\'s last write. The global file has no redo log, so it does not accept replay arguments.',
].join('\n')

const PUT_DESCRIPTION = [
  'Create or overwrite one value in your own session namespace.',
  '',
  'key is a dotted path and must not contain "@". value is any JSON value: object, array, string, number, boolean, or null. The write applies to the latest state and replaces the addressed value; missing intermediate objects are created and scalar intermediates are replaced. Array path segments must be numeric and must not skip beyond the current length. The receipt reports created or overwritten.',
].join('\n')

const DEL_DESCRIPTION = [
  'Delete one key from your own session namespace.',
  '',
  'key is a dotted path and must not contain "@". Deletion applies to the latest state and fails when the key does not exist.',
].join('\n')

const KEY_DESCRIPTION = 'Dotted path in your own session namespace. Must be non-empty, must not contain "@" anywhere, and must not contain empty segments (for example "a..b").'
const GET_KEY_DESCRIPTION = 'Dotted path in your session, or @<full-session-id>.<path> for another session (the full id is the exact value of exec.agent.id), or @global.<path>. Omit .<path> to read the whole namespace object.'
const VALUE_DESCRIPTION = 'Any lossless JSON value; the addressed key is replaced, not merged.'

/** Resolve configuration defaults for direct calls without the loader schema. */
function normalizeConfig(config) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const prefix = typeof raw.prefix === 'string' ? raw.prefix.trim() : ''
  if (prefix !== '' && !/^[a-z][a-z0-9_]*$/.test(prefix)) {
    throw new Error('prefix must be empty or match [a-z][a-z0-9_]* (for example "db_")')
  }
  const dataDir = typeof raw.dataDir === 'string' ? raw.dataDir.trim() : ''
  const redoMaxBytes = raw.redoMaxBytes === undefined ? 16 * 1024 * 1024 : raw.redoMaxBytes
  if (!Number.isSafeInteger(redoMaxBytes) || redoMaxBytes < 1) {
    throw new Error('redoMaxBytes must be a positive safe integer')
  }
  return { prefix, dataDir, redoMaxBytes }
}

/** Build the three model-facing tool names. */
function toolNames(prefix) {
  const names = { get: prefix + 'get', put: prefix + 'put', del: prefix + 'del' }
  return names
}

/** Resolve the calling session id. */
function sessionIdOf(exec) {
  // Agent.id is the public session-backed identity and is guaranteed by the
  // Agent interface; Agent.session is a runtime augmentation and is not always
  // present on child-agent facades.
  const id = exec?.agent?.id
  if (typeof id !== 'string' || id.length === 0) {
    throw new DbError('NO_SESSION', 'this tool requires an owning agent session')
  }
  return id
}

/** Reject arguments outside one tool's closed parameter set. */
function assertArgs(args, allowed, operation) {
  const extra = Object.keys(args ?? {}).filter(name => !allowed.includes(name))
  if (extra.length > 0) {
    throw new DbError('INVALID_ARGUMENT', operation + ' does not accept argument(s): ' + extra.join(', '))
  }
}

/** Resolve one get key to a concrete namespace target. */
function resolveGetTarget(raw, actor) {
  const parsed = parseGetKey(raw)
  switch (parsed.namespace) {
    case 'session':
      return { kind: 'session', id: parsed.id ?? actor, path: parsed.path }
    case 'global':
      return { kind: 'global', path: parsed.path }
    default:
      throw new DbError('INVALID_KEY', 'unsupported key namespace')
  }
}

/**
 * Mount the database tools.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Partial<{prefix: string, dataDir: string}>} [config]
 */
export async function apply(ctx, config) {
  const settings = normalizeConfig(config)
  const names = toolNames(settings.prefix)
  const dataDir = resolveDataDir(settings.dataDir)
  const sessionDatabases = createSessionDatabaseCache()
  const global = new GlobalStore(dataDir)
  await global.ensure()

  /**
   * One writer per session namespace in this process; other sessions are read
   * through a fresh reader so another DSH process's latest files are visible.
   */
  function databaseFor(sessionId, readOnly = false) {
    const directory = sessionNamespaceDir(dataDir, sessionId)
    return readOnly
      ? new SessionDatabase(directory, { maxRedoBytes: settings.redoMaxBytes })
      : sessionDatabases(directory, { maxRedoBytes: settings.redoMaxBytes })
  }

  /** Register the get tool. */
  ctx.tools.register(defineTool({
    name: names.get,
    description: GET_DESCRIPTION,
    parameters: {
      key: { type: 'string', required: true, description: GET_KEY_DESCRIPTION },
      seq: { type: 'integer', description: 'Replay the addressed session to a session-wide journal sequence (not a per-key write count); 0 = empty state, values above latest are clamped. Omit timestamp when set.' },
      timestamp: { oneOf: [{ type: 'string' }, { type: 'number' }], description: 'Replay the addressed session to the latest put/del at or before this ISO-8601 timestamp or epoch milliseconds. Omit seq when set.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      assertArgs(args, ['key', 'seq', 'timestamp'], 'get')
      if (args.seq !== undefined && args.timestamp !== undefined) {
        throw new DbError('INVALID_ARGUMENT', 'pass either seq or timestamp, not both')
      }
      const actor = sessionIdOf(exec)
      const target = resolveGetTarget(args.key, actor)
      if (target.kind === 'session') {
        const database = databaseFor(target.id, target.id !== actor)
        await database.open({ create: false })
        const result = await database.read(target.path, { seq: args.seq, timestamp: args.timestamp })
        if (!result.found) {
          const replay = args.seq !== undefined || args.timestamp !== undefined
            ? ' at journal position ' + String(result.seq)
            : ''
          throw new DbError('KEY_NOT_FOUND', 'key ' + JSON.stringify(args.key) + ' does not exist in session namespace ' + JSON.stringify(target.id) + replay)
        }
        return {
          key: args.key,
          namespace: 'session:' + target.id,
          value: result.value,
          seq: result.seq,
          timestamp: result.at,
        }
      }
      if (args.seq !== undefined || args.timestamp !== undefined) {
        throw new DbError('UNSUPPORTED_HISTORY', 'global files have no redo log; seq/timestamp is only available for session namespaces')
      }
      const data = await global.read()
      const found = getAtPath(data, target.path)
      if (!found.found) {
        throw new DbError('KEY_NOT_FOUND', 'key ' + JSON.stringify(args.key) + ' does not exist in the global namespace')
      }
      return {
        key: args.key,
        namespace: 'global',
        value: found.value,
        seq: null,
        timestamp: null,
      }
    },
  }))

  /** Register the put tool. */
  ctx.tools.register(defineTool({
    name: names.put,
    description: PUT_DESCRIPTION,
    parameters: {
      key: { type: 'string', required: true, description: KEY_DESCRIPTION },
      value: { type: 'json', required: true, description: VALUE_DESCRIPTION },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      assertArgs(args, ['key', 'value'], 'put')
      const actor = sessionIdOf(exec)
      const path = parseWriteKey(args.key)
      const database = databaseFor(actor)
      await database.open({ create: true })
      const result = await database.put(path, args.value, { key: args.key })
      return {
        key: args.key,
        namespace: 'session:' + actor,
        action: result.action,
        created: result.action === 'created',
        overwritten: result.action === 'overwritten',
        seq: result.seq,
        timestamp: result.at,
      }
    },
  }))

  /** Register the del tool. */
  ctx.tools.register(defineTool({
    name: names.del,
    description: DEL_DESCRIPTION,
    parameters: {
      key: { type: 'string', required: true, description: KEY_DESCRIPTION },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      assertArgs(args, ['key'], 'del')
      const actor = sessionIdOf(exec)
      const path = parseWriteKey(args.key)
      const database = databaseFor(actor)
      await database.open({ create: false })
      const result = await database.del(path, { key: args.key })
      if (!result.deleted) {
        throw new DbError('KEY_NOT_FOUND', 'key ' + JSON.stringify(args.key) + ' does not exist in session namespace ' + JSON.stringify(actor))
      }
      return {
        key: args.key,
        namespace: 'session:' + actor,
        action: 'deleted',
        deleted: true,
        seq: result.seq,
        timestamp: result.at,
      }
    },
  }))
}
