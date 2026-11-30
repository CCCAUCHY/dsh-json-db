# dsh-json-db

一个 DeepSeek Harness 插件：每个会话一个 JSON 命名空间，使用 **checkpoint + 分段 redo 日志** 持久化；另有一个用户可以直接编辑、会话只读的 `global.json`。

## 它做什么

- 提供三个模型工具：`get`、`put`、`del`；可通过 `prefix` 改名（例如 `db_` 得到 `db_get`、`db_put`、`db_del`）。
- 每个会话一个独立命名空间：会话只能写自己的命名空间，可以读其他会话；`global` 对所有会话只读。
- 每个会话目录包含一个 `checkpoint.json` 和若干 `redo-000001.jsonl` 等 redo 文件。
- 初始 checkpoint 是空 JSON 对象 `{}`；第一个 redo 文件头记录该 checkpoint 的 SHA-256。
- 写入只追加到当前 redo 文件。达到 `redoMaxBytes` 后：
  1. 生成新的 checkpoint；
  2. 新建下一个序号的 redo 文件；
  3. 删除旧 redo 文件。
- 任意时刻最多保留 **1 个 checkpoint 文件 + 2 个 redo 文件**。
- 回放从 checkpoint 开始，只应用当前 redo 文件中的记录。

## 安装与挂载

需要 DeepSeek Harness `0.2.2-rc.5` 或更新版本。

本 bundle 的 [cordis.patch.yml](cordis.patch.yml) **有意为空补丁**（只有注释和 `[]`），安装 bundle 不会自动挂载任何插件行。

1. 在 **Plugins** > **Add plugin** 选择本目录（绝对路径）安装；
2. 在你自己的 profile 的 `cordis.patch.yml`，或某个 agent preset 的补丁层里手动加入插件行：

```yaml
- insert:
    - id: json-db
      name: 'dsh-json-db'
      config:
        # 三个工具名的前缀：'' 得到 get/put/del；'db_' 得到 db_get/db_put/db_del。
        prefix: 'db_'
        # 可选。相对路径相对 DSH_HOME；留空使用 $DSH_HOME/.dsh-json-db。
        # dataDir: '.dsh-json-db'
        # 可选。单个 redo 文件达到该字节数后生成 checkpoint 并轮转。
        # redoMaxBytes: 16777216
```

## 配置项

| 字段 | 类型 | 默认值 | 含义 |
| --- | --- | --- | --- |
| `prefix` | `string` | `''` | 工具名前缀。`''`：`get/put/del`；`db_`：`db_get/db_put/db_del`。空串或匹配 `^[a-z][a-z0-9_]*$`；配置值会去除首尾空白。 |
| `dataDir` | `string` | `''` | 数据目录。留空为 `$DSH_HOME/.dsh-json-db`；相对路径相对 `DSH_HOME`；也接受绝对路径；首尾空白去除，`~` 不展开。 |
| `redoMaxBytes` | `number` | `16777216` | 单个 redo 文件达到该字节数后生成 checkpoint 并轮转。 |

## 三个工具

### `get`

```json
{"key": "notes.today"}
{"key": "@<full-session-id>.notes"}
{"key": "@global.notes.today", "seq": 3}
{"key": "notes.today", "timestamp": "2026-11-28T08:00:00.000Z"}
```

| key 写法 | 访问位置 |
| --- | --- |
| `notes.today` | 当前会话命名空间，路径 `notes.today` |
| `@<完整会话 id>.notes` | 另一个会话命名空间，只读；完整 id 是 `exec.agent.id` 的原值（可能带 `session-`，也可能是子代理裸 UUID） |
| `@global.notes.today` | `@global` 的 `notes.today` |
| `@global` / `@<完整会话 id>` | 不带键后缀时读取整个值 |

- 只支持普通路径、`@global` 和 `@<完整会话 id>`；不会自动补 `session-`，不会猜其他形式；`@self`、`@session:` 和其他别名都不存在。
- `seq` 是整个会话 journal 的序号，不是单键写入次数；当前 checkpoint 之前的历史已经不可回放，查询会报 `HISTORY_UNAVAILABLE`。
- `seq: 0` 表示 checkpoint 初始空状态（仅当前 checkpoint 起点为 0 时可用）。
- `timestamp` 只接受 ISO-8601 字符串或 epoch 毫秒；checkpoint 之前的时间不可回放。
- 全局文件没有 redo 日志，传 `seq` 或 `timestamp` 会报 `UNSUPPORTED_HISTORY`。
- 默认读取和按 `seq` 读取返回 `{key, namespace, value}`；按 `timestamp` 读取额外返回 `{seq, timestamp}` 表示实际回放位置。
- 键不存在时报 `KEY_NOT_FOUND`。

### `put`

```json
{"key": "notes.today", "value": true}
{"key": "profile", "value": {"name": "alice", "age": 20}}
{"key": "items", "value": ["a", "b"]}
```

