/**
 * Session memory built only on the three dsh-json-db tools.
 *
 * Copy this file into a workspace and import it from run_code. It has no
 * package dependencies and makes no model calls.
 */

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue }

export type MemoryLayer = 'self' | 'episodic' | 'semantic'

export interface MemoryInput {
  id?: string
  layer: MemoryLayer
  title: string
  body: string
  cues?: string | string[]
}

export interface MemoryEntry {
  id: string
  layer: MemoryLayer
  title: string
  body: string
  cues: string[]
  createdAt: string
  updatedAt: string
}

export interface MemoryIndexEntry {
  id: string
  layer: MemoryLayer
  title: string
  cues: string[]
  updatedAt: string
}

export interface MemoryIndex {
  version: 1
  entries: MemoryIndexEntry[]
  updatedAt: string
}

export interface MemoryHit {
  entry: MemoryEntry
  score: number
}

export interface MemoryStats {
  total: number
  byLayer: Record<MemoryLayer, number>
}

export interface Kv {
  get(key: string): Promise<JsonValue | undefined>
  put(key: string, value: JsonValue): Promise<void>
  del(key: string): Promise<void>
}

const INDEX_KEY = 'memory.index'
const ENTRY_PREFIX = 'memory.entry.'
const LAYERS: MemoryLayer[] = ['self', 'episodic', 'semantic']

function assertString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError('memory field "' + field + '" must be a non-empty string')
  }
  return value.trim()
}

function normalizeCues(value: string | string[] | undefined): string[] {
  const cues = Array.isArray(value) ? value : value === undefined ? [] : value.split(',')
  return [...new Set(cues.map(item => String(item).trim()).filter(Boolean))]
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('KEY_NOT_FOUND')
}

function nowIso(): string {
  return new Date().toISOString()
}

function newId(): string {
  return 'm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
}

/** Adapt the dsh-json-db tool bindings to the small KV interface above. */
export function toolsKv(tools: Record<string, (args: Record<string, JsonValue>) => Promise<any>>, prefix = 'db_'): Kv {
  const get = tools[prefix + 'get']
  const put = tools[prefix + 'put']
  const del = tools[prefix + 'del']
  if (typeof get !== 'function' || typeof put !== 'function' || typeof del !== 'function') {
    throw new Error('dsh-json-db tools not found: expected ' + prefix + 'get, ' + prefix + 'put, ' + prefix + 'del')
  }
  return {
    async get(key) {
      let response: any
      try {
        response = await get({ key })
      } catch (error) {
        if (isMissing(error)) return undefined
        throw error
      }
      return response?.value
    },
    async put(key, value) {
      await put({ key, value })
    },
    async del(key) {
      try {
        await del({ key })
      } catch (error) {
        if (!isMissing(error)) throw error
      }
    },
  }
}

function tokenize(value: string): string[] {
  const text = value.toLowerCase()
  const chunks = text.match(/[a-z0-9]+|[\u4e00-\u9fff]+/g) ?? []
  const tokens: string[] = []
  for (const chunk of chunks) {
    if (/^[\u4e00-\u9fff]+$/.test(chunk)) {
      if (chunk.length === 1) {
        tokens.push(chunk)
      } else {
        for (let index = 0; index < chunk.length - 1; index += 1) {
          tokens.push(chunk.slice(index, index + 2))
        }
      }
    } else {
      tokens.push(chunk)
    }
  }
  return tokens
}

function scoreEntry(query: string[], entry: MemoryEntry, documentFrequency: Map<string, number>, total: number, averageLength: number): number {
  const document = tokenize([entry.title, entry.body, entry.cues.join(' ')].join(' '))
  const frequency = new Map<string, number>()
  for (const token of document) frequency.set(token, (frequency.get(token) ?? 0) + 1)
  const k1 = 1.2
  const b = 0.75
  let score = 0
  for (const term of query) {
    const tf = frequency.get(term) ?? 0
    if (tf === 0) continue
    const df = documentFrequency.get(term) ?? 0
    const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5))
    const lengthRatio = averageLength === 0 ? 0 : document.length / averageLength
    score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * lengthRatio)))
  }
  return score
}

/** A small, deterministic session memory store. */
export class SessionMemory {
  private readonly kv: Kv
  private index: MemoryIndex = { version: 1, entries: [], updatedAt: nowIso() }

  private constructor(kv: Kv) {
    this.kv = kv
  }

  static async open(kv: Kv): Promise<SessionMemory> {
    const memory = new SessionMemory(kv)
    const saved = await kv.get(INDEX_KEY)
    if (saved !== undefined) {
      const index = saved as unknown as MemoryIndex
      if (!index || typeof index !== 'object' || index.version !== 1 || !Array.isArray(index.entries)) {
        throw new Error('memory.index has an unsupported shape')
      }
      memory.index = {
        version: 1,
        entries: index.entries.filter(entry => entry && typeof entry.id === 'string' && LAYERS.includes(entry.layer)),
        updatedAt: typeof index.updatedAt === 'string' ? index.updatedAt : nowIso(),
      }
    }
    return memory
  }

