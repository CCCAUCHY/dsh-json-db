# dsh-json-db 行为契约

| 项 | 值 |
| --- | --- |
| 包名 | `dsh-json-db` |
| 版本 | `4.0.6` |
| 适用 DSH | `0.2.2-rc.5` |
| 插件行名 | `json-db` |
| 工具 | `get`、`put`、`del`（可加前缀） |

## 1. Bundle 与挂载

- [package.json](../package.json) 声明 `dsh.bundle.patch: "./cordis.patch.yml"`。
- [cordis.patch.yml](../cordis.patch.yml) **必须为空补丁**：只有 YAML 注释和 `[]`。
- 用户必须在自己的 profile 的 `cordis.patch.yml` 或某个 agent preset 的补丁层手动加入插件行。
- 插件导出 `name = 'dsh-json-db'`、`inject = ['tools']`、`Config`、`apply(ctx, config)`。
- 插件只注册三个数据库工具，不读取或改写其他工具的定义、描述或工具目录。

## 2. 配置

| 字段 | 类型 | 默认 | 契约 |
| --- | --- | --- | --- |
| `prefix` | string | `''` | 工具名前缀。空串得到 `get/put/del`；`db_` 得到 `db_get/db_put/db_del`。只允许空串或 `^[a-z][a-z0-9_]*$`；配置值会去除首尾空白。 |
| `dataDir` | string | `''` | 数据目录。空串为 `$DSH_HOME/.dsh-json-db`；相对路径相对 `DSH_HOME`；绝对路径原样使用；首尾空白会去除，`~` 不展开。 |
| `redoMaxBytes` | number | `16777216` | 单个 redo 文件达到该字节数后轮转。必须是正整数。 |

## 3. 命名空间

| 命名空间 | 标识 | 存储 | 会话可写 |
| --- | --- | --- | --- |
| 当前会话 | `session:<session-id>` | `sessions/<session-id>/checkpoint.json + redo-*.jsonl` | 是 |
| 其他会话 | `session:<session-id>` | 同上 | 否（只读） |
| 全局 | `global` | `global.json` | 否（用户可直接编辑文件） |

- 会话 id 使用 `exec.agent.id`。它是 `Agent` 接口保证的 session-backed 身份，也是当前命名空间的内部主键，不构成 `get` 的额外选择路径；缺失或为空时报 `NO_SESSION`。
- key 的 `@` 选择器使用 `exec.agent.id` 的精确原值：不自动补 `session-`，不猜其他形式。顶级 id 通常是 `session-<uuid>`；子代理 id 可能是裸 UUID，但裸 UUID 只有本身是 DSH 提供的完整 id 时才可用。
- 会话只能写自己的命名空间。`put/del` 的 key 含 `@` 直接报 `INVALID_KEY`。
- 读取其他会话不会修改任何文件。

## 4. key 语法

### 4.1 get

- 第一个字符不是 `@`：当前会话，整串为点号路径。
- `@` 开头：
  - `@<完整会话 id>...`：指定会话；完整 id 是 `exec.agent.id` 的原值（可能是 `session-<uuid>` 或子代理裸 UUID）；
  - `@global...`：全局命名空间根或路径。
- 不支持 `@self`、`@session:`、自动补前缀或其他别名。

示例：

| key | 结果 |
| --- | --- |
| `notes.today` | 当前会话 `["notes","today"]` |
| `@session-11111111-1111-1111-1111-111111111111.notes` | 会话 `session-11111111-1111-1111-1111-111111111111`，路径 `["notes"]` |
| `@global.notes.today` | 全局 `["notes","today"]` |
| `@global` | 整个 `global.json` |
| `@session-00000000-0000-0000-0000-000000000000.notes` | 会话不存在时 `KEY_NOT_FOUND` |

- 路径不能以点开头/结尾，不能含连续点；路径段内部不能含 `@`。
- `get` 的 key 不能为空。

### 4.2 put / del

- key 是当前会话内的点号路径；不能为空；不能以点开头/结尾；不能含连续点；任何位置不能含 `@`。

## 5. 工具语义

