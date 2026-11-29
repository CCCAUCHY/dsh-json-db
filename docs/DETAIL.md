# JSON 数据库

每个会话一个 JSON 命名空间，使用 checkpoint + 分段 redo 日志持久化；另有可手工编辑、会话只读的 `global.json`。

## 安装

本 bundle 的 `cordis.patch.yml` 是空补丁。安装后请在自己的 profile 或 agent preset 补丁中手动加入：

```yaml
- insert:
    - id: json-db
      name: 'dsh-json-db'
      config:
        prefix: 'db_'
        # redoMaxBytes: 16777216
```

## 工具

- `<prefix>get`：读当前会话、其他会话（只读）或 `@global`；支持当前 checkpoint 窗口内的 `seq`/`timestamp` 回放。
- `<prefix>put`：在最新状态上创建或整体覆盖当前会话的键。
- `<prefix>del`：删除当前会话的键；键不存在报错；不修剪空父对象。

## 存储

每个会话目录包含一个 `checkpoint.json` 和最多两个 `redo-000001.jsonl` 形式的 redo 文件。初始 checkpoint 是 `{}`，第一个 redo 文件 header 记录 checkpoint 的 SHA-256。redo 达到 `redoMaxBytes` 后生成新 checkpoint、创建下一个 redo、并删除旧 redo。打开时从 checkpoint 开始回放当前 redo；更早的历史不可用。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `prefix` | `''` | 工具名前缀；`db_` 得到 `db_get/db_put/db_del`。 |
| `dataDir` | `''` | 留空为 `$DSH_HOME/.dsh-json-db`，相对路径相对 `DSH_HOME`。 |
| `redoMaxBytes` | `16777216` | 单个 redo 文件轮转阈值。 |

## 限制

- 不同会话互不阻塞，多个 DSH 进程可以共享同一个数据目录；同一会话建议只由一个进程写入。
- 点号是路径分隔符，键名不能含点；put/del 键不能含 `@`。
- `checkpoint.json` 和 redo 文件由插件维护，不应手工编辑；只有 `global.json` 是手工编辑入口。

完整说明见 [README.md](../README.md)，行为契约见 [CONTRACT.md](CONTRACT.md)。