- `value` 是任意合法 JSON 值；`NaN`、`Infinity`、`undefined` 等非法值会被拒绝；`-0` 在内部会规范化为 `0`，但 PTC 参数绑定层可能在工具执行前拒绝它；
- 只作用于最新状态，整体替换该路径，不合并对象；
- 同名键已存在时返回 `action: "overwritten"`，不存在时返回 `action: "created"`；
- `key` 不能包含 `@`，不能为空，不能有空路径段；
- 中间对象不存在时会自动创建，中间值是标量时会被替换为对象；
- 数组路径必须使用数字段，索引必须小于等于当前数组长度，否则会创建稀疏数组并报 `INVALID_PATH`。

### `del`

```json
{"key": "notes.today"}
```

- 只作用于最新状态；
- 键不存在时报 `KEY_NOT_FOUND`，不会追加 redo 记录；
- 删除不修剪空父对象；
- `key` 不能包含 `@`，不能为空，不能有空路径段。

## 存储布局

默认目录 `$DSH_HOME/.dsh-json-db/`：

```text
.dsh-json-db/
├── global.json                         # 用户可直接编辑；会话只读，无 redo
└── sessions/
    └── <session-id>/
        ├── checkpoint.json             # 最新 checkpoint；初始为 {}
        ├── redo-000001.jsonl           # 当前或正在轮转的 redo
        └── redo-000002.jsonl           # 轮转时短暂存在，成功后旧文件删除
```

每个 redo 文件第一行是 header：

```json
{"type":"redo-header","v":1,"file":1,"baseSeq":0,"baseAt":null,"checkpointHash":"<sha256 of checkpoint file bytes>","createdAt":"2026-11-28T08:00:00.000Z"}
```

后续每行是一条记录：

```json
{"v":1,"seq":1,"at":"2026-11-28T08:00:00.000Z","op":"put","key":"notes.today","path":["notes","today"],"value":true}
{"v":1,"seq":2,"at":"2026-11-28T08:01:00.000Z","op":"del","key":"notes.today","path":["notes","today"]}
```

- `checkpointHash` 是对 `checkpoint.json` 原始 UTF-8 字节做 SHA-256 得到的十六进制字符串；
- `baseSeq` 是 checkpoint 对应的 journal 序号；该 redo 第一条记录从 `baseSeq + 1` 开始；
- `seq` 在整个 checkpoint 窗口内连续递增；
- `at` 是 ISO 时间戳；记录顺序是回放顺序；
- put 有 `value`，del 没有；
- 不存哈希；格式错误、header 哈希不匹配、seq 不连续都会报 `CORRUPT_REDO`。

## 轮转与回放

1. 首次打开命名空间时创建 `checkpoint.json = {}` 和 `redo-000001.jsonl`，header 的哈希对应空 checkpoint。
2. 每次 put/del 只向当前 redo 追加一行并 fsync；不重写 redo 文件。
3. 当前 redo 达到 `redoMaxBytes` 后：
   - 生成新 checkpoint（当前状态）；
   - 创建下一个序号的 redo 文件，写入新 checkpoint 的哈希；
   - 删除旧 redo 文件。
4. 打开命名空间时：
   - 读取 checkpoint；
   - 找到 header 哈希与 checkpoint 匹配的 redo；
   - 从 checkpoint 状态开始回放该 redo 的记录；
   - 多余的旧 redo 在可写打开时清理。
5. 历史只覆盖当前 checkpoint 之后的记录；更早的 seq/timestamp 已随旧 redo 删除，报 `HISTORY_UNAVAILABLE`。

## 限制

- 写入同一会话仍应由单个进程负责；不同会话可以并行，互不阻塞。当前命名空间由 `exec.agent.id` 标识；它是 `Agent` 接口保证的 session-backed 身份，也是内部命名空间主键，不是 `get` 的额外路由。`get` 只使用普通路径、`@<完整 session id>` 或 `@global`；`@` 后面使用 `exec.agent.id` 原值，不自动补 `session-`，也不猜其他形式。
- `checkpoint.json` 和 redo 文件由插件维护，不应手工编辑；只有 `global.json` 是手工编辑入口。
- 大 checkpoint/redo 首次打开会完整读取并回放当前 redo；这是从 checkpoint 恢复的固定成本。
- 同一 profile 建议只挂载一次。

## 使用范例

- [会话记忆](examples/session-memory/README.md)：只使用三个数据库工具实现带目录、写入、召回、删除和导出的会话记忆，不需要额外插件或向量服务。

## 文件

- [index.js](index.js)：插件入口和三个数据库工具
- [lib/db.js](lib/db.js)：checkpoint、分段 redo、回放和 global 文件
- [lib/keys.js](lib/keys.js)：会话/global key 解析
- [lib/json.js](lib/json.js)：JSON 值校验、路径读写
- [lib/errors.js](lib/errors.js)：错误码
- [cordis.patch.yml](cordis.patch.yml)：空补丁
- [docs/DETAIL.md](docs/DETAIL.md)：插件详情页
- [docs/CONTRACT.md](docs/CONTRACT.md)：行为契约
- [test/](test/)：数据库、键解析和插件集成测试

## 开发测试

在能读取 `DSH_INSTALL_DIR` 的 DSH shell 中运行：

```sh
node test/link-deps.cjs
node --test test/*.test.js
```

## License

MIT © CCCAUCY. See [LICENSE](LICENSE).