### 5.1 get

参数：`key` 必填；`seq` 与 `timestamp` 最多一个。

- 返回 `{key, namespace, value, seq, timestamp}`。
- `seq` 是本次读取使用的会话 journal 序号；不是被读键最后写入的序号。
- `seq` 非负整数；`0` = 初始空 checkpoint；当前 checkpoint 之前的 seq 不可用，报 `HISTORY_UNAVAILABLE`；大于最新值按最新值处理。
- `timestamp` 只接受 ISO-8601 或 epoch 毫秒；checkpoint 之前的时间不可用，报 `HISTORY_UNAVAILABLE`。
- 全局命名空间没有 redo，传 `seq`/`timestamp` 报 `UNSUPPORTED_HISTORY`。
- 键不存在一律报 `KEY_NOT_FOUND`。
- 返回的 `timestamp` 是目标 journal 位置的记录时间，空/checkpoint 状态可能为 `null`。

### 5.2 put

参数：`key`、`value` 必填；不接受 `seq`/`timestamp`。

- 只作用于最新状态；整个路径的值被替换，不合并对象/数组。
- `value` 必须是合法 lossless JSON：null、布尔、字符串、有限数字、数组、普通对象；不接受 undefined、函数、bigint、非有限数字、稀疏数组或类实例。直接调用存储 API 时 `-0` 规范化为 `0`；模型工具边界由 PTC 参数绑定层拒绝 `-0`。
- key 已存在：`action: "overwritten"`；不存在：`action: "created"`。
- 返回 `{key, namespace, action, created, overwritten, seq, timestamp}`。
- 每次 put 都追加一条 redo 记录，即使新旧值相等。

### 5.3 del

参数：`key` 必填；不接受 `value`/`seq`/`timestamp`。

- 只作用于最新；键不存在报 `KEY_NOT_FOUND`，不追加 redo。
- 删除成功返回 `{key, namespace, action: "deleted", deleted: true, seq, timestamp}`。
- 删除不修剪空父对象。
- 数组元素删除采用 splice 语义，不留空位。

## 6. 持久化

### 6.1 目录

默认 `$DSH_HOME/.dsh-json-db/`：

```text
global.json
sessions/<session-id>/checkpoint.json
sessions/<session-id>/redo-000001.jsonl
sessions/<session-id>/redo-000002.jsonl   # 轮转期间最多两个
```

- 初始创建 `checkpoint.json = {}` 和 `redo-000001.jsonl`。
- 任意时刻最多一个 checkpoint 文件和两个 redo 文件；轮转完成后只保留一个当前 redo。
- `state.json` 不再存在；出现 `state.json` 视为旧格式，报 `CORRUPT_STATE`。

### 6.2 checkpoint

- `checkpoint.json` 是纯 JSON object，表示某个 journal 序号的状态；
- checkpoint 的 SHA-256 是对文件原始 UTF-8 字节计算；
- checkpoint 不包含额外 metadata；base sequence 在 redo header 中。

### 6.3 redo 文件

文件名：`redo-000001.jsonl`、`redo-000002.jsonl`……按文件序号递增。

第一行 header：

```json
{"type":"redo-header","v":1,"file":1,"baseSeq":0,"baseAt":null,"checkpointHash":"<sha256>","createdAt":"2026-11-28T08:00:00.000Z"}
```

- `file`：文件序号，必须与文件名一致；
- `baseSeq`：该 redo 回放的 checkpoint 序号；
- `baseAt`：checkpoint 对应时间，初始 `null`；
- `checkpointHash`：checkpoint 文件原始字节的 SHA-256；
- 后续每行一条记录：

```json
{"v":1,"seq":1,"at":"2026-11-28T08:00:00.000Z","op":"put","key":"notes.today","path":["notes","today"],"value":true}
{"v":1,"seq":2,"at":"2026-11-28T08:01:00.000Z","op":"del","key":"notes.today","path":["notes","today"]}
```