  private async saveIndex(): Promise<void> {
    await this.kv.put(INDEX_KEY, this.index as unknown as JsonValue)
  }

  async write(input: MemoryInput): Promise<MemoryEntry> {
    const layer = LAYERS.includes(input.layer) ? input.layer : 'semantic'
    const title = assertString(input.title, 'title')
    const body = assertString(input.body, 'body')
    const id = input.id === undefined ? newId() : assertString(input.id, 'id')
    const now = nowIso()
    const existing = this.index.entries.find(item => item.id === id)
    const existingEntry = existing === undefined ? undefined : await this.kv.get(ENTRY_PREFIX + id)
    const entry: MemoryEntry = {
      id,
      layer,
      title,
      body,
      cues: normalizeCues(input.cues),
      createdAt: existingEntry && typeof existingEntry === 'object' && typeof (existingEntry as MemoryEntry).createdAt === 'string'
        ? (existingEntry as MemoryEntry).createdAt
        : now,
      updatedAt: now,
    }
    await this.kv.put(ENTRY_PREFIX + id, entry as unknown as JsonValue)
    this.index.entries = this.index.entries.filter(item => item.id !== id)
    this.index.entries.push({ id, layer, title, cues: entry.cues, updatedAt: now })
    this.index.updatedAt = now
    await this.saveIndex()
    return entry
  }

  async read(id: string): Promise<MemoryEntry | undefined> {
    const entry = await this.kv.get(ENTRY_PREFIX + assertString(id, 'id'))
    return entry as unknown as MemoryEntry | undefined
  }

  async forget(id: string): Promise<boolean> {
    const safeId = assertString(id, 'id')
    await this.kv.del(ENTRY_PREFIX + safeId)
    const before = this.index.entries.length
    this.index.entries = this.index.entries.filter(item => item.id !== safeId)
    if (this.index.entries.length === before) return false
    this.index.updatedAt = nowIso()
    await this.saveIndex()
    return true
  }

  async list(): Promise<MemoryIndexEntry[]> {
    return this.index.entries.map(entry => ({ ...entry, cues: [...entry.cues] }))
  }

  async boot(): Promise<{ selfBlock: string; stats: MemoryStats }> {
    const entries = await Promise.all(this.index.entries
      .filter(item => item.layer === 'self')
      .map(async item => await this.kv.get(ENTRY_PREFIX + item.id)))
    const selfEntries = entries.filter((entry): entry is MemoryEntry => entry !== undefined && entry !== null && typeof entry === 'object')
    const selfBlock = selfEntries.length === 0
      ? ''
      : ['<memory>', ...selfEntries.map(entry => '- ' + entry.title + ': ' + entry.body), '</memory>'].join('\n')
    return { selfBlock, stats: await this.stats() }
  }

  async stats(): Promise<MemoryStats> {
    const byLayer: Record<MemoryLayer, number> = { self: 0, episodic: 0, semantic: 0 }
    for (const entry of this.index.entries) byLayer[entry.layer] += 1
    return { total: this.index.entries.length, byLayer }
  }

  async recall(query: string, limit = 5): Promise<MemoryHit[]> {
    const terms = [...new Set(tokenize(query))]
    if (terms.length === 0 || this.index.entries.length === 0) return []
    const entries = await Promise.all(this.index.entries.map(async item => {
      const entry = await this.kv.get(ENTRY_PREFIX + item.id)
      return entry !== undefined && entry !== null && typeof entry === 'object' ? entry as MemoryEntry : undefined
    }))
    const documents = entries.filter((entry): entry is MemoryEntry => entry !== undefined)
    if (documents.length === 0) return []
    const tokenized = documents.map(entry => tokenize([entry.title, entry.body, entry.cues.join(' ')].join(' ')))
    const documentFrequency = new Map<string, number>()
    for (const document of tokenized) {
      for (const term of new Set(document)) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1)
    }
    const averageLength = tokenized.reduce((sum, document) => sum + document.length, 0) / documents.length
    return documents
      .map(entry => ({ entry, score: scoreEntry(terms, entry, documentFrequency, documents.length, averageLength) }))
      .filter(hit => hit.score > 0)
      .sort((left, right) => right.score - left.score)
      .slice(0, Math.max(1, limit))
  }

  async export(): Promise<{ version: 1; index: MemoryIndex; entries: MemoryEntry[] }> {
    const entries = await Promise.all(this.index.entries.map(async item => {
      const entry = await this.kv.get(ENTRY_PREFIX + item.id)
      return entry as unknown as MemoryEntry | undefined
    }))
    return {
      version: 1,
      index: { ...this.index, entries: this.index.entries.map(item => ({ ...item, cues: [...item.cues] })) },
      entries: entries.filter((entry): entry is MemoryEntry => entry !== undefined && entry !== null),
    }
  }
}

export function formatRecall(hits: MemoryHit[]): string {
  return hits.map((hit, index) => {
    const entry = hit.entry
    return String(index + 1) + '. [' + entry.layer + '] ' + entry.title + '\n' + entry.body
  }).join('\n\n')
}
