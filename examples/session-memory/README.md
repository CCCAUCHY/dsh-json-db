# 会话记忆示例

这是一个只用 `dsh-json-db` 提供的 `get` / `put` / `del` 三个工具实现的会话记忆示例。

不需要向量库、embedding 服务、常驻进程或额外插件；所有数据都通过当前会话的 JSON 数据库读写。

## 数据布局

```text
memory.index                 -> { version, entries: [...] }，记忆目录
memory.entry.<id>            -> 完整的记忆条目
```

`memory.index` 只保存目录需要的摘要（id、layer、title、cues、updatedAt），完整正文放在独立 key 里。这样列表读取只读一份小对象，查看具体记忆时再读条目。

一条记忆的结构：

```json
{
  "id": "m-example",
  "layer": "semantic",
  "title": "数据库写入是替换而不是合并",
  "body": "对同一个路径再次 put 会替换旧值；对象字段不会自动合并。",
  "cues": ["put 覆盖", "字段合并", "替换语义"],
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-01T00:00:00.000Z"
}
```

`layer` 可以是：

- `self`：稳定的偏好、规则和自我描述；
- `episodic`：某次会话发生的事情；
- `semantic`：以后可以复用的事实或结论。

## 使用

把 [session-memory.ts](session-memory.ts) 放到工作区，然后在 `run_code` 中：

```ts
const mod = await import(
  'file://' + process.cwd() + '/examples/session-memory/session-memory.ts'
)

// 默认使用 db_get / db_put / db_del；配置了其他 prefix 时传 prefix。
const kv = mod.toolsKv(tools)
const memory = await mod.SessionMemory.open(kv)

await memory.write({
  layer: 'semantic',
  title: '数据库写入是替换而不是合并',
  body: '对同一个路径再次 put 会替换旧值；对象字段不会自动合并。',
  cues: ['put 覆盖', '字段合并', '替换语义'],
})

const boot = await memory.boot()
console.log(boot.selfBlock)

const hits = await memory.recall('put 会合并对象吗？')
console.log(mod.formatRecall(hits))
```

如果插件的 `prefix` 是 `db_`，上面的 `toolsKv(tools)` 会使用 `db_get` / `db_put` / `db_del`。如果 `prefix` 为空，工具名就是 `get` / `put` / `del`。

## API

```ts
const memory = await SessionMemory.open(kv)

await memory.write({ layer, title, body, cues, id? })
await memory.forget(id)
await memory.recall(query, limit?)
await memory.boot()
await memory.stats()
await memory.export()
```

- `write` 先写条目，再更新目录；同 id 再次写入会覆盖。
- `forget` 先删条目，再更新目录；不存在的条目会被忽略。
- `recall` 使用轻量的词法评分，不调用模型，也不依赖外部索引。
- `boot` 返回 `self` 层的摘要，可放进本轮的上下文。
- `export` 返回可直接序列化的完整快照，适合备份或迁移。

## 设计要点

- JSON 数据库按 key 读取，没有 list 操作，所以用一个 `memory.index` 充当目录。
- 目录和条目分开，避免每次查看单条记忆都复制全部正文。
- 不做自动合并：`put` 的语义是整体替换，写记忆时按完整条目提交。
- 只有当前会话可写；读取其他会话时使用精确的 `@<完整会话ID>.<key>`。
- 这是使用方式示例，不是插件，也不需要安装任何额外组件。

## 注意

- 数据库是当前 DSH 会话的命名空间；换一个会话后需要重新建立记忆，或通过 `export()` / 导入迁移。
- 示例中的词法召回适合几十到几百条个人记忆；更大规模可以在这个结构上增加分片或更完整的检索层。
- 写入采用“先条目、后目录”的顺序；如果进程在两次写入之间退出，可能留下未进入目录的孤立条目，重建目录时可以清理。