- `seq` 从 `baseSeq + 1` 开始连续递增；
- `path` 必须是非空字符串数组，段内不能含 `@`；
- put 有 `value`，del 没有；
- 不支持旧 `op:"get"` 记录、旧 `state.json` 或旧 `redo.jsonl` 文件名。

### 6.4 轮转

当当前 redo 文件大小达到 `redoMaxBytes`：

1. 新 checkpoint 写入当前 state；
2. 新 redo 文件用下一个序号创建，header 的 `baseSeq` 是当前 seq，`checkpointHash` 是新 checkpoint 的哈希；
3. 新 checkpoint 原子替换旧 checkpoint；
4. 删除旧 redo 文件。

轮转期间最多同时存在旧 redo + 新 redo；完成后最多保留一个当前 redo 和一个 checkpoint。

### 6.5 回放

- 读取 checkpoint 和 header 哈希匹配的 redo；
- 从 checkpoint 状态开始应用 redo 记录；
- 没有匹配的 redo、header 哈希不匹配、文件超过两个、seq 不连续、记录非法都报 `CORRUPT_REDO`；
- 旧 redo 会在可写打开时清理。

### 6.6 并发

- 不同会话使用不同目录，可并行；
- 同一会话仍建议只由一个进程写入；
- `checkpoint.json`、redo 文件由插件维护，不要手工编辑；
- `global.json` 每次读取重新解析，用户可直接编辑。

## 7. global.json

- 插件启动时若不存在则创建 `{}`；已存在则绝不覆盖。
- 每次读取都重新解析磁盘文件，用户手工编辑立即生效。
- 会话不能写 `global`；put/del 的 key 不允许 `@`。
- 没有 `global.redo.jsonl`。

## 8. 错误码

| code | 场景 |
| --- | --- |
| `NO_SESSION` | 工具调用没有合法的 `session-...` 会话 id。 |
| `INVALID_KEY` | key 为空、空路径段、put/del 含 `@`、非法 @ 会话 id、路径类型非法。 |
| `INVALID_PATH` | put 在数组上使用非数字段、超出安全整数或会造成稀疏数组的越界索引。 |
| `INVALID_ARGUMENT` | get 同时传 seq 和 timestamp；put/del 传了不允许的参数；三个工具收到未知字段。 |
| `INVALID_ARGS` | dsh-tools 参数校验层拒绝缺失/类型错误；未知字段由插件返回 `INVALID_ARGUMENT`。 |
| `INVALID_VALUE` | 仅内部 `SessionDatabase` API：value 不是合法 JSON，或根被写成非对象。 |
| `INVALID_SEQ` | seq 为负整数。 |
| `INVALID_TIMESTAMP` | timestamp 不是 ISO-8601 或 epoch 毫秒。 |
| `HISTORY_UNAVAILABLE` | 请求的 seq/timestamp 早于当前 checkpoint。 |
| `KEY_NOT_FOUND` | 目标键不存在。 |
| `UNSUPPORTED_HISTORY` | 对 global 传 seq 或 timestamp。 |
| `INVALID_SESSION` | 内部存储层收到空或非法 session id。 |
| `CORRUPT_STATE` | checkpoint.json 非法，或存在旧 state.json。 |
| `CORRUPT_REDO` | redo 文件/header/记录/哈希/seq 非法。 |
| `CORRUPT_GLOBAL` | global.json 不是合法 JSON 对象。 |
| `STORAGE_ERROR` | checkpoint 或 redo 文件写入失败。 |

## 9. 验收测试

[test/db.test.js](../test/db.test.js)、[test/keys.test.js](../test/keys.test.js)、[test/plugin.test.js](../test/plugin.test.js) 覆盖：

1. 初始 checkpoint 和 header-only redo；
2. put/del 追加记录、回放、整体替换、数组 splice、特殊键；
3. seq/timestamp 当前 checkpoint 窗口；
4. redo 达到阈值后的 checkpoint、轮转、最多两个 redo、旧文件删除；
5. checkpoint 哈希、header 校验和损坏 redo；
6. 旧 state-only 文件拒绝；
7. 失败 del 不创建命名空间；
8. 会话读隔离、global 只读、空/非空前缀。
