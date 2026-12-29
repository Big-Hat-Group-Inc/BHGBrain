# BHGBrain

为 MCP 客户端（Claude、Codex、OpenClaw 等）提供持久化的向量记忆存储。

BHGBrain 将记忆存储在 SQLite（元数据 + 全文搜索）和 Qdrant（语义向量）中，通过 Model Context Protocol (MCP) 以 stdio 方式对外暴露，并额外提供基于 HTTP 的 REST API。其设计目标是为 AI 智能体提供一个持久化、可搜索的"第二大脑"，能够跨会话保留知识——具备完整的生命周期管理、自动去重、分层保留策略以及混合搜索能力。

---

## 目录

1. [概述与架构](#概述与架构)
2. [前置要求](#前置要求)
3. [Qdrant 配置](#qdrant-配置)
4. [安装](#安装)
5. [配置](#配置)
6. [环境变量](#环境变量)
7. [启动服务器](#启动服务器)
8. [MCP 客户端配置](#mcp-客户端配置)
9. [多设备记忆](#多设备记忆)
   - [工作原理](#工作原理)
   - [设备身份解析](#设备身份解析)
   - [共享 Qdrant，本地 SQLite](#共享-qdrant本地-sqlite)
   - [修复与恢复](#修复与恢复)
   - [嵌入模型迁移](#嵌入模型迁移)
10. [记忆管理](#记忆管理)
    - [记忆数据模型](#记忆数据模型)
    - [记忆类型](#记忆类型)
    - [命名空间与集合](#命名空间与集合)
    - [保留层级](#保留层级)
    - [层级生命周期——分配、晋升与滑动窗口](#层级生命周期分配晋升与滑动窗口)
    - [去重](#去重)
    - [自动标记](#自动标记)
    - [内容溯源](#内容溯源)
    - [内容规范化](#内容规范化)
    - [重要性评分](#重要性评分)
    - [类别——持久化策略槽](#类别持久化策略槽)
    - [衰减、清理与归档](#衰减清理与归档)
    - [记忆蒸馏](#记忆蒸馏)
    - [到期前警告](#到期前警告)
    - [资源限制与容量预算](#资源限制与容量预算)
11. [搜索](#搜索)
    - [语义搜索](#语义搜索)
    - [全文搜索](#全文搜索)
    - [混合搜索](#混合搜索)
    - [Recall 与 Search 的区别](#recall-与-search-的区别)
    - [过滤](#过滤)
    - [得分阈值与层级加权](#得分阈值与层级加权)
12. [备份与恢复](#备份与恢复)
13. [健康状态与指标](#健康状态与指标)
14. [安全性](#安全性)
15. [MCP 资源](#mcp-资源)
16. [MCP 提示词](#mcp-提示词)
17. [引导提示词](#引导提示词)
18. [CLI 参考](#cli-参考)
19. [MCP 工具参考](#mcp-工具参考)
20. [Docker](#docker)
21. [升级](#升级)
22. [行为说明](#行为说明)

---

## 概述与架构

BHGBrain 是一个构建在 Model Context Protocol 之上的持久化记忆服务器。它存储 AI 智能体在各个会话中学习、决策和观察到的一切信息，并通过语义召回、全文搜索和注入式上下文的方式使这些知识可被访问。

### 双存储架构

```mermaid
graph TD
    subgraph Client["MCP Client<br/><i>Claude Desktop / OpenClaw / Codex</i>"]
    end

    Client -->|"MCP (stdio) or REST (HTTP)"| Server

    subgraph Server["BHGBrain Server"]
        WP["Write Pipeline"]
        SS["Search Service"]
        RH["Resource Handler<br/><i>memory:// URIs</i>"]

        subgraph Storage["Storage Manager"]
            subgraph SQLite["SQLite (node:sqlite)"]
                S1["metadata"]
                S2["fulltext (FTS)"]
                S3["categories"]
                S4["audit log"]
                S5["revisions"]
                S6["archive"]
            end
            subgraph Qdrant["Qdrant (vector store)"]
                Q1["embeddings (1536d)"]
                Q2["cosine similarity"]
                Q3["payload indexes"]
            end
        end

        WP --> Storage
        SS --> Storage
        RH --> Storage
    end

    Server -.->|"embed content"| OpenAI["OpenAI Embedding API<br/><i>text-embedding-3-small</i>"]

    classDef client fill:#4a90d9,stroke:#2c5f8a,color:#fff
    classDef server fill:#f0f4f8,stroke:#4a90d9,color:#333
    classDef component fill:#5ba85b,stroke:#3d7a3d,color:#fff
    classDef sqlite fill:#e8a838,stroke:#b8841c,color:#fff
    classDef qdrant fill:#d94a6e,stroke:#a83050,color:#fff
    classDef external fill:#8b5cf6,stroke:#6d3fc4,color:#fff

    class Client client
    class WP,SS,RH component
    class S1,S2,S3,S4,S5,S6 sqlite
    class Q1,Q2,Q3 qdrant
    class OpenAI external
```

- **SQLite**（通过 `node:sqlite` 的原生 `DatabaseSync`，采用 WAL 日志记录，提交级持久性）是所有记忆元数据、全文搜索索引、类别、审计追踪、版本历史及归档记录的**权威数据源**。
- **Qdrant** 存储用于相似度搜索的语义向量嵌入。Qdrant 的写入始终在 SQLite 写入成功后进行；写入失败通过 `vector_synced` 标志追踪，并在健康检查端点中呈现。
- **OpenAI text-embedding-3-small**（默认，可配置）为每条记忆生成 1536 维嵌入向量。
- **原子写入**确保数据库文件不会被部分写入——所有磁盘 I/O 均采用"先写临时文件再重命名"的方式。
- **延迟刷写**对访问元数据的更新进行批处理（最多 5 秒），以避免在读密集路径上每次请求都触发数据库刷写。

---

## 前置要求

| 要求 | 版本 | 说明 |
|---|---|---|
| Node.js | ≥ 22.0.0 | 推荐使用 LTS 版本 |
| Qdrant | ≥ 1.10 | 必须在启动 BHGBrain 之前运行。内置客户端（`@qdrant/js-client-rest` `~1.19.0`）调用 Qdrant 1.10 引入的 `query` API；较旧的服务器在语义搜索时会失败。 |
| OpenAI API key | — | 用于嵌入（默认使用 `text-embedding-3-small`）。如果缺失，服务器将以降级模式启动。 |

---

## Qdrant 配置

BHGBrain **需要一个外部 Qdrant 实例**。即使在默认的 `embedded` 模式下，服务器也会连接到 `http://localhost:6333`——系统中不内置 Qdrant 二进制文件，你必须自行运行。

### 方案 A：Docker（推荐）

```bash
# 仅回环地址：Qdrant 本身没有身份验证，因此绑定到所有网络接口（-p 6333:6333）
# 会让局域网内的任何人都能访问你存储的向量/负载数据。仅在你自己的认证反向代理/
# 防火墙之后才扩大暴露范围。
docker run -d \
  --name qdrant \
  --restart unless-stopped \
  -p 127.0.0.1:6333:6333 \
  -v qdrant_storage:/qdrant/storage \
  qdrant/qdrant
```

验证是否运行成功：

```bash
curl http://localhost:6333/health
# → {"title":"qdrant - vector search engine","version":"..."}
```

### 方案 B：Docker Compose

```yaml
services:
  qdrant:
    image: qdrant/qdrant
    restart: unless-stopped
    # 仅回环地址：Qdrant 本身没有身份验证，因此绑定到所有网络接口会让局域网内
    # 的任何人都能访问你存储的向量/负载数据。仅在你自己的认证反向代理/防火墙
    # 之后才扩大暴露范围。
    ports:
      - "127.0.0.1:6333:6333"
    volumes:
      - qdrant_storage:/qdrant/storage

volumes:
  qdrant_storage:
```

### 方案 C：原生二进制文件

从 [https://github.com/qdrant/qdrant/releases](https://github.com/qdrant/qdrant/releases) 下载并运行：

```bash
./qdrant
```

### 方案 D：Qdrant Cloud（外部模式）

在配置中将 `qdrant.mode` 设置为 `external`，并将 `external_url` 指向你的云集群 URL。将 `qdrant.api_key_env` 设置为保存 Qdrant API key 的环境变量名称。

```jsonc
{
  "qdrant": {
    "mode": "external",
    "external_url": "https://your-cluster.cloud.qdrant.io",
    "api_key_env": "QDRANT_API_KEY"
  }
}
```

对于 Azure，`embedding.model` 是发送到上游的部署名称（deployment name），而非公开的模型系列名称。默认情况下，Azure 凭据仅在启动时从 `AZURE_FOUNDRY_API_KEY` 加载一次；轮换该密钥需要重启服务器或显式重新加载配置。也可以将 `embedding.azure.auth` 设为 `"entra"`，改用托管标识（managed identity）的 Microsoft Entra 令牌调用 Foundry——这样完全不存储、不读取任何 API key（见下文 [Azure Entra ID（托管标识）](#azure-entra-id托管标识)）。

`embedding.model` 必须是受支持的模型之一——`text-embedding-ada-002`、`text-embedding-3-small` 或 `text-embedding-3-large`——这一要求对 `openai` 和 `azure-foundry` **两种**提供商均适用。此项在启动时强制校验：不受支持或拼写错误的模型（对 Azure 而言，即部署名称与任何受支持的模型系列都不匹配）会立即导致配置校验失败，并返回列出受支持模型的错误信息，而不是启动后静默产出维度错误的向量。

> **从零开始配置？** [`scripts/azure/`](./scripts/azure/README.md) 中的 PowerShell 脚本可以创建 Azure AI Foundry / Azure OpenAI 资源、部署一个嵌入模型（按要求将部署名称设置为与模型名称一致），并为你写好 BHGBrain 的 `config.json` 与 `AZURE_FOUNDRY_API_KEY`——只需一个 Azure 订阅即可从零开始。

---

## 安装

```bash
git clone https://github.com/Big-Hat-Group-Inc/BHGBrain.git
cd BHGBrain
npm install
npm run build
```

以 CLI 方式全局安装：

```bash
npm install -g .
bhgbrain --help
```

---

## 配置

BHGBrain 按以下顺序解析配置文件：

1. **`--config=<path>`**：启动服务器时传入（`node dist/index.js --config=/path/to/config.json`）。
2. **`$BHGBRAIN_DATA_DIR/config.json`**：设置了 `BHGBRAIN_DATA_DIR` 环境变量时——在 Docker 中即 **`/data/config.json`**（在 [Azure 虚拟机指南](docs/deploy-azure-vm-tailscale.md) 的主机绑定挂载上为 `/opt/bhgbrain/data/config.json`）。
3. **平台默认路径**：两者都未设置时：
   - **Windows：** `%LOCALAPPDATA%\BHGBrain\config.json`
   - **Linux/macOS：** `~/.bhgbrain/config.json`

该文件在首次运行时自动创建，并应用所有默认值。编辑它以自定义行为并重启进程：服务器和 CLI 读取与写入的是同一个文件，因此在容器中（或任何设置了 `BHGBRAIN_DATA_DIR` 的环境中），对 `$BHGBRAIN_DATA_DIR/config.json` 的修改会在重启后生效。使用 `--config=<path>` 时，服务器绝不会在数据目录中写入第二个 `config.json`；如果该文件位于只读挂载上，`device.id` 解析仅保留在内存中，启动时会记录 `config_write_skipped`。

要检查运行中的服务器加载了哪个文件以及哪些嵌入设置已生效，请查看 `startup` 日志事件（`config_path`、`embedding_provider`、`embedding_model`、`embedding_dimensions`）：

```bash
docker compose logs bhgbrain | grep '"event":"startup"'
```

### 完整配置参考

```jsonc
{
  // 数据目录（绝对路径）。默认使用平台适配的位置。
  "data_dir": null,

  // 多设备设置的设备身份（参见多设备记忆章节）
  "device": {
    // 稳定的设备标识符。省略时从主机名自动生成。
    // 格式：^[a-zA-Z0-9._-]{1,64}$
    // 也可通过 BHGBRAIN_DEVICE_ID 环境变量设置。
    "id": null
  },

  // 共享的、兼容 OpenAI 的聊天/嵌入请求边界：每个已迁移的功能（抽取、重排序、
  // 摘要、查询扩展、矛盾检测、蒸馏，以及 OpenAI 嵌入——Azure 嵌入仍保留其
  // 派生的按资源端点）都通过同一个基础 URL 和重试策略解析请求，而不是各自
  // 硬编码 "https://api.openai.com/v1" 并各自实现重试逻辑。将 base_url 指向
  // 一个经过校验的、兼容 OpenAI 的网关，即可一次性将上述所有功能路由过去。
  // 参见下文的“Outbound AI Request Policy”。
  "llm": {
    "base_url": "https://api.openai.com/v1",
    // 各聊天功能针对 base_url 的认证方式：
    // "api-key"（默认）——每个功能按"环境变量"一节的说明解析各自的
    //   API key 环境变量。
    // "entra"——每个聊天功能改用托管标识的 Microsoft Entra 令牌认证；
    //   各功能自身的密钥环境变量不再被读取。此时应将 base_url 指向
    //   Foundry 资源的 /openai/v1 端点，且各已启用功能的 model 必须是
    //   部署名称。见顶层 "entra" 一节及下文"Azure Entra ID（托管标识）"。
    "auth": "api-key",
    "retry": {
      "max_attempts": 3,
      "backoff_ms": 200,
      // 同时限制指数退避的上限和提供商 Retry-After 建议的上限。
      "max_backoff_ms": 2000
    }
  },

  // 针对 Azure AI Foundry 的 Microsoft Entra（托管标识）认证——当
  // embedding.azure.auth 或 llm.auth 为 "entra" 时使用。此模式下不存储、
  // 不读取任何 API key。
  "entra": {
    // 向托管标识令牌提供方请求的令牌 scope。默认值已在
    // <resource>.openai.azure.com 端点上确认（微软的无密钥指南写的是
    // https://ai.azure.com/.default，那适用于项目范围的 Foundry 推理
    // 端点，不适用于此端点）。
    "scope": "https://cognitiveservices.azure.com/.default",
    // 用户分配托管标识的客户端 ID；null（默认）表示使用系统分配的标识。
    "client_id": null
  },

  // 嵌入提供商配置
  "embedding": {
    // 提供商："openai" 或 "azure-foundry"
    "provider": "openai",
    // 模型名称（OpenAI）或 Azure 部署名称（Azure）。
    // 必须是受支持的模型之一："text-embedding-ada-002"、
    // "text-embedding-3-small"、"text-embedding-3-large"。任一提供商
    // 使用不受支持的值都会在启动时导致配置校验失败。
    "model": "text-embedding-3-small",
    // 模型输出的向量维度，必须与模型输出匹配。
    // 重要：在集合创建后更改此项需要重建集合。
    "dimensions": 1536,
    // 请求超时时间（毫秒）
    "request_timeout_ms": 30000,
    // 单次嵌入请求的最大输入数量（分块阈值）。两个提供商均遵守此项——
    // 每次嵌入请求（包括 OpenAI）都会被拆分为不超过此大小的批次，并按
    // 原始顺序重新组装结果。
    "max_batch_inputs": 2048,
    // 瞬时故障的重试配置
    "retry": {
      "max_attempts": 3,
      "backoff_ms": 1000,
      // 限制指数退避的上限，作用与上文的 llm.retry.max_backoff_ms 相同。
      "max_backoff_ms": 10000
    },
    // 每个向量在写入时都会打上带提供方限定的身份标记
    // （`<provider>/<model>@<dimensions>`）。如果存储层记录的期望身份
    // （在启动后首次写入时被采纳）与当前配置不一致——例如更换了提供方或
    // 模型——`embedding` 健康组件会降级，并且只要该开关为 true，产生向量的
    // 写入操作就会被拒绝，并返回一个指明 `repair` 工具 re-embed 模式的错误。
    // 只有在你确实想让写入混用嵌入空间时才将其设为 false。参见下方的
    // “嵌入模型迁移”。
    "refuse_writes_on_model_mismatch": true,
    // 保存 OpenAI API key 的环境变量名称（Azure 时忽略）
    "api_key_env": "OPENAI_API_KEY",
    // Azure 专用配置（当 provider = "azure-foundry" 时必填）
    "azure": {
      // 用于构造终结点 URL 的 Azure 资源名称
      "resource_name": "my-foundry-resource",
      // 保存 Azure API key 的环境变量名称（auth 为 "entra" 时不读取）
      "api_key_env": "AZURE_FOUNDRY_API_KEY",
      // 凭据模式："api-key"（默认）发送 api-key 头；"entra" 改为发送
      // 托管标识的 Bearer 令牌，无需任何 API key。见上文 "entra" 一节。
      "auth": "api-key"
    }
  },

  // Qdrant 连接配置
  "qdrant": {
    // "embedded" = 连接到 localhost:6333
    // "external" = 连接到 external_url（Qdrant Cloud、远程实例等）
    "mode": "embedded",
    // 仅在 embedded 模式下使用（当前未启用——Qdrant 必须在外部启动）
    "embedded_path": "./qdrant",
    // 外部 Qdrant URL（当 mode = "external" 时使用）
    "external_url": null,
    // 包含 Qdrant API key 的环境变量名称（当 mode = "external" 时使用）
    "api_key_env": null,
    // 每个请求路径、清理、扫描及管理类 Qdrant 调用的客户端（基于
    // AbortController）超时期限 —— 全部经过共享断路器。底层客户端自身的默
    // 认值为 300000 毫秒。
    "operation_timeout_ms": 10000,
    // 仅供健康探针使用的单独、故意更短的期限（其专属的独立客户端实例，从
    // 不经过断路器）。不得超过 operation_timeout_ms。
    "health_timeout_ms": 3000,
    // 未指定 collection（整个命名空间范围）的 search/recall 查询在命名空间
    // 内所有集合上扇出时的边界。
    "fanout": {
      // 超过此数量的目标集合会被确定性地截断。
      "max_collections": 25,
      // 这些目标集合中同时并发查询的数量。
      "concurrency": 5,
      // 仅在真正扇出（目标数大于一）时应用的单集合结果上限；显式指定
      // `collection` 的搜索始终使用调用方完整的 `limit`。
      "per_target_limit": 50
    }
  },

  // 传输配置
  "transport": {
    "http": {
      // 启用 HTTP 传输
      "enabled": true,
      // 绑定的主机地址。使用 127.0.0.1 仅监听回环地址（默认，安全）。
      // 非回环地址要求设置 BHGBRAIN_TOKEN（或 allow_unauthenticated_http）。
      "host": "127.0.0.1",
      // 监听端口
      "port": 3721,
      // 保存 HTTP 认证 Bearer token 的环境变量名称
      "bearer_token_env": "BHGBRAIN_TOKEN",
      // 应用于底层 http.Server 的套接字超时（毫秒）。默认值对代理是安全的：
      // keep-alive 高于反向代理常见的 60 秒空闲超时，headers timeout 又高于
      // keep-alive（Node 要求 headers_timeout_ms > keep_alive_timeout_ms 以避免
      // ECONNRESET 竞态——配置校验会拒绝不满足该条件的值）。
      "keep_alive_timeout_ms": 65000,
      "headers_timeout_ms": 66000,
      // 完整接收一个请求并发送响应所允许的时间；不会中断 POST /mcp 上正在
      // 进行的工具调用。
      "request_timeout_ms": 300000
      // 原来的 "mcp_session" 块（idle_timeout_ms / max_sessions /
      // sweep_interval_ms）已随 HTTP MCP 会话机制一并移除。仍然包含该块的
      // 配置文件可以正常加载：该块会被忽略；如果某个值与旧默认值不同，服务
      // 器会在启动时恰好记录一次 config_deprecated 事件。
    },
    "stdio": {
      // 启用 MCP stdio 传输
      "enabled": true
    }
  },

  // 调用方未指定时应用的默认值
  "defaults": {
    // 所有操作的默认命名空间
    "namespace": "global",
    // 所有操作的默认集合
    "collection": "general",
    // recall 操作的默认结果数量
    "recall_limit": 5,
    // recall 的默认最低语义相似度得分（0-1）
    "min_score": 0.6,
    // 自动注入载荷中包含的最大记忆数量
    "auto_inject_limit": 10,
    // 工具响应载荷的最大字符数
    "max_response_chars": 50000,
    // 每个命名空间中 pinned: true 记忆数量的上限
    // （参见 remember/tag 与 memory://inject 文档）
    "pin_limit_per_namespace": 20
  },

  // 备份*文件*保留策略（与下方的记忆级 `retention` 不同）
  "backup": {
    "retention": {
      // 最多保留这么多份备份；超出此数量的最旧备份会在每次成功的
      // `backup create` 之后被清理。null 表示禁用此上限。
      "max_count": 30,
      // 清理超过这么多天的备份，与数量无关。
      // null 表示禁用此上限。
      "max_age_days": 90
    }
  },

  // 记忆保留与生命周期设置
  "retention": {
    // 零访问天数超过此值后，记忆成为过期候选
    "decay_after_days": 180,
    // SQLite 数据库大小的最大值（GB），超出后健康检查报告降级
    "max_db_size_gb": 2,
    // 总记忆数量上限，超出后健康检查报告超容量
    "max_memories": 500000,
    // max_memories 的百分比阈值，超出后健康检查报告降级
    "warn_at_percent": 80,

    // 各层级的 TTL（天数，null = 永不过期）
    "tier_ttl": {
      "T0": null,    // 基础层：永不过期
      "T1": 365,     // 机构层：无访问后 1 年
      "T2": 90,      // 运营层：无访问后 90 天
      "T3": 30       // 临时层：无访问后 30 天
    },

    // 各层级的容量预算（null = 无限制）
    "tier_budgets": {
      "T0": null,      // 基础知识无上限
      "T1": 100000,    // 10 万条机构记忆
      "T2": 200000,    // 20 万条运营记忆
      "T3": 200000     // 20 万条临时记忆
    },

    // 自动将记忆晋升一个层级所需的访问次数阈值
    "auto_promote_access_threshold": 5,

    // 为 true 时，每次访问都会重置 TTL 计时器（滑动窗口）
    "sliding_window_enabled": true,

    // 为 true 时，过期记忆在删除前写入归档表
    "archive_before_delete": true,

    // 后台清理任务的 cron 计划（默认：每天 UTC 凌晨 2 点）
    "cleanup_schedule": "0 2 * * *",

    // 为 true 时，服务器进程会通过内部调度器自动执行 `cleanup_schedule`
    // （与 `bhgbrain gc` 相同的执行路径）。设为 false 则只依赖手动运行
    // `bhgbrain gc` 或外部 cron 触发器。
    "scheduled_cleanup_enabled": true,

    // 在到期前多少天将记忆标记为即将到期
    "pre_expiry_warning_days": 7,

    // Qdrant 分段压缩阈值（当某分段中已删除数据占比超过此比例时触发压缩）
    "compaction_deleted_threshold": 0.10,

    // 对两张只追加写入的历史表（audit_log、memory_revisions）设置上限，由与上面
    // 保留策略相同的定时清理任务（bhgbrain gc / scheduled_cleanup_enabled）执行。
    // `null` 表示禁用对应的清理（即此前"永久保留"的行为）。audit_log_max_entries
    // 按时间戳保留最新的 N 行；revisions_per_memory_max 按每条记忆保留修订号最高
    // 的 N 条修订记录。默认值较为宽松——存储必须经过相当长时间的积累，才会真正
    // 触发清理删除。干跑模式（`bhgbrain gc --dry-run`）永远不会执行清理。
    "audit_log_max_entries": 50000,
    "revisions_per_memory_max": 20,

    // 定时记忆蒸馏：将相关且仍处于活跃状态的 T2/T3 情景记忆聚类，并通过 LLM
    // 调用将每个符合条件的簇合并为一条持久的 T1 语义记忆，同时保留来源关系
    // 归档源记忆（参见下方"记忆蒸馏"）。默认关闭；未配置提取 API 密钥时不生效。
    "distillation": {
      // 总开关。false（默认）：调度器永不启动，且 `bhgbrain distill` 会跳过
      // 每个簇（no_key），除非配置了提取 API 密钥。
      "enabled": false,

      // 后台蒸馏任务的 cron 计划（UTC）。默认在 cleanup_schedule 之后一小时，
      // 避免刚被 GC 归档的存储在同一时刻又被蒸馏。
      "schedule": "0 3 * * *",

      // 两条 T2/T3 情景记忆被归入同一簇所需的余弦相似度下限。刻意保守——
      // 一旦来源被归档，错误的合并将无法撤销。
      "similarity_threshold": 0.85,

      // 小于该大小的簇将被忽略（信号太弱）。
      "min_cluster_size": 3,

      // 大于该大小的簇会被确定性地拆分为若干 max_cluster_size 大小的块，
      // 而不是作为一个整体被蒸馏。
      "max_cluster_size": 20,

      // 每次定时运行最多蒸馏（即调用 LLM）的簇数上限。
      "max_clusters_per_run": 10,

      // 每个簇的蒸馏 LLM 调用超时时间，通过共享请求执行器的 AbortController
      // 强制执行（参见下文的“Outbound AI Request Policy”）。高于廉价模型的
      // 默认值（pipeline.extraction_timeout_ms / summarization_timeout_ms），
      // 因为蒸馏提示词会将整个簇的内容打包在一起。限制了一次定时运行中
      // 各簇调用的最坏情况延迟。
      "llm_timeout_ms": 10000
    }
  },

  // 去重设置
  "deduplication": {
    // 写入时启用语义去重
    "enabled": true,
    // 余弦相似度阈值，超过此值时新内容被认为是对现有内容的更新。
    // 各层级有额外调整（详见下方去重章节）。
    "similarity_threshold": 0.92,
    // 分类器为佐证判断评估已获取的 10 个相似度候选中的多少个
    // （1-10；NOOP/DELETE/直接 UPDATE 始终只使用最接近的一个）。
    "candidate_window": 5,
    // 下方佐证路径的独立开关；设为 false 会恢复到扩展前
    // 仅单候选的分类方式，与此处其他三项设置无关。
    "corroboration_enabled": true,
    // 窗口内候选（包括最接近的那个）中，分数需落在更新阈值的
    // corroboration_margin 范围内的最少数量，才能将 ADD 升级为 UPDATE。
    "corroboration_count": 2,
    // 候选分数可以低于更新阈值多少，仍计入佐证。
    "corroboration_margin": 0.03
  },

  // 搜索配置
  "search": {
    // 活跃结果使用调用方指定的 limit。当 include_archived 为 true 时，
    // 匹配的归档摘要会在这一独立上限内追加返回。
    "archive_result_limit": 5,
    // 混合模式下互惠排名融合（RRF）的权重
    // 权重之和必须为 1.0
    "hybrid_weights": {
      "semantic": 0.7,
      "fulltext": 0.3
    },
    // 复合排名：按相关性 x 一个由重要性、访问频率和分层感知的时效衰减
    // 共同决定的先验值对结果排序（详见下方"复合排名"）。
    // enabled 设为 false 可恢复纯相关性排序。
    "ranking": {
      "enabled": true,
      "w_importance": 0.3,
      "w_access": 0.2,
      "access_norm": 50,
      // 每个保留层级的每日指数衰减率。T0 为 0（永不衰减）。
      "decay_per_day": {
        "T0": 0,
        "T1": 0.002,
        "T2": 0.008,
        "T3": 0.02
      }
    },
    // 可选的 LLM 重排序阶段，仅用于 `recall`（详见下方"重排序"）。
    // 默认禁用：启用后，会将查询和每个候选项的文本发送给配置的 LLM
    // 进行相关性判断，替换 `score`（不影响 `semantic_score`，因此
    // min_score 过滤不受影响）。需要单独配置 BHGBRAIN_RERANK_API_KEY。
    "rerank": {
      "enabled": false,
      "provider": "openai",
      // 每次调用发送给 LLM 的 recall 已排名候选项数量。1-50。
      "candidate_pool": 20,
      "model": "gpt-4o-mini",
      "model_env": "BHGBRAIN_RERANK_API_KEY",
      // 任何失败（超时、非 2xx 响应、格式错误的响应）都会降级为
      // 重排序前的顺序，而不会导致 recall 调用失败。
      "timeout_ms": 3000
    },
    // 最大边际相关性（MMR）多样性重排序，在复合排名之后应用
    // （详见下方"MMR 多样性重排序"）。enabled 设为 false 可精确恢复
    // 纯复合相关性排序。
    "mmr": {
      "enabled": true,
      "lambda": 0.7,
      "candidate_pool_multiplier": 3,
      "candidate_pool_cap": 50
    },
    // 多查询扩展：语义搜索/recall 对查询的多种表示形式进行嵌入和搜索，
    // 在排名之前按 id 合并候选项（取最高分）（详见下方"多查询扩展"）。
    "query_expansion": {
      "enabled": true,
      // 搜索的变体总数上限（原始 + 去停用词 + LLM 生成），
      // 与 llm_paraphrase.variant_count 相互独立。
      "max_variants": 2,
      // 确定性、无需模型的变体：去除英文停用词后的查询，只要与原始
      // 查询不同且非空，就与原始查询一起被搜索。
      "keyword_stripped": true,
      // 可选的、基于模型的变体生成。默认关闭：这是首个实时路径上的
      // LLM 对话依赖，每次调用都会增加延迟/成本。
      "llm_paraphrase": {
        "enabled": false,
        // "paraphrase"：改写查询。"hyde"：生成一段假设性答案并改为
        // 嵌入该段落（可能提升召回率，但代价是可能产生幻觉细节——
        // 详见下方 README 说明）。
        "mode": "paraphrase",
        "variant_count": 2,
        // 对话补全请求的超时时间；任何失败（超时、非 2xx 响应、
        // 缺少 key）都会静默降级为上面的无模型变体。
        "timeout_ms": 3000
      }
    }
  },

  // 安全设置
  "security": {
    // 默认拒绝非回环 HTTP 绑定（安全失败关闭）
    "require_loopback_http": true,
    // 显式允许未认证的外部 HTTP（启动时记录高可见性警告）
    "allow_unauthenticated_http": false,
    // 向 MCP 和 REST 调用方开放运维操作（`repair` 和 `backup restore`）。
    // 默认 false 将其保留给 CLI；`backup create` 和 `backup list`
    // 在两种情况下都可通过 MCP 和 REST 调用。
    "expose_admin_tools": false,
    // 除回环来源外，在 Origin 请求头中额外接受的完整来源（scheme://host[:port]），
    // 适用于所有路由（参见 Origin 与 Host 检查）。
    "allowed_origins": [],
    // 在 Host 请求头中额外接受的主机名（不含端口）。未配置 Bearer token 时始终与
    // 回环名称一起强制检查；配置 token 后仅在此列表非空时检查（参见 Origin 与 Host 检查）。
    "allowed_hosts": [],
    // 在结构化日志中脱敏 token 值
    "log_redaction": true,
    // HTTP 传输下每个客户端 IP 每分钟的最大请求数
    "rate_limit_rpm": 100,
    // 速率限制器桶映射的硬性容量上限（参见速率限制）。
    "rate_limit_max_buckets": 10000,
    // HTTP 请求体的最大字节数
    "max_request_size_bytes": 1048576,
    // Express 的 "trust proxy" 设置。false（默认）= req.ip 为直接 socket 对端
    // （回环精确）。正整数 = 精确信任这么多跳反向代理（req.ip 采信最右侧、
    // 不受信任条目之前的 X-Forwarded-For）。字符串数组 = 仅信任地址匹配这些
    // IP/子网的跳点。不再接受旧式布尔值 true（"信任每一跳"）—— 参见代理信任。
    "trust_proxy": false
  },

  // 自动注入载荷预算（用于 memory://inject 和 memory://inject/{hint}）
  "auto_inject": {
    // 预算数值，依据下方 budget_unit 解释
    "max_chars": 30000,
    // Token 预算（null = 无限制，使用字符预算）
    "max_tokens": null,
    // 为记忆部分保留的预算比例，使类别内容不再能在注入任何一条记忆之前
    // 就耗尽整个载荷预算。设为 0 可恢复此前类别可占用全部预算的行为。
    "memory_budget_fraction": 0.4,
    // 'chars'（默认）：max_chars 为字符预算，与引入此选项前完全一致。
    // 'tokens'：将 max_chars 视为估算的 token 预算（字符数/4，无需依赖
    // 分词器），使每个部分的有效字符预算按 4 倍放大。
    "budget_unit": "chars",
    // 在按提示选出的记忆部分内进行贪心近重复抑制：若某候选与已选记忆的
    // 相似度超过 deduplication.similarity_threshold，则跳过该候选。
    // 已固定（pinned）的记忆在两个方向上都不受此影响。
    "dedup_suppression": true,
    // 是否始终在记忆部分中包含已固定的记忆（参见
    // defaults.pin_limit_per_namespace 以及 remember/tag 的 `pinned`
    // 参数）。设为 false 会完全禁用此步骤；无论此开关如何，固定数量上限
    // 仍会在写入时强制执行。
    "pinned_enabled": true
  },

  // 可观测性设置
  "observability": {
    // 启用进程内指标采集
    "metrics_enabled": false,
    // 使用结构化 JSON 日志（通过 pino）
    "structured_logging": true,
    // 日志级别："debug" | "info" | "warn" | "error"
    "log_level": "info"
  },

  // 数据摄入管道设置
  "pipeline": {
    // 启用基于 LLM 的多候选提取：在去重/写入之前，将包含多个事实的 `remember`
    // 内容拆分为原子候选记忆。默认值为 false——需要主动启用，因为启用后每次
    // 足够长的 `remember` 都会消耗一次 LLM 调用（成本 + 延迟）。为 false 时，
    // 或未能解析出 API key 时，提取始终只生成一个候选（当前行为）。
    "extraction_enabled": false,
    // 用于提取的 chat-completions 模型
    "extraction_model": "gpt-4o-mini",
    // 提取模型 API key 的环境变量名称；回退到 OPENAI_API_KEY
    "extraction_model_env": "BHGBRAIN_EXTRACTION_API_KEY",
    // 短于此长度（字符数）的内容会跳过 LLM 调用，直接进入单候选提取
    "extraction_min_chars": 120,
    // 超过此上限的候选会被丢弃（而非合并），并记录日志和计数
    "extraction_max_candidates": 6,
    // 提取请求超时（毫秒），通过 AbortController 强制执行
    "extraction_timeout_ms": 4000,
    // 为 true 时，若嵌入不可用则回退到校验和 + 全文相似度去重
    "fallback_to_threshold_dedup": true,
    // 启用可选的 LLM 摘要层：用一次低成本的 chat-completion 调用生成记忆的
    // `summary` 字段，取代免费的内置抽取式摘要器。默认值为 false——与提取
    // 功能一样，这是一次新的外部调用，涉及成本/延迟影响，需要主动启用。任何
    // 失败（缺少 key、非 2xx 响应、超时、网络错误）都会在本次写入时回退到
    // 抽取式摘要层；摘要生成永远不会阻塞或导致 `remember`/`revert` 调用失败。
    "summarization_enabled": false,
    // 用于摘要的 chat-completions 模型
    "summarization_model": "gpt-4o-mini",
    // 摘要模型 API key 的环境变量名称。默认与 extraction_model_env 相同
    // （两者都是针对同一 OpenAI 账户的低成本写入路径模型调用）——如需使用
    // 独立的 key，可指向另一个变量。与 extraction_model_env 一样，未设置时
    // 会回退到 OPENAI_API_KEY。
    "summarization_model_env": "BHGBRAIN_EXTRACTION_API_KEY",
    // 摘要请求超时（毫秒），通过 AbortController 强制执行
    "summarization_timeout_ms": 3000,
    // 确定性、无依赖的内容标记：从规范化内容中的代码形态标记、文件路径、仓库简写
    // （owner/repo）和 @提及 中派生额外标签，并与调用方提供的标签合并。不调用
    // LLM，不访问网络。`false` 会精确恢复此功能之前的行为。详见下方"自动标记"。
    "auto_tag_enabled": true,
    // 每条记忆自动派生标签数量的上限，在与调用方提供的标签合并、并裁剪到每条
    // 记忆 20 个标签的上限之前应用（裁剪时始终优先保留调用方提供的标签）。
    "auto_tag_max_per_memory": 6
  },

  // 控制用于生成每条记忆 `summary` 字段的质量层级。true（默认）：一个无依赖
  // 的抽取式摘要器按词频对内容中的每个句子打分，并选出最具代表性的句子
  // （当 pipeline.summarization_enabled 为 true 且请求成功时，会进一步回退到
  // 上面的 LLM 层）。false：最低成本的路径——summary 仅为内容的第一行，
  // 截断至 120 字符——与 pipeline.summarization_enabled 无关。
  "auto_summarize": true
}
```

### Azure Entra ID（托管标识）

BHGBrain 可以使用托管标识的 Microsoft Entra 令牌调用 Azure AI
Foundry，而不再依赖存储的 API key。这就是无密钥（keyless）模式：环境中
无需预置任何密钥、无需轮换，也不可能有 key 泄漏到日志中。嵌入和全部聊天
功能都支持此模式。

- **嵌入：** 将 `embedding.azure.auth` 设为 `"entra"`。提供商会发送
  `Authorization: Bearer <令牌>` 而非 `api-key` 头，`AZURE_FOUNDRY_API_KEY`
  不再被读取。
- **聊天功能**（提取、摘要、重排序、查询扩展、矛盾检测、蒸馏）：将
  `llm.auth` 设为 `"entra"`，并将 `llm.base_url` 指向 Foundry 资源，例如
  `https://<resource_name>.openai.azure.com/openai/v1`。此后每个聊天功能都
  改用托管标识认证，其 `model` 必须等于该资源上的某个部署名称。
- **标识：** 运行 BHGBrain 的机器或容器需要托管标识（默认为系统分配标识；
  用户分配标识请设置 `entra.client_id`），并在 Foundry 账户上持有
  **Cognitive Services OpenAI User** 角色。令牌 scope 默认为
  `https://cognitiveservices.azure.com/.default`（`entra.scope`）；令牌会在
  过期前自动刷新。
- **故障：** 标识缺失或失效绝不会导致服务器崩溃——`embedding` 健康组件会
  报告 `degraded`，相关功能按各自的行为约定失败或降级。令牌、密钥和
  Authorization 头绝不会出现在日志或错误信息中。
- **预置：** `scripts/azure/Deploy-AzureFoundry.ps1 -ManagedIdentityPrincipalId <对象ID> [-ChatModel <模型>] [-DisableKeyAuth]`
  可以分配角色、可选部署聊天模型、将账户切换为仅 Entra 认证，并把
  `embedding.azure.auth: "entra"` 写入 `config.json`（不保存任何 key）。参见
  [`scripts/azure/README.md`](./scripts/azure/README.md)。

使用默认的 `"api-key"` 模式时，行为与本功能出现之前完全一致。

---

## 环境变量

| 变量 | 是否必需 | 默认值 | 说明 |
|---|---|---|---|
| `OPENAI_API_KEY` | 是（用于 OpenAI 提供商） | — | OpenAI API key。缺失时服务器以**降级模式**启动——语义搜索和数据摄入将失败，但全文搜索和类别读取仍正常工作。 |
| `AZURE_FOUNDRY_API_KEY` | 是（Azure 提供商且 `embedding.azure.auth = "api-key"` 时，即默认） | — | 用于 Azure OpenAI 兼容嵌入端点的 Azure API key。当 `embedding.azure.auth = "entra"`（托管标识令牌）时完全不读取。 |
| `BHGBRAIN_TOKEN` | 非回环 HTTP 时必需 | — | HTTP 认证的 Bearer token。若主机地址为非回环且此变量未设置，服务器**拒绝启动**（除非 `allow_unauthenticated_http: true`）。 |
| `QDRANT_API_KEY` | Qdrant Cloud 时必需 | — | 在配置中将 `qdrant.api_key_env` 设置为此变量名称。默认配置字段名为 `QDRANT_API_KEY`。 |
| `BHGBRAIN_DEVICE_ID` | 否 | 从主机名自动生成 | 覆盖多设备设置的设备标识符。参见[设备身份解析](#设备身份解析)。 |
| `BHGBRAIN_EXTRACTION_API_KEY` | 否 | 回退到 `OPENAI_API_KEY` | LLM 提取模型的 API key，在 `pipeline.extraction_enabled` 为 `true` 时使用。也是 `pipeline.summarization_model_env` 的默认值（在 `pipeline.summarization_enabled` 为 `true` 时使用）——如需为摘要使用独立的 key，可将该字段指向其他变量；无论 `summarization_model_env` 指向哪个变量，它都会像 `extraction_model_env` 一样回退到 `OPENAI_API_KEY`。多查询扩展的 LLM 改写/HyDE 阶段（`search.query_expansion.llm_paraphrase.enabled`，详见[多查询扩展](#多查询扩展)）以及矛盾检测（`pipeline.contradiction_detection.enabled`，详见[去重](#去重)）也会读取此变量，二者的解析方式与此相同：先读取 `pipeline.extraction_model_env`，未设置时回退到 `OPENAI_API_KEY`。 |
| `BHGBRAIN_RERANK_API_KEY` | 否 | 无（**不会**回退到 `OPENAI_API_KEY`） | 可选的 `recall` 重排序阶段使用的 API key，在 `search.rerank.enabled` 为 `true` 时使用。与 `BHGBRAIN_EXTRACTION_API_KEY` 不同，它没有隐式回退——启用重排序是一次刻意的、使用独立 key 的选择，绝不会悄悄消耗嵌入或提取的 key/预算。详见[重排序](#重排序)。 |

生成安全的 Bearer token：

```bash
bhgbrain server token
# 或者不使用 CLI：
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

---

## 启动服务器

### stdio 模式（通过 stdin/stdout 的 MCP）

这是 Claude Desktop 等 MCP 客户端使用的默认模式。`--stdio` 标志显式请求 stdio 传输。

```bash
# 开发模式（无需构建）
npm run dev

# 通过 CLI 生产运行
node dist/index.js --stdio

# 使用自定义配置文件
node dist/index.js --stdio --config=/path/to/config.json
```

### HTTP 模式

> 该传输在 `/mcp` 上提供真正的 MCP over HTTP —— **Streamable HTTP** 传输，使多个 MCP
> 客户端可以共享同一个长期运行的服务器进程 —— 同时也提供供脚本、健康探针和 CLI 使用的
> 普通 REST 便捷 API（`POST /tool/:name`、`GET /resource`）。参见「MCP 客户端配置」，
> 了解如何让支持 Streamable HTTP 的客户端连接 `/mcp`。

HTTP 默认在 `127.0.0.1:3721` 上启用。如需认证访问，启动前请设置 `BHGBRAIN_TOKEN`：

```bash
export OPENAI_API_KEY=sk-...
export BHGBRAIN_TOKEN=<your-token>
node dist/index.js
```

服务器默认监听 `http://127.0.0.1:3721`。可用的 HTTP 端点：

| 端点 | 是否需要认证 | 说明 |
|---|---|---|
| `GET /health/live` | 否 | 存活检查（liveness）：极简，不涉及任何依赖 I/O —— 可任意频率轮询 |
| `GET /health/ready` | 否 | 就绪检查（readiness）：带缓存的 SQLite/Qdrant 检查；必需依赖降级时返回 503 |
| `GET /health` | 是 | 完整诊断快照（embedding、retention、调度器、断路器等） |
| `POST /mcp` | 是 | 基于 MCP SDK v2 的 MCP Streamable HTTP：以无状态方式同时服务 `2026-07-28`（无需握手）和 `2025` 时代客户端 —— 不颁发也不要求会话 ID |
| `GET /mcp` | 是 | `405` —— 无状态传输不提供独立的事件流 |
| `DELETE /mcp` | 是 | `405` —— 没有可终止的会话 |
| `POST /tool/:name` | 是 | REST 便捷层：直接调用指定 MCP 工具 |
| `GET /resource?uri=...` | 是 | REST 便捷层：直接通过 URI 读取 MCP 资源 |
| `GET /metrics` | 是 | Prometheus 格式的指标（需 `metrics_enabled: true`） |

每个 `POST /mcp` 请求都被独立处理：它会获得一个全新的内存态 MCP 服务器和一个传输
实例，与 REST 端点共享同一底层存储，响应关闭后不会保留任何东西。服务器不颁发也不要求
`Mcp-Session-Id` —— 携带该 ID 的请求（升级前遗留）会被正常处理并忽略该头 —— 因此空闲的
客户端、服务器重启或未曾 `initialize` 的客户端都不需要重新初始化。`GET /mcp` 和
`DELETE /mcp` 返回 `405`。完整细节见[健康状态与指标](#健康状态与指标)。

**协议版本（`2026-07-28` 与 `2025` 时代）：** BHGBrain 运行在 MCP SDK v2
（`@modelcontextprotocol/server` 和 `@modelcontextprotocol/node`）之上。`2026-07-28`
客户端在每个请求上携带 `MCP-Protocol-Version: 2026-07-28`、`Mcp-Method: <method>`，并且
对于 `tools/call`、`resources/read` 和 `prompts/get` 还携带 `Mcp-Name: <name>`，无需事先
进行 `initialize` 握手；如果请求头与 JSON-RPC 请求体相矛盾（或指定了不支持的版本），
服务器会在任何工具运行之前返回 `400` 拒绝。以 `initialize`（例如 `2025-11-25`）开启连接的
`2025` 时代客户端（例如当前的 Kimi CLI）仍可继续以无状态方式工作，并获得纯 JSON 响应。
stdio（`--stdio`）和 HTTP 均同时服务两个时代，每个 MCP 请求都会记录带有 `era`
（`modern` 或 `legacy`）的 `mcp_request` 日志。长时间运行的工具调用（`import`、`repair`、
`consolidate list`、`backup create`）会在客户端断开连接或取消时于下一个安全点停止，
而当请求携带 `_meta.progressToken` 时，`import` 和 `repair` 会流式发送
`notifications/progress`。

健康检查示例：

```bash
curl http://127.0.0.1:3721/health/live
curl http://127.0.0.1:3721/health/ready
curl -H "Authorization: Bearer <your-token>" http://127.0.0.1:3721/health
```

通过 HTTP 调用工具示例：

```bash
curl -X POST http://127.0.0.1:3721/tool/remember \
  -H "Authorization: Bearer <your-token>" \
  -H "Content-Type: application/json" \
  -d '{"content": "Our auth service uses JWT with 1h expiry", "type": "semantic", "tags": ["auth", "architecture"]}'
```

---

## MCP 客户端配置

### Claude Desktop（`claude_desktop_config.json`）

```json
{
  "mcpServers": {
    "bhgbrain": {
      "command": "node",
      "args": ["C:/path/to/BHGBrain/dist/index.js"],
      "env": {
        "OPENAI_API_KEY": "sk-..."
      }
    }
  }
}
```

### Claude Desktop（全局安装 CLI）

```json
{
  "mcpServers": {
    "bhgbrain": {
      "command": "bhgbrain",
      "args": ["server", "start"],
      "env": {
        "OPENAI_API_KEY": "sk-..."
      }
    }
  }
}
```

### OpenClaw / mcporter（Streamable HTTP 传输）

BHGBrain 的 HTTP 服务器通过 **Streamable HTTP** 传输在 `/mcp` 上提供真正的 MCP 服务
（参见「HTTP 模式」）—— 启动服务器一次，让每个 MCP 客户端都连接同一个 URL，从而共享
同一个长期运行的进程和同一个 SQLite/Qdrant 后端，而不是每个客户端各自启动一个孤立的
`--stdio` 子进程：

```json
{
  "mcpServers": {
    "bhgbrain": {
      "transport": "http",
      "url": "http://127.0.0.1:3721/mcp",
      "headers": {
        "Authorization": "Bearer <your-token>"
      }
    }
  }
}
```

先启动服务器（`node dist/index.js` 或 `bhgbrain server start`），并将 `BHGBRAIN_TOKEN`
设置为与上方请求头中相同的值。

#### stdio 传输（每个客户端一个进程的替代方案）

只支持 stdio（或不能共享正在运行的服务器）的客户端仍可以启动自己的
`bhgbrain-server --stdio` 子进程。此方式完全受支持，但这样做的每个客户端都会得到
各自独立的进程 —— 在状态被写入 SQLite/Qdrant 之前，不会与其他客户端共享。

```json
{
  "mcpServers": {
    "bhgbrain": {
      "transport": "stdio",
      "command": "bhgbrain-server",
      "args": ["--stdio"],
      "env": {
        "OPENAI_API_KEY": "sk-...",
        "QDRANT_API_KEY": "..."
      }
    }
  }
}
```

或者使用源码检出目录，而非全局安装的可执行文件：

```json
{
  "mcpServers": {
    "bhgbrain": {
      "transport": "stdio",
      "command": "node",
      "args": ["/path/to/BHGBrain/dist/index.js", "--stdio"],
      "env": {
        "OPENAI_API_KEY": "sk-...",
        "QDRANT_API_KEY": "..."
      }
    }
  }
}
```

> **在 WSL 或容器中以 stdio 传输运行 OpenClaw？** BHGBrain 必须安装在同一环境中。stdio
> 意味着客户端将服务器作为子进程启动，因此服务器不能位于另一个发行版或容器中。上面的
> Streamable HTTP 传输可以完全避免这个问题 —— 让任意环境中的客户端都连接同一个
> `http://host:3721/mcp` URL。若要在多个独立的服务器实例之间共享记忆，请让每个安装
> 拥有各自的 SQLite，并将它们全部指向同一个 Qdrant 集群（参见「多设备记忆」）。

---

## 多设备记忆

BHGBrain 支持在多台机器上运行多个实例（例如，一台主工作站和一台云开发机），共享同一个 Qdrant Cloud 后端。每个实例维护自己的本地 SQLite 数据库，同时读写共享的向量存储。

### 工作原理

```mermaid
graph TD
    subgraph DevA["Device A (Workstation)"]
        SA["SQLite (local)<br/>device_id: ws-1"]
    end

    subgraph DevB["Device B (Cloud PC)"]
        SB["SQLite (local)<br/>device_id: w365"]
    end

    SA -->|"write + read"| QC
    SB -->|"write + read"| QC

    subgraph QC["Qdrant Cloud (shared backend)"]
        V["vectors"]
        CP["content payload"]
        DI["device_id index"]
    end

    SA -.->|"fallback search<br/>for Device B memories"| QC
    SB -.->|"fallback search<br/>for Device A memories"| QC

    classDef device fill:#4a90d9,stroke:#2c5f8a,color:#fff
    classDef sqlite fill:#e8a838,stroke:#b8841c,color:#fff
    classDef qdrant fill:#d94a6e,stroke:#a83050,color:#fff

    class SA,SB sqlite
    class V,CP,DI qdrant
```

每次记忆写入都会将完整内容存储在 SQLite（本地）和 Qdrant payload（共享）中。这意味着：

- **无单点故障**：如果某台设备的 SQLite 丢失，可以从 Qdrant 恢复内容。
- **跨设备可见性**：所有设备都能通过 Qdrant 看到所有记忆，即使它们的本地 SQLite 只有部分子集。
- **来源追踪**：每条记忆都标记了创建它的实例的 `device_id`。

### 设备身份解析

每个 BHGBrain 实例在启动时按以下优先顺序解析一个稳定的 `device_id`：

1. **环境变量**：`BHGBRAIN_DEVICE_ID` —— 优先于持久化的值，与其他所有 `BHGBRAIN_*` 覆盖项遵循的"环境变量优先"约定一致（参见[配置与环境](#配置)）。当它覆盖了之前持久化的 `device.id` 时，新值会被重新持久化。
2. **显式/持久化配置**：`config.json` 中的 `device.id` 字段
3. **自动生成**：从 `os.hostname()` 派生，转为小写并清理为 `[a-zA-Z0-9._-]`

首次运行时，解析后的 ID 会持久化到 `config.json`，以确保在重启后保持稳定，即使主机名后来发生变化。仅当设备 ID 是新生成的或被环境变量覆盖而发生变化时，才会重写 `config.json`——如果启动时 ID 已持久化且未变化，则不会写入。

```jsonc
// config.json — device 部分
{
  "device": {
    "id": "cpc-kevin-98f91"   // 从主机名自动生成，或显式设置
  }
}
```

`device_id` 出现在：
- 每个 Qdrant payload 中（作为关键字索引字段）
- 每条 SQLite 记忆记录中
- 搜索结果中（便于调用方识别哪台设备创建了该记忆）

### 共享 Qdrant，本地 SQLite

每台设备独立维护自己的 SQLite 数据库。设备之间没有同步协议——Qdrant 是共享层。

**每台设备能看到什么：**

| 来源 | 设备 A 看到 | 设备 B 看到 |
|---|---|---|
| 设备 A 的记忆（通过本地 SQLite） | ✅ 完整记录 | ❌ 不在本地 SQLite 中 |
| 设备 A 的记忆（通过 Qdrant 回退） | ✅ 完整记录 | ✅ 从 Qdrant payload 获取内容 |
| 设备 B 的记忆（通过本地 SQLite） | ❌ 不在本地 SQLite 中 | ✅ 完整记录 |
| 设备 B 的记忆（通过 Qdrant 回退） | ✅ 从 Qdrant payload 获取内容 | ✅ 完整记录 |

当搜索返回一条存在于 Qdrant 但不在本地 SQLite 中的记忆时，BHGBrain 从 Qdrant payload 构建结果，而不是静默丢弃它。这意味着无论哪台设备创建了该记忆，两台设备都能获得完整的搜索结果。

### 修复与恢复

```mermaid
flowchart TD
    START["repair tool invoked"] --> SCROLL["Scroll all bhgbrain_*<br/>Qdrant collections"]
    SCROLL --> LOOP{"Next point?"}
    LOOP -->|Yes| CHECK{"Point ID exists<br/>in local SQLite?"}
    CHECK -->|Yes| SKIP1["Skip<br/><i>already_in_sqlite++</i>"]
    SKIP1 --> LOOP
    CHECK -->|No| CONTENT{"Has content<br/>in Qdrant payload?"}
    CONTENT -->|No| SKIP2["Skip<br/><i>skipped_no_content++</i><br/><i>(pre-1.3 memory)</i>"]
    SKIP2 --> LOOP
    CONTENT -->|Yes| INSERT["Insert into SQLite<br/><i>Preserve original device_id</i><br/><i>recovered++</i>"]
    INSERT --> LOOP
    LOOP -->|"No more points"| REPORT["Report Stats<br/><i>collections scanned</i><br/><i>points scanned</i><br/><i>recovered / skipped / errors</i>"]

    classDef start fill:#4a90d9,stroke:#2c5f8a,color:#fff
    classDef skip fill:#6c757d,stroke:#495057,color:#fff
    classDef recover fill:#5ba85b,stroke:#3d7a3d,color:#fff
    classDef report fill:#8b5cf6,stroke:#6d3fc4,color:#fff

    class START start
    class SKIP1,SKIP2 skip
    class INSERT recover
    class REPORT report
```

`repair` 工具从 Qdrant 重建设备的本地 SQLite。在以下场景中使用：

- 设置共享现有 Qdrant 后端的新设备
- 从 SQLite 数据丢失中恢复
- 迁移到新机器

> **默认仅限 CLI：** `security.expose_admin_tools` 默认为 `false`，因此不会向
> MCP 或 REST 调用方提供 `repair`。请从命令行运行（`bhgbrain repair --from-qdrant`、
> `bhgbrain repair --re-embed` 或 `bhgbrain repair --reconcile`），或设置
> `security.expose_admin_tools: true`
> 以通过 MCP 和 REST 启用它（参见[运维工具暴露](#运维工具暴露)）。

```json
// 预览将恢复的内容（不做任何更改）
{ "dry_run": true }

// 从 Qdrant 恢复所有记忆到本地 SQLite
{ "dry_run": false }

// 仅恢复由特定设备创建的记忆
{ "device_id": "cpc-kevin-98f91", "dry_run": false }
```

repair 工具：
- 遍历所有 `bhgbrain_*` Qdrant 集合中的所有点
- 将任何在 Qdrant payload 中包含 `content` 但本地 SQLite 中缺失的记忆插入
- 保留原始的 `device_id` 来源（如果不存在则使用本地设备的 ID 标记）
- 报告：扫描的集合数、扫描的点数、恢复数、跳过数（无内容）、错误数

**注意**：在内容存入 Qdrant 功能添加之前存储的记忆（1.3 之前）在 Qdrant payload 中没有内容，无法通过 repair 恢复。这些条目只有元数据（标签、类型、重要性）能保留。

**每次启动都会自动 hydrate，且可断点续传。** 相同的恢复逻辑也会在每次服务器启动时自动运行（不仅限于 `repair --from-qdrant`），其范围以每个 Qdrant 集合为单位，而不是依据本地记忆数量来判断：每个集合的结果都会持久记录在本地 SQLite 中（`complete` 或 `failed`），因此某个集合 hydration 失败（一次瞬时的网络/Qdrant 故障，而非单点数据问题——参见上方注意事项）会在*下一次*启动时重试，而不会因为更早的某个集合已成功 hydrate 就永久掩盖这次失败。已记录为 `complete` 的集合会在自动路径中被跳过（不会重新扫描），因此一个已完全 hydrate 的存储在每次启动时只需付出一次廉价的 Qdrant 集合列表调用，而非完整重新扫描——相比之下，`bhgbrain repair --from-qdrant` 无论已记录的状态如何，始终会对每个集合做一次完整重新扫描，因为该命令本身就是一次刻意发起的恢复请求。`health://status` 的 `components.bootstrap_hydration` 会在任意集合被记录为 `failed` 期间报告 `"degraded"` 并指出该集合，因此卡住的集合无需查看日志即可发现。

### 嵌入模型迁移

每个向量在写入时都会打上带提供方限定的身份标记 —
`<provider>/<model>@<dimensions>`（例如 `openai/text-embedding-3-small@1536`）——
同时记录在 SQLite 行和 Qdrant payload 中。存储层还会把该身份记为期望值，在启动后
首次写入时被采纳。

之所以这样做，是因为混用嵌入空间是一种静默的数据损坏：如果在维度不变的情况下更改
`config.json` 中的 `embedding.provider` 或 `embedding.model`（例如切换到同一模型
系列的 Azure 部署），Qdrant 层面不会检测到任何异常——新向量会混入与旧向量相同的
集合，两个空间之间的余弦相似度毫无意义，召回相关性和去重（最接近候选与候选窗口的
分数会输入到 0.92/0.98 阈值中）都会悄悄劣化。维度变化则会在 Qdrant 层直接报出一个含糊
的错误而失败；来源标记让这两类问题都变得显而易见且可操作。

**模型更改后会发生什么：**

1. 在下一次启动（或健康检查）时，存储层记录的期望身份将不再与当前配置匹配。
   `embedding` 健康组件会降级，并给出同时指出两个身份的说明，同时记录一条结构化的
   `embedding_identity_mismatch` 警告。
2. 只要 `embedding.refuse_writes_on_model_mismatch` 为 `true`（默认值），产生向量
   的写入操作（remember、由标签触发的重新嵌入、恢复时的一致性校验）都会失败，
   并返回一个指明 re-embed 路径的可操作 `CONFLICT` 错误。读取操作仍可正常工作——
   recall 和 search 会继续使用旧向量，只是健康状态会降级。
3. 运行迁移：

   ```bash
   bhgbrain repair --re-embed              # 迁移标记过期的行
   bhgbrain repair --re-embed --dry-run    # 预览将有多少行会被重新嵌入
   bhgbrain repair --re-embed --include-legacy   # 同时纳入完全没有标记的旧行
   ```

   或者，当设置了 `security.expose_admin_tools: true` 时，通过 `repair` MCP/REST
   工具并传入 `mode: "re-embed"`（参见
   [MCP 工具参考](#mcp-工具参考)）。迁移会以有界、可恢复的批次重新嵌入不匹配的
   记忆——标记本身就是进度标记，因此被中断的运行可以安全地续跑而不会重复处理已
   完成的行，单条记忆的 embed/upsert 失败也会被隔离，而不会中止整个批次。
4. 一旦不再有标记过期的行，存储层的期望身份会自动更新，`embedding` 健康降级也会
   立即消失——无需重启。

**说明：**
- 在来源标记功能上线之前写入的旧行没有任何标记（`null`），会被视为“未知”——除非
  显式传入 `--include-legacy` / `include_legacy: true`，否则默认不会纳入
  re-embed，这样首次升级不会意外触发对整个语料库的重新嵌入（及其嵌入 API 费用）。
- 重新嵌入始终由运维人员主动发起——绝不会自动触发，因为它会为每条被迁移的记忆
  调用一次付费的嵌入 API。
- 只有在你确实希望写入继续并混用嵌入空间时（例如一次刻意且受监控的迁移窗口），
  才将 `embedding.refuse_writes_on_model_mismatch` 设为 `false`——标记仍会如实
  记录发生了什么。
- 已归档的记忆永远不会被重新嵌入；按照设计，它们的向量已经被移除（参见
  [衰减、清理与归档](#衰减清理与归档)）。

### 多设备配置示例

**设备 A**（`config.json`）：
```jsonc
{
  "device": { "id": "workstation" },
  "qdrant": {
    "mode": "external",
    "external_url": "https://your-cluster.cloud.qdrant.io",
    "api_key_env": "QDRANT_API_KEY"
  }
}
```

**设备 B**（`config.json`）：
```jsonc
{
  "device": { "id": "cloud-pc" },
  "qdrant": {
    "mode": "external",
    "external_url": "https://your-cluster.cloud.qdrant.io",
    "api_key_env": "QDRANT_API_KEY"
  }
}
```

两者指向同一个 Qdrant 集群。每台设备有自己的 `device_id`。所有记忆流入相同的向量集合，对两个实例均可见。

---

## 记忆管理

本节描述完整的记忆生命周期——从摄入开始，经过分类、去重、访问追踪、晋升、衰减，到最终过期或永久保留。

### 记忆数据模型

BHGBrain 中存储的每条记忆都是一个 `MemoryRecord`，包含以下字段：

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | `string (UUID)` | 全局唯一标识符 |
| `namespace` | `string` | 作用域命名空间（如 `"global"`、`"project/alpha"`、`"user/kevin"`） |
| `collection` | `string` | 命名空间内的子分组（如 `"general"`、`"architecture"`、`"decisions"`） |
| `type` | `"episodic" \| "semantic" \| "procedural"` | 记忆类型（见记忆类型章节） |
| `category` | `string \| null` | 若该记忆附加到持久化策略类别，则为类别名称 |
| `content` | `string` | 记忆的完整内容（最多 100,000 字符） |
| `summary` | `string` | 自动生成的首行摘要（最多 120 字符） |
| `tags` | `string[]` | 自由格式标签（字母数字 + 连字符，最多 20 个，每个最多 100 字符）。既包含调用方提供的标签，也可能包含内容自动派生的标签——详见[自动标记](#自动标记)。 |
| `source` | `"cli" \| "api" \| "agent" \| "import" \| "distillation"` | 记忆的创建方式。`"distillation"` 仅由定时蒸馏任务写入（参见[记忆蒸馏](#记忆蒸馏)） |
| `checksum` | `string` | 规范化内容的 SHA-256 哈希（用于精确去重） |
| `embedding` | `number[]` | 向量嵌入（不存储在 SQLite 中，存在 Qdrant 里） |
| `importance` | `number (0–1)` | 重要性评分（默认 0.5） |
| `retention_tier` | `"T0" \| "T1" \| "T2" \| "T3"` | 管理 TTL 和清理行为的生命周期层级 |
| `expires_at` | `string (ISO 8601) \| null` | 过期时间戳（T0 为 null——永不过期） |
| `decay_eligible` | `boolean` | 记忆是否参与 TTL 清理（T0 为 false） |
| `review_due` | `string (ISO 8601) \| null` | T1 审查日期（设置为 created_at + 365 天，访问时重置） |
| `access_count` | `number` | 该记忆被检索的次数 |
| `last_accessed` | `string (ISO 8601)` | 最近一次检索的时间戳 |
| `last_operation` | `"ADD" \| "UPDATE" \| "DELETE" \| "NOOP"` | 最近一次应用的写操作 |
| `merged_from` | `string \| null` | 该记忆合并自的来源记忆 ID（去重 UPDATE 路径） |
| `derived_from` | `string[] \| null` | 该记忆蒸馏自的已归档 T2/T3 情景来源记忆 ID 列表。仅由蒸馏任务设置；普通写入始终为 `null`（参见[记忆蒸馏](#记忆蒸馏)） |
| `archived` | `boolean` | 该记忆是否已软归档（从搜索/召回中排除） |
| `vector_synced` | `boolean` | Qdrant 向量是否与 SQLite 状态同步 |
| `pinned` | `boolean` | 该记忆是否始终包含在 `memory://inject` 载荷中，受 `defaults.pin_limit_per_namespace` 限制；对 `search`/`recall` 没有影响 |
| `device_id` | `string \| null` | 创建此记忆的 BHGBrain 实例标识符（参见[多设备记忆](#多设备记忆)） |
| `created_at` | `string (ISO 8601)` | 创建时间戳 |
| `updated_at` | `string (ISO 8601)` | 最后更新时间戳 |
| `last_accessed` | `string (ISO 8601)` | 最后检索时间戳 |

#### SQLite Schema

`memories` 表具有全面的索引以支持高效过滤：

```sql
CREATE INDEX idx_memories_namespace   ON memories(namespace);
CREATE INDEX idx_memories_collection  ON memories(namespace, collection);
CREATE INDEX idx_memories_checksum    ON memories(namespace, checksum);
CREATE INDEX idx_memories_type        ON memories(namespace, type);
CREATE INDEX idx_memories_category    ON memories(category);
CREATE INDEX idx_memories_tier        ON memories(namespace, collection, retention_tier);
CREATE INDEX idx_memories_expiry      ON memories(decay_eligible, expires_at);
CREATE INDEX idx_memories_review_due  ON memories(retention_tier, review_due);
CREATE INDEX idx_memories_archived    ON memories(archived);
CREATE INDEX idx_memories_vector_sync ON memories(vector_synced);
CREATE INDEX idx_memories_pinned      ON memories(namespace, pinned);
```

#### Qdrant Payload 索引

每个 Qdrant 集合维护以下 payload 索引以支持高效的向量侧过滤：

- `namespace`（keyword）
- `type`（keyword）
- `retention_tier`（keyword）
- `decay_eligible`（boolean）
- `expires_at`（integer——以 Unix epoch 秒存储）
- `device_id`（keyword）

---

### 记忆类型

每条记忆被分类为三种语义类型之一。类型用于在召回和搜索中进行过滤，并影响摄入时分配的默认保留层级。

| 类型 | 含义 | 典型内容 | 默认层级 |
|---|---|---|---|
| `episodic` | 某一时间点发生的具体事件、观察或情况 | 会议结果、调试过程、任务上下文、某次 sprint 中发生的事 | `T2`（运营层） |
| `semantic` | 与特定时间无关的事实、概念或知识片段 | 系统工作原理、术语含义、配置值、数据模型 | `T2`（运营层） |
| `procedural` | 流程、工作流或操作指南 | 运维手册、部署步骤、编码规范、如何执行某项任务 | `T1`（机构层） |

**类型对层级分配的影响：**
- `source: agent` + `type: procedural` → 自动分配 `T1`（机构层）
- `source: agent` + `type: episodic` → 自动分配 `T2`（运营层）
- `source: cli`（任意类型）→ 自动分配 `T2`（运营层）
- `source: import` 且包含 T0 内容信号 → 无论类型均为 `T0`

如果未提供类型，管道默认为 `"semantic"`。

---

### 命名空间与集合

**命名空间**是顶层作用域标识符，用于隔离来自不同上下文、用户或项目的记忆。所有工具操作都需要命名空间（默认：`"global"`）。

- 命名空间格式：`^[a-zA-Z0-9/-]{1,200}$`——字母数字字符、连字符和正斜杠
- 示例：`"global"`、`"project/alpha"`、`"user/kevin"`、`"tenant/acme-corp"`
- 不同命名空间中的记忆在搜索时互不干扰
- 每个 namespace+collection 对映射到一个独立的 Qdrant 集合（命名为 `bhgbrain_{namespace}_{collection}`）

**集合**是命名空间内的子分组，允许你按主题或目的对记忆进行分区，而无需创建完全独立的命名空间。

- 集合格式：`^[a-zA-Z0-9-]{1,100}$`
- 示例：`"general"`、`"architecture"`、`"decisions"`、`"onboarding"`
- 集合在 SQLite 的 `collections` 表中追踪，其嵌入模型和维度在创建时锁定——同一集合中不能混用不同的嵌入模型
- 使用 `collections` MCP 工具来列出、创建或删除集合

**隔离保证：**
- SQLite 查询始终优先按 `namespace` 过滤
- Qdrant 搜索即使在针对特定集合时也包含 `namespace` payload 过滤器
- 删除集合会从 SQLite 和 Qdrant 中移除所有关联记忆

---

### 保留层级

每条记忆在摄入时都被分配一个**保留层级**，该层级管理其整个生命周期——存活时长、清理方式、去重严格程度以及是否会过期。

| 层级 | 标签 | 默认 TTL | 衰减资格 | 示例 |
|---|---|---|---|---|
| `T0` | **基础层** | 永不（永久） | 否 | 架构参考、法律要求、公司政策、合规要求、会计准则、ADR、安全运维手册 |
| `T1` | **机构层** | 最后访问后 365 天 | 是（带 review_due 追踪） | 软件设计决策、API 契约、部署运维手册、编码规范、供应商协议、程序性知识 |
| `T2` | **运营层** | 最后访问后 90 天 | 是 | 项目状态、sprint 决策、会议结果、技术调研、当前任务上下文 |
| `T3` | **临时层** | 最后访问后 30 天 | 是 | 工单、邮件摘要、日报、临时调试记录、短期任务笔记 |

**各层级的关键属性：**

- **T0**：`expires_at` 始终为 `null`。`decay_eligible` 始终为 `false`。T0 记忆无法被自动清理。T0 记忆的更新会在应用更新之前在 `memory_revisions` 表中创建版本快照（只追加历史）。T0 记忆在复合排名中永不衰减（`decay_per_day.T0` 默认为 `0`），使其在所有搜索模式下都保持持久的排名优势。

- **T1**：`review_due` 设置为 `created_at + 365 天`，每次访问时重置。接近 `expires_at` 的记忆在搜索结果中标记 `expiring_soon: true`。

- **T2**：大多数记忆的默认层级。90 天滑动窗口——每次访问都会重置 TTL 计时器。

- **T3**：最积极的层级。通过模式匹配识别的临时内容（工单、邮件、站会笔记）会自动分类到此层级。30 天滑动窗口。

**容量预算：**

| 层级 | 默认预算 | 说明 |
|---|---|---|
| T0 | 无限制 | 基础知识必须始终容纳 |
| T1 | 100,000 | 机构知识 |
| T2 | 200,000 | 运营记忆 |
| T3 | 200,000 | 临时记忆 |

当某层级预算超限时，健康端点报告 `degraded`，清理任务在下一周期中优先处理该层级。

---

### 层级生命周期——分配、晋升与滑动窗口

#### 层级分配

层级分配发生在写管道中，按以下优先顺序进行：

1. **调用方显式覆盖：** 如果 `remember` 工具传入了 `retention_tier`，则无条件使用该值。

2. **基于类别：** 如果记忆附加到某个类别（通过 `category` 字段），则始终为 `T0`。类别代表持久化策略槽，永不过期。

3. **来源 + 类型启发式规则：**
   - `source: agent` + `type: procedural` → `T1`
   - `source: agent` + `type: episodic` → `T2`
   - `source: cli` → `T2`

4. **临时信号的内容模式匹配（→ T3）：**
   - Jira/工单引用：`JIRA-1234`、`incident-456`、`case-789`
   - 邮件元数据：`From:`、`Subject:`、`fw:`、`re:`
   - 时间标记：`today`、`this week`、`by friday`、`standup`、`meeting minutes`、`action items`
   - 季度引用：`Q1 2026`、`Q3 2025`

5. **T0 关键词信号（→ 导入内容的 T0）：**
   如果 `source: import` 且内容或标签中包含以下任意词：
   `architecture`、`design decision`、`adr`、`rfc`、`contract`、`schema`、`legal`、`compliance`、`policy`、`standard`、`accounting`、`security`、`runbook`
   → 分配 `T0`。

6. **T0 关键词信号（→ 任意来源的 T0）：**
   对所有来源检查相同的 T0 关键词（先检查 T3 临时模式）。如果匹配到 T0 关键词且没有临时模式，则记忆为 `T0`。

7. **默认值：** `T2`——安全且宽容的默认选项。

```mermaid
flowchart TD
    START["Memory Ingested"] --> Q1{"Explicit<br/>retention_tier<br/>provided?"}
    Q1 -->|Yes| USE["Use provided tier"]
    Q1 -->|No| Q2{"Has category?"}
    Q2 -->|Yes| T0A["T0 — Foundational"]
    Q2 -->|No| Q3{"source:agent +<br/>type:procedural?"}
    Q3 -->|Yes| T1A["T1 — Institutional"]
    Q3 -->|No| Q4{"source:agent +<br/>type:episodic?"}
    Q4 -->|Yes| T2A["T2 — Operational"]
    Q4 -->|No| Q5{"Transient pattern<br/>match?<br/><i>JIRA-1234, From:, standup...</i>"}
    Q5 -->|Yes| T3A["T3 — Transient"]
    Q5 -->|No| Q6{"T0 keyword<br/>match?<br/><i>architecture, compliance...</i>"}
    Q6 -->|Yes| T0B["T0 — Foundational"]
    Q6 -->|No| T2B["T2 — Default"]

    classDef t0 fill:#dc3545,stroke:#a71d2a,color:#fff
    classDef t1 fill:#e8a838,stroke:#b8841c,color:#fff
    classDef t2 fill:#4a90d9,stroke:#2c5f8a,color:#fff
    classDef t3 fill:#6c757d,stroke:#495057,color:#fff
    classDef decision fill:#f0f4f8,stroke:#4a90d9,color:#333

    class T0A,T0B t0
    class T1A t1
    class T2A,T2B,USE t2
    class T3A t3
```

#### 分配时计算的层级元数据

```typescript
{
  retention_tier: "T2",               // 分配的层级
  expires_at: "2026-06-14T12:00:00Z", // created_at + TTL 天数
  decay_eligible: true,               // 仅 T0 为 false
  review_due: null                    // 仅 T1 设置此字段
}
```

对于 T1 记忆，`review_due` 设置为 `created_at + tier_ttl.T1`（默认 365 天），每次检索时重置。

#### 基于访问的自动晋升

当 `T2` 或 `T3` 层级的记忆达到访问阈值（`auto_promote_access_threshold`，默认 5）时，自动晋升一个层级：

- `T3` → `T2`
- `T2` → `T1`

自动晋升不能到达 `T0`。手动升级到 `T0` 可通过在后续 `remember` 调用中传入 `retention_tier: "T0"`（触发 UPDATE 路径）或通过 CLI 的 `bhgbrain tier set <id> T0` 实现。

晋升是**单向的**——自动降级永远不会发生。层级降级需要用户明确操作。

记忆晋升后，`expires_at` 会以当前时间戳作为滑动窗口锚点，根据新层级的 TTL 重新计算。

```mermaid
stateDiagram-v2
    [*] --> T3: New memory<br/>assigned T3

    T3: T3 — Transient<br/>TTL: 30 days
    T2: T2 — Operational<br/>TTL: 90 days
    T1: T1 — Institutional<br/>TTL: 365 days
    T0: T0 — Foundational<br/>TTL: ∞ (never)

    T3 --> T2: Auto-promote<br/>(5 accesses)
    T2 --> T1: Auto-promote<br/>(5 accesses)
    T1 --> T0: Manual only<br/>(explicit tier set)

    T3 --> Expired: TTL exceeded<br/>(no access in 30d)
    T2 --> Expired: TTL exceeded<br/>(no access in 90d)
    T1 --> Expired: TTL exceeded<br/>(no access in 365d)

    T3 --> T3: Access resets<br/>sliding window
    T2 --> T2: Access resets<br/>sliding window
    T1 --> T1: Access resets<br/>sliding window

    Expired --> Archive: archive_before_delete<br/>= true
    Expired --> Deleted: archive_before_delete<br/>= false
    Archive --> Deleted: Cleanup cycle

    [*] --> T2: Default assignment
    [*] --> T0: Category or<br/>explicit T0
    [*] --> T1: agent + procedural
```

#### 滑动窗口过期

当 `sliding_window_enabled: true`（默认值）时，每次通过 `recall`、`search` 或 `memory://inject` 成功检索都会重置 TTL 计时器：

```
new expires_at = max(current expires_at, now + tier_ttl)
```

这意味着被频繁使用的记忆永远不会过期，而从未被检索的记忆会在 TTL 到期后被清理。在最后时刻才被访问一次的记忆会从该访问时间起获得全新的 TTL 窗口。

访问追踪在每次搜索后以批处理方式执行（最多 5 秒延迟刷写），以避免在读路径上进行同步数据库写入。

---

### 去重

BHGBrain 通过两阶段去重管道防止存储重复或近似重复的内容。

```mermaid
flowchart TD
    A["Incoming Content"] --> B["Content Normalization<br/><i>strip controls, collapse blanks</i>"]
    B --> C{"Secret Detected?"}
    C -->|Yes| REJECT["❌ REJECT<br/>INVALID_INPUT"]
    C -->|No| D["SHA-256 Checksum"]
    D --> E{"Exact Match<br/>in namespace?"}
    E -->|Yes| NOOP1["🔄 NOOP<br/>Return existing ID"]
    E -->|No| F["Embed Content<br/><i>OpenAI text-embedding-3-small</i>"]
    F --> G["Semantic Dedup<br/>Top-10 similarity search"]
    G --> H{"Highest Cosine<br/>Similarity Score"}
    H -->|"score ≥ noop threshold"| NOOP2["🔄 NOOP<br/>Near-duplicate found"]
    H -->|"score ≥ update threshold"| UPD["✏️ UPDATE Path"]
    H -->|"score < update threshold"| WIN{"candidate_window:<br/>N corroborators ≥<br/>(update − margin)?"}
    WIN -->|"Yes (≥ corroboration_count)"| CORR["✏️ UPDATE Path<br/>(corroborated)"]
    WIN -->|"No"| ADD["➕ ADD Path"]

    UPD --> U1["Merge tags (union)"]
    CORR --> U1
    U1 --> U2["Replace content"]
    U2 --> U3["importance = max(old, new)"]
    U3 --> U4["SQLite UPDATE"]
    U4 --> U5["Qdrant Upsert"]

    ADD --> A1["Tier Assignment"]
    A1 --> A2["SQLite INSERT"]
    A2 --> A3["Qdrant Upsert"]

    classDef reject fill:#dc3545,stroke:#a71d2a,color:#fff
    classDef noop fill:#6c757d,stroke:#495057,color:#fff
    classDef update fill:#e8a838,stroke:#b8841c,color:#fff
    classDef add fill:#5ba85b,stroke:#3d7a3d,color:#fff
    classDef process fill:#4a90d9,stroke:#2c5f8a,color:#fff

    class REJECT reject
    class NOOP1,NOOP2 noop
    class UPD,CORR,U1,U2,U3,U4,U5 update
    class ADD,A1,A2,A3 add
    class A,B,C,D,E,F,G,H,WIN process
```

#### 第一阶段：精确去重（校验和）

在生成任何嵌入向量之前，先对规范化内容进行 SHA-256 哈希。如果同一命名空间中已存在具有相同校验和的记忆（且未被归档），则操作立即返回 `NOOP`，不进行任何 API 调用。

```
checksum = SHA-256(normalizeContent(content))
```

#### 第二阶段：语义去重（向量相似度）

如果没有找到精确匹配，则对内容进行嵌入，并从 Qdrant 中检索集合内最相似的前 10 条现有记忆。基于余弦相似度得分和记忆分配的层级，做出以下四种决策之一：

| 决策 | 条件 | 效果 |
|---|---|---|
| `NOOP` | 最接近候选的得分 ≥ noop 阈值 | 内容被视为重复；返回现有记忆的 ID 而不写入 |
| `DELETE` | 最接近候选的得分 ≥ update 阈值**且**内容明确使匹配项失效（例如"不再正确"、"更正："、"忘记那个"） | 删除现有记忆，候选内容作为新记忆存储，并通过 `merged_from` 引用被删除的记忆 |
| `DELETE`（可选启用） | 最接近候选的得分处于 update 区间内，上述短语启发式规则**未**触发，`pipeline.contradiction_detection.enabled` 为 `true`，且 LLM 蕴含检查将候选内容相对于匹配记忆分类为 `contradict` | 与上方短语触发的 `DELETE` 效果相同——删除现有记忆，候选内容作为新记忆存储，并通过 `merged_from` 引用被删除的记忆 |
| `UPDATE` | 最接近候选的得分 ≥ update 阈值 | 内容是对现有内容的更新；合并标签、更新内容和校验和，保留 ID |
| `UPDATE`（经佐证） | 最接近候选的得分 < update 阈值，**但**在最靠前的 `deduplication.candidate_window` 个候选窗口内（含最接近的那个），至少有 `deduplication.corroboration_count` 个候选的得分 ≥ `update 阈值 − deduplication.corroboration_margin` | 多条几乎相同的记忆各自独立地聚集在阈值附近；合并到得分最高的候选中，效果与直接 `UPDATE` 相同 |
| `ADD` | 最接近候选的得分 < update 阈值，且未发现可佐证的聚集 | 全新记忆；使用新 UUID 创建 |

上图展示的是 NOOP/UPDATE/ADD 路径；DELETE 是 UPDATE 路径的一个变体，当基于短语的失效启发式规则触发时，或者（可选启用，见下文）当 LLM 蕴含检查将 update 区间内的候选内容分类为与现有记忆矛盾时，都会走这条路径。NOOP 和 DELETE 始终只依据最接近的候选来判定——佐证机制永远不适用于它们（见下方"候选窗口与佐证"）。

**矛盾检测（可选启用，默认关闭）：** 上述短语启发式规则仅能识别明确表明自己是更正的候选内容（"不再正确"、"更正："等）。如果同一话题的候选内容在不使用这些短语的情况下产生冲突——例如存储中已有"我们使用 MySQL"，此时到达"我们已迁移到 Postgres"——就会悄悄落入 `UPDATE`，两条事实并存。将 `pipeline.contradiction_detection.enabled` 设为 `true` 可以弥补这一缺口：对于落在 update 区间内、且尚未触发短语启发式规则的候选内容，管道会发起一次 LLM 调用（复用 `pipeline.extraction_model` / `pipeline.extraction_model_env` 的凭据——无需单独配置模型或 API 密钥），将候选内容相对于匹配记忆分类为 `agree`、`refine` 或 `contradict`。只有 `contradict` 会改变行为，走向与短语启发式规则相同的删除并替换路径；`agree`/`refine` 都会落入现有的 `UPDATE` 合并逻辑，与当前行为完全一致。短语启发式规则始终优先检查，一旦匹配就会短路，不发起 LLM 调用，因此明确的更正仍然是免费且即时的。

| `pipeline.contradiction_detection.*` 字段 | 默认值 | 含义 |
|---|---|---|
| `enabled` | `false` | 为 update 区间内的写入开启 LLM 蕴含检查。默认关闭：在运维人员主动启用之前，行为零变化、延迟/成本零增加。 |
| `timeout_ms` | `5000` | 蕴含检查调用的上限。遇到超时、网络错误、非 2xx 响应，或无法解析/不在列表内的分类结果时，管道会优雅降级——效果与该次写入禁用此功能完全一致——并记录 `contradiction_check_degraded` 警告，而不是阻塞或拒绝写入。 |

**启用前需权衡的取舍：** 目前的缺口是一种假*阴性*（真实的矛盾未被检测到；两条记忆都会保留，后续明确的更正仍能修复它）。而 LLM 将 `refine` 误判为 `contradict` 则是假*阳性*，会悄悄删除一条仍然正确的记忆——由于删除并替换不会在修订历史中保留被删除记忆的内容，这种损失并非轻易可恢复。该检查采用保守的提示词设计（温度为 0，"不确定则不判为 contradict"），并因此默认关闭；启用时请充分考虑这一取舍。

**各层级的去重阈值：**

基础 `similarity_threshold`（默认 0.92）按层级调整，因为 T0/T1 记忆需要更严格的匹配（近似重复可能代表有意的版本控制），而 T3 则更积极：

| 层级 | NOOP 阈值 | UPDATE 阈值 |
|---|---|---|
| `T0` | 0.98 | max(base, 0.95) |
| `T1` | 0.98 | max(base, 0.95) |
| `T2` | 0.98 | base (0.92) |
| `T3` | 0.95 | max(base, 0.90) |

**候选窗口与佐证：**

Qdrant 相似度搜索已经获取了前 10 个候选，但分类器默认只检查最接近的那一个来做出 NOOP/DELETE/直接 UPDATE 决策。当最接近的候选低于 update 阈值时，管道会额外检查是否有其他多个候选各自独立地聚集在同一阈值附近——同一事实的多条近似复述应当合并为一条记忆，而不是每条都通过 ADD 产生一个新变体。具体来说：在最靠前的 `deduplication.candidate_window` 个候选中（默认 5，上限为 10——即已获取的上限），如果至少有 `deduplication.corroboration_count`（默认 2）个候选的得分 ≥ `update 阈值 − deduplication.corroboration_margin`（默认 0.03），则该次写入会对这些候选中得分最高的那个分类为 `UPDATE`，而不是 `ADD`。这只是单向升级：它可以把 `ADD` 变成 `UPDATE`，但永远不会改变 `NOOP` 或 `DELETE` 的判定，并且总是以得分最高的候选为目标（无需新的排序逻辑）。将 `deduplication.corroboration_enabled` 设为 `false` 可完全禁用此路径，恢复到扩展前仅单候选的分类方式；这与 `deduplication.enabled`（完全关闭语义去重）相互独立。当佐证路径被触发时，会记录一条结构化的 `corroborated_dedup` 警告日志（`targetId`、`topScore`、`corroborators`），便于运维人员监控其触发频率并调整边界值/数量阈值。

**UPDATE 合并行为：**
- 标签取并集（现有标签 ∪ 新标签）
- 内容替换为新版本
- 重要性设置为 `max(现有重要性, 新重要性)`
- 保留层级和过期时间根据新内容的分类结果重新计算

**回退行为：**
如果嵌入提供商不可用且 `pipeline.fallback_to_threshold_dedup: true`，管道会降级到无向量的去重路径，而不是让写入失败。精确校验和匹配仍会像第一阶段一样直接短路为 `NOOP`。对于其他情况，管道使用 SQLite 全文搜索在同一命名空间/集合内查找最接近的现有记忆，并用确定性的词汇重叠相似度（而非向量余弦得分）为其打分；达到或超过 `update` 阈值时，内容会合并到该记忆中（`UPDATE`，`vector_synced: false`），否则会作为新记忆仅写入 SQLite（`ADD`，`vector_synced: false`）。无论哪种情况，该记忆在 Qdrant 同步恢复之前都可用于全文搜索，但不可用于语义搜索，并且进入此路径会记录一条结构化的 `degraded_write` 警告。

---

### 自动标记

大多数写入操作都没有调用方提供的标签，这使得 `recall`/`search` 的 `tags` 过滤器和
全文搜索中标签匹配的 2× 权重无从发挥作用。当 `pipeline.auto_tag_enabled` 为 `true`
（默认值）时，写入管道会对每个候选项的规范化内容运行一个确定性、无依赖的提取器——
不调用 LLM，不访问网络——并将结果与任何调用方提供的标签合并。提取发生在去重分类
之前，因此永远不会改变写入被分类为 `ADD`/`UPDATE`/`DELETE`/`NOOP` 的结果。

**提取类别**（按优先级顺序排列——如果合并后的标签集合必须被裁剪，优先级更高的类别
会被优先保留）：

1. **代码形态标记** —— Markdown 行内代码片段（`` `useEffect` ``）以及
   camelCase/PascalCase/`snake_case`/点号标识符（`extractionEnabled`、
   `search.ranking.enabled`），设有 5 字符下限以减少偶然短匹配带来的噪音。
2. **文件路径** —— 以斜杠分隔、以已识别扩展名结尾的路径
   （`src/pipeline/index.ts`），加上一组封闭的裸文件名（`package.json`、
   `README.md`、`Dockerfile` 等），即使不带目录也能识别。
3. **仓库简写** —— 两段式 `owner/repo` 形态的斜杠标记，其末段不带已识别的扩展名
   （`bhgbrain/core`）；末段带有扩展名的标记会被归类为文件路径。
4. **@提及** —— `@handle` 形态的标记，前面不能紧跟单词字符，且排除电子邮件地址
   （`jsmith@example.com` 不会产生提及标签）。

**Slug 化：** 每个匹配到的标记都会被规范化，以便不加修改地满足 `TagSchema`
（`^[a-zA-Z0-9-]+$`，最多 100 字符）——转为小写，开头的 `@` 映射为 `at-` 前缀
（这样 `@jsmith` 会变为 `at-jsmith`，而不是与普通单词标签冲突），其余字符的连续序列
折叠为单个 `-`，去除首尾的 `-`，并截断至 100 字符。Slug 化后短于 2 字符的候选项会
被丢弃。示例：`src/pipeline/index.ts` → `src-pipeline-index-ts`、`bhgbrain/core` →
`bhgbrain-core`、`` `useEffect` `` → `useeffect`。

**合并与上限：** 自动派生的标签会去重，并与调用方提供的标签合并（"调用方标签 ∪
自动标签"，调用方标签始终排在前面），然后裁剪到现有的每条记忆 20 个标签的上限——
裁剪时始终先移除自动派生的标签，绝不会移除调用方提供的标签。在 `UPDATE` 时，自动
派生的标签会像其他任何候选标签一样并入现有的标签合并逻辑。

| 配置字段 | 默认值 | 含义 |
|---|---|---|
| `pipeline.auto_tag_enabled` | `true` | 总开关。`false` 会精确恢复此功能之前的行为：候选标签就是调用方提供的 `tags` 输入本身。 |
| `pipeline.auto_tag_max_per_memory` | `6` | 每条记忆自动派生标签数量的上限，在与调用方提供的标签合并之前应用。 |

无需模式或存储变更：自动派生的标签作为普通条目存储在 `tags` 数组中——相同的列、
相同的全文 2× 权重、相同的 `recall`/`search` `tags` 过滤器下推。`import` 和
`remember` 都通过同一条写入管道，因此两者都无需额外接线即可受益。

**已知的不精确性：** 基于模式的提取偶尔会将普通的大写散文或恰好呈
camelCase/PascalCase 形态的品牌名称标记为标签（例如 `GitHub` → `github`）——这被
视为确定性 v1 提取器固有的特性，而非语义理解；可使用 `tag` 工具的 `remove`
操作修正异常项，或设置 `pipeline.auto_tag_enabled: false` 以完全禁用提取。

---

### 内容溯源

`remember` 的 `origin`/`confidence` 字段用于记录*一条记忆的内容来自哪里*以及*应该
在多大程度上信任它*——这与 `embedding_model`（见[嵌入模型迁移](#嵌入模型迁移)）不
同：后者记录的是哪个嵌入模型生成了*向量*，而不是这条陈述来自哪里。

- **`origin`**（`{ session_id?, tool?, repo?, branch? }`，所有字段均为可选的自由
  文本字符串）标识产生该记忆的会话/工具/仓库/分支。如果调用方未提供任何内容，则
  为 `null`——这是常见情况，也是此字段引入之前所写记忆的固定情况。不会从 MCP
  传输层自动推导：不同客户端（Claude CLI、Codex、Gemini……）之间没有标准化的会
  话/工具身份，因此该字段仅由调用方提供。
- **`confidence`**（`number`，`[0, 1]`）表示应在多大程度上信任一条记忆的内容。当
  `remember` 调用省略该字段时，会按 `source` 从 `pipeline.default_confidence`
  取默认值（配置项，默认值为 `cli: 1.0, api: 1.0, agent: 0.7, import: 0.5`）——用
  户的明确陈述默认获得完全信任，而智能体的推断默认信任度更低。在去重
  `UPDATE` 时，`confidence` 通过 `max(现有值, 新值)` 合并（二次确认永远不会降低
  信任度，与 `importance` 采用相同策略）；`origin` 仅在传入调用提供了新值时才会
  被替换，否则保留现有的 `origin`。

这两个字段会出现在所有已经返回记忆记录的读取路径上——`recall`、`search`、
`memory://{id}`、`memory://list`——无需新增工具或资源。`remember` 调用示例：

```json
{
  "content": "The user said the deploy window is Tuesdays 2-4pm UTC.",
  "origin": { "session_id": "sess-abc123", "tool": "claude-code", "repo": "BHGBrain", "branch": "main" },
  "confidence": 1.0
}
```

| 配置字段 | 默认值 | 含义 |
|---|---|---|
| `pipeline.default_confidence.cli` | `1.0` | `source: "cli"` 写入省略时的默认 `confidence`。 |
| `pipeline.default_confidence.api` | `1.0` | `source: "api"` 写入省略时的默认 `confidence`。 |
| `pipeline.default_confidence.agent` | `0.7` | `source: "agent"` 写入省略时的默认 `confidence`。 |
| `pipeline.default_confidence.import` | `0.5` | `source: "import"` 写入省略时的默认 `confidence`。 |

---

### 内容规范化

在校验和计算、嵌入或存储之前，所有内容都经过规范化管道处理：

1. **控制字符剥离：** 移除 ASCII 控制字符（0x00–0x08、0x0B、0x0C、0x0E–0x1F、0x7F）。换行符（0x0A）和回车符（0x0D）保留。

2. **CRLF 规范化：** `\r\n` → `\n`

3. **行尾空白移除：** 剥离每行末尾的空格和制表符。

4. **多余空行折叠：** 三个或更多连续换行符折叠为两个。

5. **首尾空白裁剪：** 对整个字符串进行裁剪。

6. **密钥检测：** 在存储之前，内容会被检查常见凭据格式的模式：
   - `api_key=...`、`secret=...`、`token=...`、`password=...`
   - AWS 访问密钥 ID（`AKIA...`）
   - GitHub 个人访问令牌（`ghp_...`）
   - OpenAI API keys（`sk-...`）
   - PEM 私钥（`-----BEGIN ... PRIVATE KEY-----`）

   如果检测到密钥，写入操作将被**拒绝**并返回 `INVALID_INPUT`：
   > `Content appears to contain credentials or secrets. Memory rejected for safety.`

7. **摘要生成：** 提取规范化内容的第一行作为摘要（超过 120 字符则附加 `...` 截断）。摘要存储在 SQLite 中，用于轻量展示而无需获取完整内容。

---

### 重要性评分

每条记忆都有一个 `importance` 字段——0.0 到 1.0 之间的浮点数。

**默认值：** 如果调用方未提供，则为 `0.5`。

**使用方式：**
- 在去重 UPDATE 合并期间，重要性设置为 `max(现有值, 新值)`——重要性只会通过合并增加。
- 过期记忆候选（由整合阶段标记）必须满足 `importance < 0.5` 且无类别才有资格进入过期标记阶段。这保护了高重要性记忆不被标记为过期。
- 未来基于 LLM 的提取可能会根据内容分析来赋予重要性。

**设置重要性：**
在 `remember` 工具中显式传入 `importance`。值范围从 `0.0`（价值极低，应积极衰减）到 `1.0`（关键，应保留）。

```json
{
  "content": "Our HIPAA BAA requires all PHI to be encrypted at rest using AES-256",
  "type": "semantic",
  "tags": ["compliance", "hipaa", "security"],
  "importance": 0.9,
  "retention_tier": "T0"
}
```

---

### 类别——持久化策略槽

类别是一种特殊的存储机制，用于存放持久化的、始终注入的策略上下文。与普通记忆（通过语义搜索检索）不同，类别内容始终包含在 `memory://inject` 资源载荷中。

类别设计用于存储始终应出现在 AI 上下文窗口中的信息：公司价值观、架构原则、编码规范以及类似的常驻策略。

#### 类别槽

每个类别分配到四个命名槽之一：

| 槽位 | 用途 | 示例 |
|---|---|---|
| `company-values` | 核心原则、文化、品牌声音 | "我们优先考虑安全性而非速度"、"不要在日志中存储 PII" |
| `architecture` | 系统架构、组件拓扑、关键设计决策 | 服务图、API 契约、技术选型 |
| `coding-requirements` | 编码规范、约定、必需的模式 | "始终使用 async/await"、"使用 Zod 进行所有验证"、命名约定 |
| `custom` | 任何其他值得常驻上下文的内容 | 项目特定规则、消歧义指南、实体映射 |

#### 类别行为

- 类别**始终为 T0**——永不过期、永不衰减，无法被保留系统清理。
- 类别内容以全文存储在 SQLite 中（不嵌入到 Qdrant）。
- 在 `memory://inject` 载荷中，类别内容优先于普通记忆被插入。
- 类别支持版本控制——当你使用 `category set` 更新类别时，`revision` 计数器递增。
- 类别名称必须唯一。每个槽位可以有多个类别（例如，`"api-contracts"` 和 `"database-schema"` 都在 `"architecture"` 槽位中）。
- 类别内容最多可达 100,000 字符。

#### 管理类别

```json
// 列出所有类别
{ "action": "list" }

// 获取特定类别
{ "action": "get", "name": "api-contracts" }

// 创建或更新类别
{
  "action": "set",
  "name": "coding-standards",
  "slot": "coding-requirements",
  "content": "## Coding Standards\n\n- Use TypeScript strict mode\n- All functions must have JSDoc comments\n- Tests required for all public APIs"
}

// 删除类别
{ "action": "delete", "name": "coding-standards" }
```

---

### 衰减、清理与归档

#### 后台清理

服务器运行定时清理任务（默认：每天 UTC 凌晨 2:00，可通过 `retention.cleanup_schedule` 以 cron 表达式配置；可通过 `retention.scheduled_cleanup_enabled: false` 关闭）。它与手动的 `bhgbrain gc` 命令走完全相同的执行路径，因此定时运行与手动运行行为一致。

**清理阶段：**

1. **识别过期记忆：** 查询 SQLite 中所有满足 `decay_eligible = true` 且 `expires_at < now()` 的记忆。只有 `T2`/`T3` 有资格被直接归档并删除：
   - `T0` 始终被排除（T0 永远不具备衰减资格）。
   - `T1` 永远不会被直接删除。已过期或 `review_due` 已超期的 `T1` 记忆会在 GC 结果中作为**待审核候选项**列出，由操作者决定是晋升、重新保存还是手动删除——或者通过 MCP 使用 `review_list` 列出它们，并使用 `review` 工具（`action: "keep"` / `"archive"`；参见 [MCP 工具参考](#mcp-工具参考)）进行处置。

2. **删除前归档（若已启用）：** 对每条 `T2`/`T3` 候选记忆，将摘要记录写入 `memory_archive` 表，并记录一条独立的 `ARCHIVE` 审计事件：

   ```sql
   memory_archive {
     id            INTEGER (autoincrement)
     memory_id     TEXT    -- 原始记忆 UUID
     summary       TEXT    -- 记忆的摘要文本
     tier          TEXT    -- 删除时所在的层级
     namespace     TEXT    -- 所属命名空间
     created_at    TEXT    -- 原始创建时间戳
     expired_at    TEXT    -- 清理执行的时间
     access_count  INTEGER -- 生命周期内的总访问次数
     tags          TEXT    -- 标签的 JSON 数组
   }
   ```

   若某条记忆的归档失败，该记忆会被跳过、不予删除（启用归档时绝不在没有持久归档记录的情况下删除），本次运行会被报告为降级状态，而不是中止或抛出异常。

3. **从 Qdrant 删除：** 从各自的 Qdrant 集合中批量删除所有过期的点 ID。

4. **从 SQLite 删除：** 从 `memories` 和 `memories_fts` 表中移除过期行。

5. **审计日志：** 每次确认的删除都记录在 `audit_log` 表中，`operation: FORGET`，`client_id: "system"`。归档、晋升、T0 修订和归档恢复各自拥有独立的操作代码（`ARCHIVE`、`PROMOTE`、`REVISE`、`RESTORE`），不再混入通用的 `ADD`/`UPDATE`/`FORGET` 记录——每个生命周期转换事件的 `details` 列都携带一份 JSON 载荷 `{memory_id, prior_tier, new_tier, actor, timestamp, action}`。

6. **压缩（由阈值驱动，而非逐条删除触发）：** 对本次运行涉及删除的每个命名空间/集合，一旦已删除向量占比超过 `retention.compaction_deleted_threshold`，本次运行会通过 `optimizers_config.deleted_threshold` 促使 Qdrant 的分段优化器回收空间。

7. **历史表清理：** 将 `audit_log`（按时间戳保留最新的 `retention.audit_log_max_entries` 行）和 `memory_revisions`（按每条记忆保留修订号最高的 `retention.revisions_per_memory_max` 条）裁剪到各自配置的上限——这两张只追加写入的表若不清理会无限增长。任一上限设为 `null` 即可禁用对应的清理。干跑模式下完全跳过此步骤。清理数量会在 GC 结果中以 `audit_pruned`/`revisions_pruned` 字段体现，并记录在 `retention_gc` 事件中。

8. **刷写：** 所有删除完成后，SQLite 原子性刷写到磁盘。

9. **健康信号：** 若归档或删除步骤中途失败，本次运行的结果会被持久化，并在 `health://status` 中显示为降级的 `retention` 组件，直到下一次干净的 GC 运行为止。

无论是手动还是定时的 GC 运行，都不会向调用方抛出异常：意外故障会被捕获，进行中的生命周期锁始终会被释放，运行结果会以 `degraded: true` 的形式报告，并保留已完成的工作。

#### T0 版本历史

当 T0（基础层）记忆通过 `remember` 工具更新（触发 UPDATE 去重路径）时，在应用更新之前，旧内容会被快照到 `memory_revisions` 表：

```sql
memory_revisions {
  id         INTEGER (autoincrement)
  memory_id  TEXT    -- T0 记忆的 UUID
  revision   INTEGER -- 递增的版本号
  content    TEXT    -- 完整的旧内容
  updated_at TEXT    -- 更新发生的时间
  updated_by TEXT    -- 执行更新的 client_id
}
```

只有 T0 记忆有版本历史。Qdrant 中的向量嵌入始终反映当前内容。

可以通过 `revisions_list` 工具或 `memory://{id}/revisions` 资源读取版本历史，按最新优先排列。`revisions`（`action: "revert"`）会将记忆内容恢复到所选的历史版本——重新生成嵌入、重新写入向量存储，并将回退操作本身作为一条新的历史记录追加（而非覆盖历史）——同时记录一条携带来源版本号的 `REVISE` 审计事件。参见[MCP 工具参考](#mcp-工具参考)和[MCP 资源](#mcp-资源)。

#### 过期标记（整合阶段）

`bhgbrain gc --consolidate` 命令（或 `RetentionService.runConsolidation()`）执行一个辅助阶段，将记忆标记为**过期**候选：

- 在 `retention.decay_after_days`（默认 180）天内未被访问的任何记忆都被标记为过期候选。
- 只有 `importance < 0.5` 且无类别的记忆才有资格。
- 过期记忆不会立即删除；它们成为下一次 GC 清理周期的候选。

#### 归档搜索与恢复

已删除的记忆（当 `archive_before_delete: true` 时）可以通过 CLI 检查和恢复：

```bash
bhgbrain archive list                 # 列出最近归档的记忆
bhgbrain archive search <query>       # 按文本搜索归档摘要
bhgbrain archive restore <memory_id>  # 恢复已归档的记忆
```

**恢复语义：** 恢复的记忆从归档摘要文本重新创建为一条**新的**记忆（沿用其原始层级）。原始内容（如果比摘要更长）无法恢复——归档仅存储 120 字符的摘要。恢复的记忆获得全新的时间戳和新 UUID，并在 Qdrant 中重新嵌入。CLI 的 `archive restore` 在恢复后还会删除该归档记录行。

MCP 客户端也有对应的路径：`search` 工具的 `include_archived` 参数可按摘要/标签词条匹配找到已归档的记忆——查询中每个以空白分隔的词条都必须独立匹配保留的摘要或标签（标记为 `archived: true`，从不记录访问），而 `review` 工具的 `restore` 动作可根据归档记录重新创建一条活跃记忆——标记为 `restored-from-archive`，且归档记录行会被**保留**（这与 CLI 路径不同），以便其来源始终可追溯。参见 [MCP 工具参考](#mcp-工具参考)。

---

### 记忆蒸馏

<a id="记忆蒸馏"></a>

一项定时的"睡眠"任务，将相关且仍处于活跃状态的 `T2`/`T3` `episodic`（情景）记忆
簇合并为一条持久的 `T1` `semantic`（语义）记忆——例如"通过 GitHub Actions 部署"、
"CI 切换到了 Actions"、"Actions runner 固定为 node20" 这五条独立记忆，会变成一条
记忆："我们通过 GitHub Actions 部署。"**默认关闭**
（`retention.distillation.enabled: false`）——这是 BHGBrain 中唯一会发起出站 LLM
调用的功能，且归档来源会不可逆地丢失其完整内容，因此需要主动开启。

**启用方法：**

1. 在 `config.json` 中设置 `retention.distillation.enabled: true`。
2. 配置提取 API 密钥：`pipeline.extraction_model_env`（默认为
   `BHGBRAIN_EXTRACTION_API_KEY`）必须指向一个已设置的环境变量——无需引入新的
   环境变量；蒸馏复用的正是为 `pipeline.extraction_enabled` 和 `search.rerank`
   已记录的同一密钥。

**工作原理（每次定时运行，或执行 `bhgbrain distill` 时）：**

1. **聚类：** 对每个存在 `T2`/`T3` `episodic` 记忆的命名空间/集合，从 Qdrant
   取出其向量，并使用贪心并查集，将余弦相似度 `≥
   retention.distillation.similarity_threshold`（默认 `0.85`）的记忆合并为
   连通分量。小于 `min_cluster_size`（默认 `3`）的簇不予处理；大于
   `max_cluster_size`（默认 `20`）的簇会被拆分为若干同等大小的块。每次运行
   最多处理 `max_clusters_per_run`（默认 `10`）个簇——优先处理最大的。
2. **蒸馏：** 对每个符合条件的簇，将其成员内容（从最旧到最新）通过一次
   聊天补全调用发送给配置的 `pipeline.extraction_model`，要求其生成一条
   合并后的事实。若来源存在冲突，提示词会要求模型优先采用最近更新的来源——
   这只是一种缓解手段，而非基于蕴含关系的矛盾检测。当未配置 API 密钥或 LLM
   调用失败时，该簇会被**跳过**（绝不会导致任务硬失败）；跳过情况会按原因
   计数（`no_key` / `llm_error`）。
3. **写入：** 合并后的事实会通过与其他所有记忆相同的 `remember` 写入流水线
   写入——校验和去重、嵌入、审计日志——并带有 `source: "distillation"`、
   `type: "semantic"`、`retention_tier: "T1"`，以及设置为该簇来源记忆 ID 的
   `derived_from`。若某个簇在此前蒸馏之后重新形成，会**更新**（通过正常的
   去重路径）此前的蒸馏记忆，而不是产生重复记录。
4. **归档来源：** 只有在确认蒸馏出的记忆已持久写入之后，才会通过与 GC 相同的
   `memory_archive` 路径归档并删除该簇的来源记忆，并记录一条专属的
   `DISTILL` 审计条目（`action: "distill"`），同时引用新记忆的 ID 与被归档
   来源的 ID。若在成功写入蒸馏记忆之后，归档/删除步骤失败，该写入**不会**
   被回滚——来源记忆保持活跃，本次运行会被标记为降级状态（仍处于活跃状态
   的来源是安全的：后续运行可能重新将其聚类，且去重路径会执行更新而非
   产生重复）。

```bash
bhgbrain distill                      # 运行蒸馏
bhgbrain distill --dry-run            # 显示候选簇（ID + 摘要），不调用 LLM 也不写入/归档任何内容
```

`health://status` 的 `retention.distillation` 字段会报告 `last_run_at`、
`last_run_degraded`，以及累计的 `distilled_total`/`skipped_total` 计数，
`bhgbrain_distill_*` 计数器/直方图遵循与 `bhgbrain_gc_*` 相同的命名约定
（参见[健康状态与指标](#健康状态与指标)）。

---

### 到期前警告

即将过期（在 `retention.pre_expiry_warning_days` 天内，默认 7 天）的记忆在搜索结果中被标记：

```json
{
  "id": "...",
  "content": "...",
  "retention_tier": "T2",
  "expires_at": "2026-03-22T12:00:00Z",
  "expiring_soon": true
}
```

`expiring_soon` 标志出现在：
- `recall` 结果
- `search` 结果
- `memory://inject` 资源载荷

这允许 AI 智能体注意到即将过期的记忆，并决定是否晋升它们（通过以显式的 `retention_tier: "T1"` 或 `"T0"` 重新保存）。

---

### 资源限制与容量预算

BHGBrain 监控容量并通过健康系统呈现警告：

| 限制 | 配置键 | 默认值 | 超出时的行为 |
|---|---|---|---|
| 最大总记忆数 | `retention.max_memories` | 500,000 | 健康检查报告 `degraded`；清理任务优先处理 |
| 最大数据库大小 | `retention.max_db_size_gb` | 2 GB | 健康检查报告 `degraded`（监控但不强制执行） |
| 警告阈值 | `retention.warn_at_percent` | 80% | 当 `count > max_memories * 0.8` 时健康检查报告 `degraded` |
| T1 预算 | `retention.tier_budgets.T1` | 100,000 | 健康检查报告 `over_capacity: true`；保留组件降级 |
| T2 预算 | `retention.tier_budgets.T2` | 200,000 | 同上 |
| T3 预算 | `retention.tier_budgets.T3` | 200,000 | 同上 |

T0 没有容量预算。基础知识必须始终被保留。

健康端点的 `retention.over_capacity` 字段在任何配置的预算超出时为 `true`。`retention.counts_by_tier` 对象显示每个层级的当前数量，你可以与配置的预算进行比较。

---

## 搜索

BHGBrain 支持三种搜索模式，可以独立使用或组合使用。

### 语义搜索

语义搜索使用 OpenAI 嵌入和 Qdrant 向量相似度（余弦距离）来查找与查询概念上相似的记忆——即使它们使用不同的词语。

**工作原理：**
1. 使用与存储记忆相同的模型（`text-embedding-3-small`，1536 维）对查询字符串进行嵌入。
2. 在目标集合中查询 Qdrant 的最近邻。
3. Qdrant 应用 payload 过滤器以排除过期记忆：仅返回满足 `decay_eligible = false`（T0/T1）或 `expires_at > now()` 的记忆。
4. 结果按余弦相似度得分排序（0.0–1.0，越高越相似）。
5. 更新每条返回记忆的访问元数据（access_count++、last_accessed、滑动窗口过期重置）。

**适用场景：** 概念性查询、关于某事工作原理的问题、检索架构决策但不知道确切关键词时。

**要求：** 需要嵌入提供商正常运行。如果 OpenAI 不可达，返回 `EMBEDDING_UNAVAILABLE` 错误。

```json
// 通过 search 工具进行语义搜索
{
  "query": "how does authentication work",
  "mode": "semantic",
  "namespace": "global",
  "limit": 10
}
```

---

### 全文搜索

全文搜索使用真正的 SQLite FTS5 索引来查找包含特定词语或短语的记忆，具备英文词干提取（stemming）和 BM25 相关性排名。

**工作原理：**
1. 将查询拆分为小写词语。
2. 每个词语作为字面短语与 FTS5 虚拟表 `memories_fts`（`content`/`summary`/`tags` 列，`porter unicode61` 分词器）匹配，词语之间以 `AND` 连接——每个词语都必须匹配，且词语中嵌入的 FTS5 语法（`NEAR`、`*`、括号、`AND`/`OR`、列过滤器）会被当作惰性字面文本处理，而不会被解析为操作符。
3. `porter` 分词器同时对索引和查询进行词干提取，因此查询词语可以匹配同一单词的其他变形形式（例如 "runs" 匹配 "running"；"deploy" 匹配 "deployed"）——不仅仅是精确子串。
4. 结果通过 `bm25()` 排名，`summary` 和 `tags` 中的匹配权重是 `content` 匹配的 2 倍（沿用 FTS5 之前基于词频的权重）。
5. 已归档记忆被排除（FTS 表与主记忆表保持同步——已归档行从 FTS 中移除）。
6. 更新返回结果的访问元数据。

**回退：** 如果正在运行的 SQLite 版本未编译 `fts5` 模块（通过启动时的能力探测验证，而非假定），全文搜索会回退到旧版 `LIKE '%term%'` 匹配器，使用手写的词频排名，而不是报错。这一过程是可见的，而非静默的：`health://status` 的 `sqlite` 组件会携带一条 `message`，并在启动时记录一次 `fts5_unavailable` 警告。参见[健康端点](#健康端点)。

**适用场景：** 精确关键词搜索、搜索特定标识符（记忆 ID、项目名称、系统名称）、知道确切术语时。

**要求：** 即使嵌入提供商不可用也能工作（全文搜索不需要 Qdrant）。

```json
// 通过 search 工具进行全文搜索
{
  "query": "JIRA-1234 authentication",
  "mode": "fulltext",
  "namespace": "global",
  "limit": 10
}
```

---

### 混合搜索

```mermaid
flowchart TD
    Q["Search Query"] --> P1 & P2

    subgraph Semantic["Semantic Search"]
        P1["Embed Query<br/><i>OpenAI API</i>"] --> QD["Qdrant<br/>Vector Search"]
        QD --> SR["Ranked Results<br/><i>by cosine similarity</i>"]
    end

    subgraph Fulltext["Fulltext Search"]
        P2["Tokenize Query"] --> FTS["SQLite FTS5<br/>MATCH + porter stemming"]
        FTS --> FR["Ranked Results<br/><i>by BM25</i>"]
    end

    SR --> RRF["RRF Fusion<br/><i>semantic: 0.7 / fulltext: 0.3</i>"]
    FR --> RRF
    RRF --> RANK["Composite Ranking<br/><i>relevance x importance/access/decay prior</i>"]
    RANK --> TOP["Return Top N Results"]
    TOP --> TRACK["Update Access Tracking<br/><i>count++, sliding window reset</i>"]

    classDef search fill:#4a90d9,stroke:#2c5f8a,color:#fff
    classDef fusion fill:#8b5cf6,stroke:#6d3fc4,color:#fff
    classDef result fill:#5ba85b,stroke:#3d7a3d,color:#fff

    class P1,QD,SR,P2,FTS,FR search
    class RRF,RANK fusion
    class TOP,TRACK result
```

混合搜索使用**互惠排名融合（Reciprocal Rank Fusion，RRF）**结合语义和全文搜索结果——这是一种基于排名的融合算法，对两种检索系统之间的得分尺度差异具有鲁棒性。

**工作原理：**
1. 语义搜索和全文搜索独立运行（尽可能并行）。
2. 每种方法最多检索 `limit * 2` 个候选。
3. RRF 融合合并排名列表：

   ```
   RRF_score(item) = (semantic_weight / (K + semantic_rank))
                   + (fulltext_weight  / (K + fulltext_rank))
   ```
   
   其中 `K = 60`（标准 RRF 常数），`semantic_weight = 0.7`，`fulltext_weight = 0.3`（可通过 `search.hybrid_weights` 配置）。

4. 仅出现在一个列表中的条目从另一个列表获得 `0` 贡献。
5. 合并后的列表按 RRF 得分降序排序。
6. **复合排名**（详见下文）应用于每种模式的结果，包括这个 RRF 得分，并按复合得分重新排序。
7. 返回前 `limit` 条结果。

**优雅降级：** 如果嵌入提供商不可用，混合搜索会静默回退到仅全文搜索结果，而不是报错。

**适用场景：** 大多数查询的默认选择——混合搜索提供最佳召回率，因为即使关键词不匹配也可能通过语义匹配返回记忆，或者即使嵌入略有偏差也可能通过全文匹配返回。

```json
// 混合搜索（默认模式）
{
  "query": "authentication JWT expiry",
  "mode": "hybrid",
  "namespace": "global",
  "limit": 10
}
```

---

### 复合排名

每种搜索模式（`semantic`、`fulltext`、`hybrid`）都按复合得分而不仅仅是相关性对结果排序。相关性（余弦相似度、FTS 排名或 RRF 得分，取决于模式）乘以一个**先验值**，该先验值由每条记忆已经携带的信号——`importance`、`access_count` 以及最近更新的时间——共同决定，因此被多次确认有用、标记为重要或最近编辑过的记忆会超过同等相关但已过时的相似记忆。

```
final_score = relevance x (w_base + w_importance x importance + w_access x log1p(access_count) / log1p(access_norm))
                        x exp(-decay_per_day[tier] x age_days)
```

- `w_base` 固定为 `1.0`，不可配置。
- `age_days` 从 `updated_at` 开始计算，因此 `UPDATE` 会重置记忆的有效年龄——刚编辑过的记忆会重新变"新"。
- `T0` 记忆默认 `decay_per_day` 为 `0`，因此永不衰减，使基础知识获得持久优势（这取代了旧的固定 `+0.1` T0 加权）。
- 访问频率通过对数阻尼（`log1p`）处理，使得少量额外访问无法主导排序结果，并通过 `access_norm`（默认 `50`）归一化，使访问项与重要性项保持相当的量级。

**配置**（`config.json` 中的 `search.ranking`，参见[配置](#配置)）：

| 字段 | 默认值 | 含义 |
|---|---|---|
| `enabled` | `true` | 设为 `false` 可完全禁用复合排名，恢复纯相关性排序。 |
| `w_importance` | `0.3` | 应用于记忆 `importance`（0–1）的权重。 |
| `w_access` | `0.2` | 应用于对数阻尼后访问次数的权重。 |
| `access_norm` | `50` | 归一化访问次数项；值越大，达到同等加权所需的访问次数越多。 |
| `decay_per_day.T0` / `T1` / `T2` / `T3` | `0` / `0.002` / `0.008` / `0.02` | 应用于 `age_days` 的各层级指数衰减率。`T2` 的默认值给出约 87 天的半衰期，与其 90 天 TTL 相吻合。 |

**复合排名*不*影响的内容：** 每条结果上原始的 `semantic_score` 和 `fulltext_score` 字段，以及 `recall` 的 `min_score` 阈值所作用的字段（`semantic_score`）——参见 [Recall 与 Search 的区别](#recall-与-search-的区别)。复合排名改变的是结果的*排序*，绝不会改变哪些记忆能通过 `min_score` 关卡。

---

### 重排序

`recall` 支持一个可选阶段，在 `min_score` 过滤和截断到 `limit` 之前，用 LLM 相关性判断对候选池重新打分。上文的复合排名和 MMR 都完全依据查询嵌入来决定排序——这是一个粗略的代理，能可靠地把候选范围收窄到一个合理的前 20，但经常把这前 20 的顺序排错。重排序为每次 `recall` 多付出一次 LLM 调用，把查询和每个候选项的*文本*放在一起判断，代价是额外的延迟。

**默认禁用。** 标准安装永远不会发起这次额外调用——在设置 `search.rerank.enabled: true` 之前，`recall` 与此前完全一致，逐字节不变。

**排名流水线顺序：** 相关性 → 复合先验 → MMR 多样性重排序 → **重排序**（仅 `recall`）→ `min_score` 过滤和截断到 `limit`。

**工作原理：**
1. 启用后，`recall` 会将其获取的候选池扩大到至少 `search.rerank.candidate_pool`。
2. 排名靠前的 `candidate_pool` 个候选项（按重排序前的分数）与查询文本一起，通过一次批量调用发送给配置的 LLM。
3. LLM 为每个候选项返回一个 `[0, 1]` 范围的相关性判断。每个成功打分的候选项的 `score` 会被替换为限幅后的判断值（其原始值同时作为 `rerank_score` 暴露在结果中），整个列表按新的 `score` 重新排序。
4. 响应中遗漏的候选项，或无法解析的候选项，会保留其重排序前的分数，而不会被丢弃。
5. 之后 `min_score` 和 `limit` 的应用方式与之前完全相同——`min_score` 是针对 `semantic_score` 校准的，重排序从不改动它，因此无论是否运行了重排序，过滤和结果归属都不受影响。

**失败总是优雅降级：** 提供方错误、超时或格式错误的响应都会降级为重排序前的顺序——`recall` 绝不会因重排序失败而失败。这种降级可通过 `search_rerank_degraded` 指标计数器和结构化的 `rerank_degraded` 警告日志观察到。

**仅限于 `recall`：** 在此版本中，`search` 以及 `memory://inject`/`memory://inject/{hint}` 不受 `search.rerank` 配置影响。

**配置**（`config.json` 中的 `search.rerank`，参见[配置](#配置)）：

| 字段 | 默认值 | 含义 |
|---|---|---|
| `enabled` | `false` | 设为 `true` 以为 `recall` 启用重排序阶段。 |
| `provider` | `"openai"` | 重排序提供方。目前唯一支持的值。 |
| `candidate_pool` | `20` | 每次调用发送给 LLM 的 recall 已排名候选项数量，`1`-`50`。 |
| `model` | `"gpt-4o-mini"` | 用于打分的 chat-completions 模型。 |
| `model_env` | `"BHGBRAIN_RERANK_API_KEY"` | 持有 API key 的环境变量名称。**不会**回退到 `OPENAI_API_KEY`——参见[环境变量](#环境变量)。 |
| `timeout_ms` | `3000` | 请求超时时间；超时和其他任何失败一样会降级为重排序前的顺序。 |

**独立于提取流水线：** 重排序解析自己的 `search.rerank.model`/`model_env`，绝不会读取 `pipeline.extraction_model`/`extraction_model_env`——无论 `pipeline.extraction_enabled` 是否设置，它都能正常工作。

---

### MMR 多样性重排序

`recall` 和 `search`（在 `semantic` 和 `hybrid` 模式下）在复合排名之后应用了进一步的重排序步骤：**最大边际相关性（Maximal Marginal Relevance，MMR）**。仅靠复合排名，返回的 top-K 结果仍可能被多条近似重复的记忆占据——例如两条余弦相似度为 0.85 的事实，都能挺过写入时的去重（该机制仅合并 ≥ 0.92 的相似项），并双双排在前列。MMR 用可配置比例的最高相关性换取多样性，使返回的结果页面把名额留给*不同*的事实，而不是重复的事实。

**排名流水线顺序：** 相关性（余弦相似度 / FTS 排名 / RRF）→ 复合先验（重要性/访问/衰减）→ **MMR 多样性重排序** → 下游的 `min_score` / 类型 / 标签过滤以及截断到调用方的 `limit`。

**工作原理：**
1. `recall`/`search` 会获取一个比 `limit` 更大的候选池，以确保有真正的多样化空间。
2. 每个候选项的复合得分会在获取到的候选池内进行 min-max 归一化，这样无论池中的分数是余弦尺度（语义模式）还是 RRF 尺度（混合模式，通常比余弦尺度小两个数量级），`lambda` 的含义都保持一致。
3. 从得分最高的候选项开始，MMR 贪婪地选择使 `lambda * 归一化相关性 - (1 - lambda) * 与已选项的最大相似度` 最大化的下一个候选项，其中相似度是指与每个已选且携带向量的候选项之间的余弦相似度。
4. 这是对**整个候选池的重排序，而不是截断**——重排序前获取到的每个候选项之后依然存在，只是顺序被调整。`min_score`、类型/标签过滤以及截断到 `limit` 都在下游执行，机制不受影响，因此 `min_score` 阈值绝不会因为 MMR 先运行过而导致返回结果不足。
5. 没有向量的候选项（例如混合模式下仅通过全文匹配命中的结果）永远不会被惩罚，也不会惩罚其他候选项——它们贡献的相似度为 `0`。

**全文模式不受影响：** `mode: 'fulltext'` 没有可供多样化比较的向量，因此无论 `search.mmr.enabled` 为何值，MMR 都不会运行。

**配置**（`config.json` 中的 `search.mmr`，参见[配置](#配置)）：

| 字段 | 默认值 | 含义 |
|---|---|---|
| `enabled` | `true` | 设为 `false` 可完全禁用 MMR，精确恢复纯复合相关性排序。 |
| `lambda` | `0.7` | 相关性与多样性之间的权衡，取值 `0`–`1`。接近 `1` 时近似纯复合相关性排序；接近 `0` 时更倾向于候选项之间的差异性而非相关性。 |
| `candidate_pool_multiplier` | `3` | 当 MMR 可用时，将从存储中获取的候选池扩大到 `limit * candidate_pool_multiplier`，从而在调用方的 `limit` 之外提供真正的多样化空间。 |
| `candidate_pool_cap` | `50` | 无论 `limit * candidate_pool_multiplier` 结果如何，扩大后的候选池大小的上限。 |

**与 `memory://inject/{hint}` 的近似重复抑制并不相同：** 该资源模板（参见 [MCP 资源参考](#mcp-资源)）已经拥有自己独立的近似重复机制——一种硬阈值丢弃规则（复用 `deduplication.similarity_threshold`，默认值 `0.92`），而不是 MMR 那种连续的相关性/多样性权衡。二者刻意保持独立：`search.mmr` 配置对 `memory://inject/{hint}` 没有任何影响，反之亦然。

---

### 多查询扩展

`recall` 和 `search`（在 `semantic` 和 `hybrid` 模式下）会对查询的多种表示形式进行嵌入和搜索，而不仅仅是字面字符串。像"我们怎么部署"这样的口语化查询，其嵌入可能与表述为"部署通过 `docker-compose up -d` 运行"的记忆相距甚远，以至于余弦相似度落在 `min_score` 之下——尽管这条记忆明明回答了这个问题。多查询扩展扩大了单次调用所搜索的候选池，使这样的记忆仍能浮现出来。

**排名流水线顺序：** 查询扩展（变体嵌入/搜索 + 合并）→ 相关性（余弦相似度 / FTS 排名 / RRF）→ 复合先验 → MMR 多样性重排序 → 下游的 `min_score` / 类型 / 标签过滤以及截断到调用方的 `limit`。查询扩展只改变哪些候选项进入流水线；之后的每个阶段在机制上都不受影响。

**两个可独立开关的阶段：**

1. **去停用词变体（默认开启，无需模型）。** 除原始查询外，还会嵌入并搜索一个确定性变体——去除一小组固定的英文停用词后的查询（例如 "how do we deploy" → "deploy"），前提是该变体与原始查询不同且非空。全是停用词的查询（"is it"）或本身就只含实词的查询（"deploy production"）不会产生额外变体。两次嵌入都通过一次批量的 `embedBatch` 调用完成，因此这一阶段只多耗费一次额外的 Qdrant 往返，而不是额外的嵌入 API 调用。
2. **LLM 改写 / HyDE（默认关闭，依赖模型）。** 当 `search.query_expansion.llm_paraphrase.enabled` 为 `true` 且能解析出 API key（来自 `pipeline.extraction_model_env`，未设置时回退到 `OPENAI_API_KEY`）时，会发起一次对话补全调用，生成 1-3 个额外变体——可以是查询的改写版本（`mode: "paraphrase"`，默认），也可以是一段假设性答案文本、改为嵌入该文本（`mode: "hyde"`）。HyDE 可能提升召回率，但也有可能把嵌入拉向查询中从未提及的幻觉细节（工具名、数字等），因此它是可选项而非默认项。任何失败——缺少 key、非 2xx 响应、超时——都会静默降级为第一阶段的变体；搜索调用绝不会因为改写生成失败而失败。

**合并方式：** 每个被搜索变体返回的候选项按记忆 id 合并，同一 id 保留**最高**分（而不是求和或平均——被两个变体同时匹配到的记忆不会相对于仅被其最佳变体匹配到的记忆被夸大），随后截断到调用方的 `limit`，再继续后续的评分/排名。这意味着结果上的 `semantic_score` 现在表示"所有被搜索变体中的最高分"，而不再是"针对字面查询的分数"——这是该字段含义上的变化，尽管其数值范围以及相对于 `min_score`/复合排名的校准都保持不变。

**不应用于全文搜索：** 独立的 `mode: "fulltext"` 以及 hybrid 模式的全文检索分支，始终只搜索唯一的原始查询字符串——FTS5/BM25 索引（参见[全文搜索](#全文搜索)）会对每个词语进行词干提取，这消除了查询扩展所针对的大部分词形变化差距，但它不会去除停用词，因此纯停用词查询在全文检索分支中仍然不会返回任何结果。

**配置**（`config.json` 中的 `search.query_expansion`，参见[配置](#配置)）：

| 字段 | 默认值 | 含义 |
|---|---|---|
| `enabled` | `true` | 整个功能的总开关。设为 `false` 可精确恢复扩展之前的成本配置（每次查询一次嵌入）。 |
| `max_variants` | `2` | 搜索的变体总数上限（原始 + 去停用词 + LLM），与 `llm_paraphrase.variant_count` 相互独立。超出上限的变体会被丢弃，而不是排队等待。 |
| `keyword_stripped` | `true` | 启用第一阶段（确定性、无需模型的变体）。 |
| `llm_paraphrase.enabled` | `false` | 启用第二阶段。需要能解析出 API key，否则 LLM 扩展会被静默跳过（仅在启动时记录一次日志，不会针对每次调用记录）。 |
| `llm_paraphrase.mode` | `"paraphrase"` | `"paraphrase"` 改写查询；`"hyde"` 生成一段假设性答案文本用于嵌入。 |
| `llm_paraphrase.variant_count` | `2` | 每次调用请求多少个改写/HyDE 变体（1-3）。 |
| `llm_paraphrase.timeout_ms` | `3000` | 对话补全请求的超时时间；超时视为失败，降级为第一阶段。 |

---

### Recall 与 Search 的区别

BHGBrain 提供两种具有不同语义的记忆检索工具：

| 方面 | `recall` | `search` |
|---|---|---|
| **主要用途** | 检索与当前上下文最相关的记忆 | 探索和调查记忆库 |
| **搜索模式** | 始终为语义（向量相似度） | 可配置：`semantic`、`fulltext` 或 `hybrid`（默认） |
| **结果数量** | 1–20（默认 5） | 1–50（默认 10） |
| **得分过滤** | 应用 `min_score` 过滤（默认 0.6） | 无得分过滤 |
| **类型过滤** | 可选的 `type` 过滤（`episodic`/`semantic`/`procedural`） | 无类型过滤 |
| **标签过滤** | 可选的 `tags` 过滤（任意匹配标签） | 无标签过滤 |
| **命名空间** | 必需（默认 `global`） | 必需（默认 `global`） |
| **集合** | 可选——省略则搜索所有集合 | 可选 |
| **访问追踪** | 是——每次 recall 都更新 access_count 和滑动窗口 | 是——行为相同 |
| **预期调用方** | 执行任务时的 AI 智能体 | 进行调查的人类或管理智能体 |

**recall 中的得分过滤：**
`min_score` 参数（默认 0.6）作为质量关卡——它作用于 `semantic_score` 字段（余弦相似度），而不是复合排名后的 `score`，因为 `recall` 运行在语义模式下——只有余弦相似度 ≥ 0.6 的记忆才会被返回。这防止了不相关的结果。你可以降低 `min_score` 以获取更多结果，但会牺牲精确性。

```json
// Recall 示例——语义搜索，按类型和标签过滤
{
  "query": "authentication architecture decisions",
  "namespace": "global",
  "type": "semantic",
  "tags": ["auth", "architecture"],
  "limit": 5,
  "min_score": 0.6
}
```

---

### 过滤

`recall` 和 `search` 都支持命名空间和集合作用域，以及时间范围过滤（`after`/`before`）。`recall` 还额外支持类型和标签过滤。

**命名空间过滤：** 始终应用。所有搜索都限定在单个命名空间内。不支持跨命名空间搜索。

**集合过滤：** 可选。如果省略：
- 在语义搜索中，搜索 Qdrant 集合 `bhgbrain_{namespace}_general`（命名空间的默认集合）。
- 在全文搜索中，搜索命名空间内的所有记忆，不限集合。

**类型过滤（仅 `recall`）：** 传入 `"type": "episodic"` | `"semantic"` | `"procedural"` 以将结果限制为单一记忆类型。过滤条件被下推到存储层（语义路径上是 Qdrant 负载过滤器，全文路径上是 SQL 谓词），因此 `limit` 计算的是匹配的记忆数量，而不是在过滤生效前被不匹配的候选项消耗掉。检索后仍会运行一次防御性复查，稳态下应为空操作；一旦它移除了存储层已返回的结果，`recall_zero_after_filter` 计数器就会递增，使过滤饥饿问题保持可观测。

**标签过滤（仅 `recall`）：** 传入 `"tags": ["auth", "security"]` 以将结果限制为具有至少一个指定标签的记忆（任意匹配）。与类型过滤一样，这也被下推到存储层，而不是仅在检索后应用。

**时间范围过滤（`recall` 和 `search`）：** 传入 `after` 和/或 `before`（ISO 8601 时间戳），将结果限制为 `created_at` 落在所请求窗口内的记忆——两个边界都是含边界的，任一都可省略以表示开放端。边界比较的是 `created_at`（记忆首次被记录的时间），而非 `updated_at`（后者驱动复合排名中另一个独立的近因衰减信号）。与类型/标签一样，该过滤条件被下推到存储层，使 `limit` 计算窗口内的匹配数量。格式错误的时间戳或 `after` 晚于 `before` 会在查询任何存储层之前被拒绝。

---

### 得分阈值与复合排名

**`min_score`（仅 recall）：** 0 到 1 之间的最低余弦相似度得分，专门作用于 `semantic_score` 字段——而非复合排名后的 `score`——因为 `recall` 固定使用语义模式，且 `min_score` 的默认值是针对余弦相似度范围校准的，而非混合 RRF 得分或复合先验值。低于此阈值的记忆从 `recall` 结果中排除。默认：0.6。

**过期记忆排除：** Qdrant 的向量搜索过滤器排除满足 `decay_eligible = true AND expires_at < now()` 的记忆。T0/T1 记忆（decay_eligible = false）永远不会被向量侧过滤器排除。在 SQLite 侧，生命周期服务对从向量库返回的任何记忆重新检查过期状态。

**复合排名（所有模式）：** `score` 是相关性乘以由重要性、访问和时效性构成的先验值——参见上方[复合排名](#复合排名)。T0（基础层）记忆默认永不衰减，确保架构上重要的内容随着时间推移仍能持久保持良好排名。

---

## 备份与恢复

```mermaid
sequenceDiagram
    participant C as Caller
    participant S as BHGBrain Server
    participant DB as SQLite
    participant FS as Filesystem

    rect rgb(230, 245, 230)
        Note over C,FS: CREATE BACKUP
        C->>S: backup create
        S->>DB: VACUUM INTO a scratch export file
        S->>FS: Stream-hash the export (bounded memory)
        S->>S: Build JSON header<br/>(version, count, checksum, header_checksum)
        S->>FS: Stream header + export into a unique temp file,<br/>fsync, rename into place (backups/)
        FS-->>S: Success
        S->>S: Prune backups over count/age bounds
        S-->>C: path, size, memory_count
    end

    rect rgb(230, 235, 250)
        Note over C,FS: RESTORE BACKUP
        C->>S: backup restore (path)
        S->>S: Acquire cross-process restore lock
        S->>FS: Read .bhgb file; verify header_checksum + body checksum
        alt Checksum or version invalid
            S-->>C: ❌ INVALID_INPUT (live database untouched)
        else Checksum valid
            S->>FS: Write candidate to a scratch file;<br/>open it, run integrity_check + schema/count checks
            alt Candidate fails validation
                S-->>C: ❌ live database untouched
            else Candidate valid
                S->>DB: Checkpoint + close live connection
                S->>FS: Rename live db aside (pre-restore-*),<br/>rename candidate into place
                S->>DB: Reopen; re-verify record count
                alt Activation or post-activation check fails
                    S->>FS: Rename pre-restore image back; reopen
                    S-->>C: ❌ prior database restored and active
                else Activation succeeds
                    S->>S: Reconcile vectors: stream drift + surplus scan,<br/>prune vector-only orphans
                    S-->>C: memory_count, metadata_activated: true, vector_reconciliation
                end
            end
        end
    end
```

### 创建备份

```json
{ "action": "create" }
```

或通过 CLI：
```bash
bhgbrain backup create
```

备份捕获整个 SQLite 数据库（所有记忆、类别、集合、审计日志、版本历史和归档记录），作为单个 `.bhgb` 文件保存在数据目录的 `backups/` 子目录中。创建过程会以流式方式对导出内容进行哈希计算和磁盘写入——无论数据库大小如何，峰值内存都限定在一个较小的固定数量的数据块内，而不是一次性将整个导出内容保存在内存中。

**备份文件格式：**
```
[4 字节：头部长度（UInt32LE）]
[头部字节：JSON 头部]
[剩余字节：SQLite 数据库导出]
```

JSON 头部（格式版本 2）包含：
```json
{
  "version": 2,
  "memory_count": 1234,
  "checksum": "<db 数据的 sha256>",
  "created_at": "2026-03-15T12:00:00Z",
  "embedding_model": "text-embedding-3-small",
  "embedding_dimensions": 1536,
  "header_checksum": "<上述规范字段的 sha256>"
}
```

`header_checksum` 对头部自身的字段进行认证（因此在恢复过程将其用于任何破坏性用途之前，被篡改的 `memory_count`/`checksum`/嵌入字段会被拒绝），并与正文校验和一并验证。版本 1 的备份（没有 `header_checksum`）仍可通过兼容性解析器读取，该解析器绝不会将未经认证的字段用于任何破坏性用途；任何其他版本都会在恢复触及活动数据库之前以 `INVALID_INPUT` 被拒绝。

**备份中不包含的内容：**
- Qdrant 向量数据**不**包含在内。从备份恢复后，向量会根据漂移进行协调（见下文），而不是打包进档案中——这使得备份更小、更便于携带。

**备份完整性：** 正文的 SHA-256 校验和以及头部自身的 `header_checksum` 都会在任何头部字段被用于破坏性用途之前得到验证。文件损坏或被截断，或其头部被独立于正文篡改，都会导致恢复在触及活动数据库之前以 `INVALID_INPUT` 失败。

**持久性提交：** 备份文件（以及恢复的数据库镜像）会被写入具有严格 `0600` 权限的唯一临时文件，执行 `fsync`，然后重命名到最终位置；在文件系统支持的情况下，所在目录也会执行 `fsync`——进程或主机在备份创建报告成功后崩溃，绝不会在最终路径留下不完整的文件，中断的写入也绝不会覆盖另一个写入者仍在进行中的临时文件。

**备份元数据**追踪在 SQLite 的 `backup_metadata` 表中，以便 `backup list` 可以返回历史备份信息。

**备份文件保留策略：** 每次 `backup create` 成功后，会清理超出配置数量或年龄的备份（文件与元数据行一并清理）。通过 `config.json` 中的 `backup.retention` 进行配置：

```json
{
  "backup": {
    "retention": {
      "max_count": 30,
      "max_age_days": 90
    }
  }
}
```

任一限制单独满足即可触发清理该备份；将某个限制设为 `null` 可禁用它（两者都设为 `null` 会完全禁用保留策略——不建议这样做，因为备份存储会因此无限增长，并与数据库大小成正比）。文件删除失败的备份会保留在元数据中，以便下一轮重试，而不会失去对它的追踪。超出限制且文件已经不存在的备份，其过期元数据行会被清理，并与真正的删除操作分开标记。`backup list` 还会标记（`missing: true`）任何文件已消失但元数据行尚未清理的备份，而不是将其呈现为可恢复的备份。

### 列出备份

```json
{ "action": "list" }
```

返回：
```json
{
  "backups": [
    {
      "path": "/home/user/.bhgbrain/backups/2026-03-15T12-00-00-000Z.bhgb",
      "size_bytes": 2048576,
      "memory_count": 1234,
      "created_at": "2026-03-15T12:00:00Z",
      "missing": false
    }
  ]
}
```

### 从备份恢复

恢复是一项运维操作。在默认的 `security.expose_admin_tools: false` 下，请从命令行执行：

```bash
bhgbrain backup restore /home/user/.bhgbrain/backups/2026-03-15T12-00-00-000Z.bhgb
```

当设置了 `security.expose_admin_tools: true` 时，MCP 和 REST 调用方也可以通过
以下参数调用 `backup`：

```json
{
  "action": "restore",
  "path": "/home/user/.bhgbrain/backups/2026-03-15T12-00-00-000Z.bhgb"
}
```

**路径限制：** 通过 MCP 和 REST 调用时（当设置了 `security.expose_admin_tools: true`），
`path` 仅接受服务器备份目录（`<data_dir>/backups`）内的常规文件——可以是
`backup list` 中的纯文件名，也可以是 `backup create` 返回的完整路径。解析到该目录
之外的路径（包括通过 `..` 或符号链接）或非普通文件，都会在未打开文件的情况下被拒绝
并返回 `INVALID_INPUT`（`"Backup path must be inside the backups directory"`），
且无论该外部路径是否存在，拒绝信息都完全相同。备份目录内不存在的文件会报告
`Backup file not found`。CLI（`bhgbrain backup restore <path>`）不受此限制：
它可以从任何可读路径恢复，因此运维人员可以恢复从其他地方复制来的备份。

**恢复过程：**
1. 获取跨进程恢复锁（见下文），并验证文件存在、格式版本受支持，且头部与正文的校验和均匹配。
2. 将候选数据库写入临时文件，并在*触及活动数据库之前*对其进行验证：打开它、运行 `PRAGMA integrity_check`、确认 schema 可读，并确认其记录数量与头部的 `memory_count` 一致。任何一项检查失败的候选文件都会使活动数据库完全不受影响。
3. 对活动连接执行 checkpoint 并关闭，将活动数据库文件*挪至一旁*，改名为一个唯一的恢复前路径（而非原地覆盖），将验证通过的候选文件改名到位，然后重新打开。
4. 重新验证重新打开的数据库的记录数量。如果激活或此激活后检查失败，恢复前的镜像会被改名回原位并重新打开——恢复始终会留下一个可用、处于活动状态且已重新打开的数据库，绝不会留下一半替换或损坏的数据库。
5. 根据实际漂移和纯向量剩余项（见下文）协调向量，并返回 `{ memory_count: <count>, metadata_activated: true, vector_reconciliation: {...} }`。

**恢复是实时的：** 恢复的数据库立即生效。无需重启服务器。响应包含 `metadata_activated: true` 以确认这一点。

**回滚保证：** 报告的恢复失败——无论是来自激活前验证、活动/候选文件交换，还是激活后记录数量检查——都始终会使先前的数据库保持可恢复且已重新打开的状态，绝不会留下缺失、写了一半或悄然出错的数据库。错误消息会明确说明先前的数据库是否已被恢复（`"...the prior database was restored and is active"`）还是从未被触及（`"...before any change to the active database"`）。

**跨进程互斥：** 一个独占锁文件（`<data_dir>/.restore.lock`）在整个恢复过程中被持有，每一次 SQLite 写操作（无论在本进程还是另一进程中）都会检查它——来自另一个 CLI 调用或服务器进程的重叠恢复，或与活动恢复竞争的普通写操作，都会以可重试的 `CONFLICT`（`"Backup restore is already active for this data directory"` 或 `"Storage lifecycle operation in progress: restore (held by another process)"`）明确失败，而不会写入即将被改名或替换的数据库镜像。

**向量协调仅针对实际漂移，具有边界限制，且是双向的。** 恢复不会无条件清空并重新嵌入整个语料库：它会以流式方式遍历每个受管理的 Qdrant 集合一次（绝不会将整个集合缓冲到内存中），并将每个点的校验和与恢复的 SQLite 行进行比较，只将新增或内容发生变化的记忆标记为需要重新嵌入。它还会识别**纯向量剩余项**——在恢复的 SQLite 镜像中完全没有对应行的 Qdrant 点，这些点是备份早于它们创建时遗留下来的——并以有边界的批次删除它们，且仅限于本设备自身的点（或早于设备标记功能的旧有数据点），以确保另一台设备合法的跨设备搜索回退永远不会被触及。删除失败的剩余项会作为可重试的孤立工作保留下来，并使 `vector_reconciliation` 保持降级状态，而不是被错误地报告为健康，从而确保它永远不会作为一个永不过期的载荷回退出现在 `recall` 中。当自备份创建以来嵌入模型/维度发生了变化时，恢复会转而执行完整重建；当 Qdrant 的现有状态根本无法*读取*时（一次瞬时故障，而非模型变更），会保守地重新嵌入整个语料库而不清空任何内容，并将其报告为独立的 `inspection-failed` 原因，而不是被错误地归类为模型变更。如果恢复的镜像在所有校验和都匹配的情况下仍将记忆标记为 `vector_synced = 0`（备份所携带的过期标记），恢复会在报告之前先针对 Qdrant 校验这些行：已确认的向量直接翻转标记而无需重新嵌入，只有真正的剩余部分才会交给有边界的后台任务。恢复响应中的 `unsynced_vectors` 始终反映 SQLite 实际持有的未同步行数，绝不会少报。一旦此项检查完成，恢复锁即被释放——如果没有任何漂移、没有剩余项未清理、且校验没有留下过期标记，`vector_reconciliation.state` 会立即变为 `"reconciled"`；如果漂移或缺失子集的重新嵌入在调用已经返回之后，在一个有边界的后台任务（每轮有超时和批次上限，并带有自动重试）中继续进行，或者仍有未清理的剩余项作为可重试的工作，则为 `"reconciling"`。可轮询 `health://status`（`components.vector_reconciliation`）以观察其完成情况。

---

## 健康状态与指标

### 健康端点

HTTP 健康检查分为三部分，让廉价、高频的存活探针、有边界的就绪检查、以及完整的认证诊断
快照各自具有恰当的成本与访问控制模型（bound-qdrant-http-runtime）：

```bash
GET /health/live   # 无需认证，无依赖 I/O —— 用于重启/存活决策
GET /health/ready   # 无需认证，带缓存的依赖检查 —— 未就绪时返回 503
GET /health          # 需认证，完整诊断快照
# 或通过 CLI（完整诊断快照，等同于 GET /health）：
bhgbrain health
```

- **`GET /health/live`** —— `{ "status": "ok", "uptime_seconds": 86400 }`。同步执行，
  不涉及任何依赖（连 SQLite 都不涉及），因此在任何探测频率下都保持廉价。始终返回
  `200`。用于编排器的重启决策（Docker 镜像自身的 `HEALTHCHECK` 探测的正是它 —— 参见
  [Docker](#docker)）。
- **`GET /health/ready`** —— 只检查请求无法离开的两个依赖：SQLite（本地
  `SELECT 1`）和 Qdrant（有边界、带缓存的向量查询探针 —— 见下文）。返回
  `{ "ready": true|false, "components": { "sqlite": {...}, "qdrant": {...} } }`，就绪
  时为 `200`，任一依赖不健康时为 `503`。与 `/health/live` 不同，该端点注册在限流之
  *后*，且 Qdrant 探针本身带缓存，因此一连串未认证的就绪轮询不会转化为一连串新的
  Qdrant 请求。
- **`GET /health`** —— 完整诊断快照（embedding、retention、调度器、断路器、各层计数
  等），现在要求与其他路由相同的 Bearer 认证。与 `/health/ready` 共享同一个带缓存的
  Qdrant 探针。

返回 `GET /health` 的 `HealthSnapshot`：

```json
{
  "status": "healthy",
  "components": {
    "sqlite": { "status": "healthy" },
    "qdrant": { "status": "healthy" },
    "embedding": { "status": "healthy" },
    "vector_reconciliation": {
      "status": "healthy",
      "state": "reconciled",
      "unsynced_vectors": 0,
      "drift_cause": null,
      "qdrant_points_total": 1234,
      "sqlite_memory_count": 1234,
      "checked_at": "2026-03-01T00:00:00.000Z"
    },
    "retention": { "status": "healthy" },
    "capacity": {
      "status": "healthy",
      "db_size_bytes": 8388608,
      "db_size_limit_bytes": 2147483648,
      "db_size_percent": 0.4,
      "memory_count": 1234,
      "memory_count_limit": 500000,
      "memory_count_percent": 0.2
    },
    "schedulers": { "status": "healthy" },
    "bootstrap_hydration": { "status": "healthy" }
  },
  "memory_count": 1234,
  "db_size_bytes": 8388608,
  "uptime_seconds": 86400,
  "retention": {
    "counts_by_tier": {
      "T0": 42,
      "T1": 310,
      "T2": 882,
      "T3": 0
    },
    "expiring_soon": 5,
    "archived_count": 128,
    "unsynced_vectors": 0,
    "over_capacity": false,
    "cleanup_lag_seconds": 120
  }
}
```

当最近一次 GC 运行（定时或手动）报告部分失败（某个归档或删除步骤失败）时，`components.retention` 也会变为 `"degraded"`（附带说明信息），与层级容量压力无关。下一次干净的 GC 运行会将其恢复为 `"healthy"`。

`components.capacity` 会将 `retention.max_db_size_gb`/`retention.max_memories`（硬性上限）以及 `retention.warn_at_percent`（预警阈值，默认 80%）与存储当前的字节大小和记忆数量进行比对——一旦任意一项越过预警百分比，状态即变为 `"degraded"`，并在消息中区分"接近"上限与真正"已达到"上限，让运维人员在写入受影响之前就能提前获知。无论是否降级，都会始终报告 `db_size_percent`/`memory_count_percent`。

`components.vector_reconciliation.state` 取值之一：`"reconciled"`（健康——SQLite 与向量存储一致）、`"reconciling"`（一次恢复或有边界的后台重新嵌入正在进行）、`"pending"`（SQLite 元数据需要向量，且当前没有任何流程在对齐——自动重试已耗尽，或需要运行一次修复）、或 `"surplus_suspected"`（向量存储报告的受管点数量明显多于 SQLite 具有权威记录的记忆数——很可能是中断的删除操作留下的孤立/仅向量存在的点）。`drift_cause`（非 `null` 时）用于区分 `"reconciling"`/`"pending"` 降级的*具体原因*：`"full-rebuild"`（自上次恢复以来嵌入模型/维度发生了变化）、`"inspection-failed"`（上次恢复期间 Qdrant 读取瞬时失败，出于保守考虑被当作需要重新嵌入处理——**并非**模型变更），或 `"partial-drift"`（普通的内容校验和不匹配）。该值会持久保存，超出发现它的那次恢复调用的生命周期，因此在对齐完成之前，后续的 `/health` 轮询仍能看到它。`qdrant_points_total`/`sqlite_memory_count`/`checked_at` 报告的是用于检测 `"surplus_suspected"` 的缓存双向计数比较（任务 3.2）——缓存 60 秒（这是对所有 Qdrant 集合的扫描，而非廉价的本地读取），因此可能比实时写入滞后长达该时长；若该计算本次瞬时失败，相关字段会被直接省略，而不会导致整个响应失败。

当运行中的 SQLite 编译版本没有 `fts5` 模块时，`components.sqlite` 仍保持 `"healthy"`，但会附带一条 `message`：全文搜索此时运行的是旧版基于 `LIKE` 的匹配器（参见[全文搜索](#全文搜索)），而不是 FTS5/BM25 索引。启动时也会记录一次相应日志（`event: "fts5_unavailable"`）。

当有任意 Qdrant 集合在本设备的 bootstrap hydration 状态中被持久记录为 `"failed"` 时，`components.bootstrap_hydration` 会变为 `"degraded"`（并在 `message` 中指出受影响的集合）——即某次向量到 SQLite 的 hydration 过程对该集合遇到了错误（一次瞬时的网络/Qdrant 故障，而非单点数据问题），且尚未重试成功。一旦之后的某次 hydration（下一次进程启动，或 `bhgbrain repair --from-qdrant`）成功 hydrate 该集合，状态就会恢复为 `"healthy"`。参见[修复与恢复](#修复与恢复)。

**整体状态逻辑：**
- `unhealthy`——如果 SQLite 或 Qdrant 不健康
- `degraded`——如果嵌入已降级/不健康，或保留系统已降级（超容量或向量未同步），或容量越过预警阈值，或向量对齐处于 `reconciling`/`pending`/`surplus_suspected`，或某个调度器失败或未激活，或某个 bootstrap hydration 集合已降级（hydration 失败，等待重试）
- `healthy`——所有组件均健康

**组件状态：**

| 组件 | 健康条件 | 降级条件 | 不健康条件 |
|---|---|---|---|
| `sqlite` | `SELECT 1` 成功 | — | 查询抛出异常 |
| `qdrant` | 有限范围的只读向量查询成功（空结果或尚未创建的集合也视为健康） | — | 向量查询本身失败，即使服务器可达 |
| `embedding` | 嵌入 API 调用成功 | 缺少凭据或无法访问 | — |
| `retention` | 所有预算在限制内，无未同步向量 | 预算超出或未同步向量 > 0 | — |
| `capacity` | 数据库大小与记忆数量均低于其配置上限的 `warn_at_percent` | 任一项越过 `warn_at_percent`，或达到其硬性上限 | — |
| `vector_reconciliation` | SQLite 与 Qdrant 一致（无未同步元数据，无可疑盈余） | 正在对齐、待处理、或存在可疑的向量盈余 | — |
| `schedulers` | 每个已配置的定时任务（清理、蒸馏）以及向量 payload 刷新均已激活且无记录失败 | 某个已配置任务上次运行失败，或未激活 | — |
| `bootstrap_hydration` | 每个已发现的 Qdrant 集合都已 hydrate（或尚不存在任何集合） | 至少一个集合 hydration 失败，正等待重试 | — |

**HTTP 状态码（`GET /health`）：**
- `200`——对于 `healthy` 和 `degraded`
- `503`——对于 `unhealthy`

（`GET /health/ready` 使用自己的 `ready`/`503` 映射 —— 见上文 —— 与 `GET /health` 的
`healthy`/`degraded`/`unhealthy` 状态字段相互独立。）

嵌入健康状态缓存 30 秒，以避免每次探针对 OpenAI 发起 API 调用。Qdrant 健康探针（由
`/health` 与 `/health/ready` 共用）出于同样的原因缓存 5 秒，并使用自己独立的短客户端
超时（`qdrant.health_timeout_ms`，默认 3000），而不是请求路径 Qdrant 调用所用的更长
的 `qdrant.operation_timeout_ms` —— 卡住的 Qdrant 能快速使健康状态降级，调用方无需
等待完整的操作期限。参见[完整配置参考](#完整配置参考)。

### 依赖超时、有边界的扇出与断路器覆盖

服务器发出的每一次 Qdrant 操作 —— 写入、读取、清理/压缩、快照创建、集合
scroll/列出/删除 —— 都受 `qdrant.operation_timeout_ms` 约束（默认 10000，基于客户端
的 `AbortController`），并统一经过共享的 Qdrant 断路器（`resilience.circuit_breaker`），
因此被黑洞化的 Qdrant 端点会在每条代码路径上快速失败，而不只是部分路径。健康探针刻意
使用独立的客户端与超时（`qdrant.health_timeout_ms`），且从不触碰断路器（见上文）。

未指定 `collection` 的 `recall`/`search` 调用会在命名空间内的每个集合上扇出。这一扇出
受 `qdrant.fanout` 约束：`max_collections`（默认 25）限制一次调用最多面向多少个集合
—— 超出部分会被确定性地截断 —— `concurrency`（默认 5）限制其中有多少并发执行（以固
定大小的批次进行），`per_target_limit`（默认 50）则在真正扇出（目标数大于一）时限制
每个目标自身的 `limit` —— 显式指定 `collection` 的搜索始终使用调用方完整、不受限制的
`limit`。截断情况通过 `bhgbrain_qdrant_fanout_width` 仪表和
`bhgbrain_qdrant_fanout_truncated_total` 计数器（参见[指标](#指标)）以及一条
`qdrant_fanout_truncated` 日志行暴露，而不会出现在 `search`/`recall` 响应体本身中。

### Outbound AI Request Policy

每一个兼容 OpenAI 的功能——嵌入（OpenAI 提供商；Azure 保留其自身派生的按资源端点）、
多候选提取、可选的重排序、LLM 摘要、多查询扩展的 LLM 改写/HyDE 阶段、矛盾检测，以及
定时蒸馏——都通过同一个共享请求边界发出其聊天/嵌入请求，而不是各功能各自独立构造
`fetch` 调用。该边界提供：

- **共享的基础 URL**（`llm.base_url`，默认 `https://api.openai.com/v1`）：将其指向一个
  经过校验的、兼容 OpenAI 的网关，即可一次性将上述所有功能路由过去。各功能自身的模型
  名称、凭据和超时设置（`pipeline.extraction_timeout_ms`、`search.rerank.timeout_ms`
  等）不受影响——只有端点和重试策略是共享的。
- **可选的共享 Entra 认证**（`llm.auth`，默认 `"api-key"`）：设为
  `"entra"` 时，每个聊天功能都改用托管标识的 Microsoft Entra 令牌（每个
  请求尝试前获取、过期前刷新）针对 `llm.base_url` 认证，而不再使用各自
  的 API key——见 [Azure Entra ID（托管标识）](#azure-entra-id托管标识)。
- **覆盖整个响应过程的超时**，而不仅是初始连接：所配置的超时会在接收响应头、读取响应
  体、JSON 解析以及该功能自身的响应校验期间持续生效。一个返回成功响应头之后却在响应体
  中途卡住的提供商，仍会在超时到达时中止——如果该功能受断路器保护，这会被记为一次
  断路器失败，而不是静默的成功。
- **统一的 HTTP/网络故障分类**：`429` 和 `408` 始终可重试；`500`/`502`/`503`/`504`
  可重试（其他 5xx 状态码以及任何其他 4xx 状态码都被视为永久性故障——重试无法修复
  错误的凭据或格式错误的载荷）；网络错误和超时可重试。`429`/`5xx` 响应中有效的
  `Retry-After` 头会将下一次尝试的延迟提升到至少该值，并受 `llm.retry.max_backoff_ms`
  上限约束。
- **带上限和抖动的重试**（`llm.retry.max_attempts`/`backoff_ms`/`max_backoff_ms`，默认
  `3`/`200`/`2000`）：一次逻辑调用的整个重试循环——包括每一次内部尝试——最多只记录一次
  断路器结果，因此第二次尝试就成功的瞬时故障绝不会触发一个健康提供商本不会触发的断路器。
  嵌入请求使用自己等价的 `embedding.retry` 策略（同样包含 `max_backoff_ms`）而不是
  `llm.retry`，因为嵌入本身已经有自己的批量拆分需求（`max_batch_inputs`）。
- **在信任任何提供商输出之前先做响应校验**：每一次嵌入请求（无论 OpenAI 还是 Azure，
  均按 `embedding.max_batch_inputs` 分块）都会校验返回的数组中恰好包含与请求输入数量
  相同的向量数，且每个向量都与配置的 `embedding.dimensions` 一致，然后才会按输入顺序
  重新组装结果——过短或格式错误的批次会使整次调用失败，而不是悄悄地将向量与错误的
  记忆关联起来。

语义搜索会保留嵌入提供商原始的、已分类的错误（其代码以及是否可重试），而不是总用一个
通用信息替换它；混合搜索退化为纯全文检索的路径也会记录并度量同样的分类信息，并连同
`fulltext_only` 回退一起上报，使运维人员在两种模式下都能区分瞬时限流与永久性认证失败。

### MCP over HTTP 为无状态

HTTP 传输以无协议会话的方式提供 MCP（本版本中的重大变更）。每个 `POST /mcp` 请求
—— 无论是 `initialize`、`tools/call` 还是其他任何请求 —— 都会获得一个全新的内存态
MCP 服务器和一个无状态的 SDK 传输实例，并被独立应答。服务器不颁发、不要求任何
`Mcp-Session-Id`，并忽略客户端发送的任何会话 ID，因此工具调用无需事先 `initialize`、
无论空闲多久、即使在服务器重启之后都能成功。当请求完成时 —— 或其客户端在请求中途断开
连接时 —— 为该请求创建的一切都会被关闭并释放。

`GET /mcp` 和 `DELETE /mcp` 以 `405` 和 `Allow: POST` 应答（同样是重大变更）：无状态
传输不会保持任何独立事件流打开，也没有可终止的会话。身份验证、限流和请求大小限制仍然
先于这一切执行，与任何其他路由完全一致。

在运维层面，会话注册表、空闲清扫、容量上限和流计数均已移除，与其一起移除的还有对应的
指标（`bhgbrain_mcp_sessions_active`、`bhgbrain_mcp_sessions_evicted_total`）和日志事件
（`mcp_session_*`、`mcp_stream_*`） —— 原先监控它们的人应改用 `tool_call`/`tool_error`
（每次调用，带 `request_id`）和 `/health/live`。原来的 `transport.http.mcp_session` 设置已
不存在；仍包含该块的 `config.json` 可以加载（该块会被忽略），如果某个值与旧默认值不同，
服务器会在启动时恰好记录一次 `config_deprecated` 事件。

**MCP SDK v2 与 `2026-07-28` 版本：** 两种传输方式现均运行在
`@modelcontextprotocol/server` 和 `@modelcontextprotocol/node` 之上（取代了
`@modelcontextprotocol/sdk`）。在 HTTP 上，`2026-07-28` 请求由 `createMcpHandler`
无需握手地处理：`server/discover` 会公布 `2026-07-28`、服务器能力和服务器说明，
每个请求都携带自己的协议版本和客户端能力。SDK 会校验 `MCP-Protocol-Version`、
`Mcp-Method` 和 `Mcp-Name` 是否与请求体一致，如有不符或版本不受支持则返回 `400`。
不带现代声明的 `2025` 时代 POST 请求由 `isLegacyRequest` 路由到按请求创建的无状态传输
（`enableJsonResponse: true`），因此旧客户端收到的 JSON 响应与之前完全一致。在 stdio 上，
`serveStdio` 会为每个连接固定一个实例，服务于打开该连接的时代（`server/discover` 或
现代声明对应 `initialize`）。在 `2026-07-28` 响应中，`tools/list`、`prompts/list`、
`resources/list`、`resources/templates/list` 和 `server/discover` 带有
`cacheScope: "public"`、`ttlMs: 300000`；包含记忆内容的结果保持
`cacheScope: "private"`、`ttlMs: 0`。每个 MCP 请求都会记录 `mcp_request`
（`method`、`era`、`protocol_version`）并递增 `bhgbrain_mcp_requests_total{era}`，
以便运维人员了解 `2025` 时代客户端何时已经迁移。

**取消与进度：** 当客户端断开连接（HTTP socket 关闭或 stdio 管道结束）或发送
`notifications/cancelled` 时，正在执行的 `import`、`repair`（`from-qdrant`、
`re-embed` 和 `reconcile`）、`consolidate list` 和 `backup create` 调用会在下一个安全点停止 ——
即在批次或分页之间，绝不在双存储写入中途停止。已提交的工作仍可读取和搜索，之后再次运行
`repair` 会完成被停止的 `re-embed`、`reconcile` 或 `from-qdrant` 任务。`backup restore` 一旦开始激活
就不会被中断。被停止的调用会记录 `tool_cancelled`，包含 `tool`、`duration_ms` 和
`units_completed`，并在 `bhgbrain_tool_calls_total` 中记录 `status="cancelled"`。
`POST /tool/:name` 将相同的取消信号绑定到 HTTP 响应的 `close` 事件；CLI 不传递信号。
当 `tools/call` 请求携带 `_meta.progressToken` 时，`import` 和 `repair` 会在每个批次或
分页后发送 `notifications/progress`（`import` 和 `re-embed` 携带 `total`；
`from-qdrant` 无法预先得知总数，因此不携带 `total`）。没有 token 就不发送任何通知。

### 指标

```bash
GET /metrics
```

当 `observability.metrics_enabled: true`（默认 `false`）时，此端点以 Prometheus 文本暴露格式返回
指标：每个指标名称输出一行 `# TYPE <name> <counter|gauge|histogram>`，随后是
`name{label="value",...} value` 形式的行（对于没有标签的指标，会省略 `{...}` 部分）。

当指标被禁用时，该路由依然存在——它会返回 `503` 并附带明确说明
（`{"metrics_enabled": false, "message": "..."}`），而不是 Express 通用的"路由未找到" `404`，服务器
还会在启动时记录一次 `metrics_disabled` 事件，因此无论通过探测还是查看日志，"`/metrics` 是被禁用了，
还是这个构建版本压根没有它"都不会产生歧义。

| 指标 | 类型 | 说明 |
|---|---|---|
| `bhgbrain_tool_calls_total` | counter | 工具调用完成的单调计数，带有 `tool`（取自固定的调度集合——无法识别的名称会被报告为 `invalid_tool`，永远不会分配自己的序列）和 `status`（`ok`/`error`/`cancelled`）标签。与下面的滚动延迟直方图不同，该计数器永不重置窗口，因此仅凭它计算的 `error / total` 能一直保持有意义，而不仅限于最近 1,000 次调用。 |
| `bhgbrain_mcp_requests_total` | counter | 在 `/mcp` 和 stdio 上处理的 MCP 请求的单调计数，带有 `era` 标签（`2026-07-28` 请求为 `modern`，`2025` 时代请求为 `legacy`）。 |
| `bhgbrain_tool_handler_ms_avg` | histogram | 工具处理程序的平均延迟（毫秒），带有 `tool` 和 `status` 标签。每次调用都会记录，包括失败的调用。 |
| `bhgbrain_tool_handler_ms_p50` | histogram | 工具处理程序延迟的第 50 百分位，带有 `tool` 和 `status` 标签 |
| `bhgbrain_tool_handler_ms_p95` | histogram | 工具处理程序延迟的第 95 百分位，带有 `tool` 和 `status` 标签 |
| `bhgbrain_tool_handler_ms_p99` | histogram | 工具处理程序延迟的第 99 百分位，带有 `tool` 和 `status` 标签 |
| `bhgbrain_tool_handler_ms_sample_count` | gauge | 该 `tool`/`status` 组合滚动窗口的当前占用量（0-1000）——**非**单调，因为旧样本会随着新样本进入而移出窗口 |
| `bhgbrain_tool_handler_ms_observations_total` | counter | 该 `tool`/`status` 组合有史以来记录的每一个工具处理程序延迟样本的真实单调总数，不受滚动窗口淘汰的影响 |
| `embedding_embed_batch_ms_p95` | histogram | 嵌入批处理延迟的第 95 百分位 |
| `search_total_ms_p95` | histogram | 端到端搜索延迟的第 95 百分位 |
| `search_result_count_avg` | histogram | 每次 `search`/`recall` 调用返回结果数量的平均值，按 `mode`（`semantic`/`fulltext`/`hybrid`）分类。仅统计模式特定的结果——`include_archived` 附加的已归档匹配项不计入。 |
| `search_result_count_p50` | histogram | 结果数量的第 50 百分位，按 `mode` 分类 |
| `search_result_count_p95` | histogram | 结果数量的第 95 百分位，按 `mode` 分类 |
| `search_result_count_p99` | histogram | 结果数量的第 99 百分位，按 `mode` 分类 |
| `search_result_count_sample_count` | gauge | 滚动窗口的当前占用量，按 `mode` 分类 |
| `search_result_count_observations_total` | counter | `search_result_count` 样本的真实单调总数，按 `mode` 分类 |
| `search_result_score_avg` | histogram | 每次 `search`/`recall` 调用结果综合得分的平均值，按 `mode` 分类。每个结果一个样本；已归档匹配项因携带占位得分（而非相关性得分）而被排除。 |
| `search_result_score_p50` | histogram | 结果综合得分的第 50 百分位，按 `mode` 分类 |
| `search_result_score_p95` | histogram | 结果综合得分的第 95 百分位，按 `mode` 分类 |
| `search_result_score_p99` | histogram | 结果综合得分的第 99 百分位，按 `mode` 分类 |
| `search_result_score_sample_count` | gauge | 滚动窗口的当前占用量，按 `mode` 分类 |
| `search_result_score_observations_total` | counter | `search_result_score` 样本的真实单调总数，按 `mode` 分类 |
| `bhgbrain_memory_count` | gauge | 当前总记忆数量（写入/删除时更新） |
| `bhgbrain_rate_limit_buckets` | gauge | 活跃的速率限制追踪桶 |
| `bhgbrain_rate_limited_total` | counter | 被速率限制的请求总数 |
| `bhgbrain_rate_limit_capacity_rejected_total` | counter | 因速率限制桶映射对某个全新客户端身份已达到 `security.rate_limit_max_buckets` 容量上限而以 429 拒绝的请求总数 |
| `bhgbrain_http_origin_rejected_total` | counter | 被 Origin/Host 检查以 403 `FORBIDDEN` 拒绝的 HTTP 请求总数，标签 `reason`（`origin` 或 `host`） |
| `bhgbrain_qdrant_fanout_width` | gauge | 最近一次未指定 collection 的 `search`/`recall` 查询在经过 `qdrant.fanout.max_collections` 截断后实际扇出的集合数 |
| `bhgbrain_qdrant_fanout_truncated_total` | counter | 每当未指定 collection 的查询的目标集合列表被截断到 `qdrant.fanout.max_collections` 时递增 |
| `recall_zero_after_filter` | counter | 当 `recall` 检索后的类型/标签/`after`/`before` 防御性复查移除了存储层已声称匹配的结果时递增——这是过滤饥饿的信号，稳态下应保持为 0 |
| `search_zero_after_filter` | counter | 当 `search` 检索后的 `after`/`before` 防御性复查移除了存储层已声称匹配的结果时递增——这是过滤饥饿的信号，稳态下应保持为 0 |
| `search_embedding_degraded` | counter | 当搜索因嵌入提供方或向量存储不可用而从语义评分降级时递增，按 `mode`（`semantic`/`hybrid`）分类。**不**按 `namespace` 分类——无界的、由调用方控制的值永远不会成为指标标签（见下文）。 |
| `bhgbrain_metrics_dropped_series_total` | counter | 注册表因已达到其固定上限而拒绝分配的新指标序列的累计计数。从首次抓取起即存在（值为 `0`），因此无需自身分配序列即可观察到饱和情况。 |
| `bhgbrain_metrics_registry_size` | gauge | 进程内注册表当前持有的不同序列（计数器 + 直方图族）总数 |

例如：

```
# TYPE bhgbrain_tool_handler_ms_p95 histogram
bhgbrain_tool_handler_ms_p95{tool="recall",status="ok"} 12
bhgbrain_tool_handler_ms_p95{tool="remember",status="error"} 340
```

直方图对**每种标签组合**使用最后 1,000 个样本的有界循环缓冲区（即每个 工具/状态 组合都拥有自己的
1,000 个样本窗口）——该滚动窗口自身的占用量以 `_sample_count` gauge 的形式暴露，而不是
`_count`-后缀的 counter，这样抓取端就不会将其误认为单调值；旁边的 `_observations_total` counter
才是真正的单调数值。指标仅在进程内——不进行外部推送。由于失败现在也会计入
`bhgbrain_tool_handler_ms`，其 p95/p99 会反映缓慢的失败尾部（超时、熔断器打开等），因此可能比该指标
开始记录失败之前更高。

**有界基数：** 整个进程内注册表（所有计数器与直方图族合计）被限制在一个固定的序列总数上限内。原本
可能无界的标签值——例如 REST 调用方探测任意 `/tool/:name` 路径产生的未知工具名、命名空间、
collection——要么在用作标签之前被归一化为一个较小的固定词表（未知工具名归一化为
`invalid_tool`），要么被完全从标签集合中省略（命名空间/collection），因此无论调用方控制的输入如何
组合，都无法让注册表无限增长。一旦达到上限，一个真正全新的序列会被拒绝而不是被分配（可通过上方的
`bhgbrain_metrics_dropped_series_total`/`bhgbrain_metrics_registry_size` 观察到）；已被追踪的既有
序列永远不受影响。

### 请求关联与结构化日志

每个 HTTP 响应都携带一个 `X-Request-Id` 响应头——如果请求中已带有 `X-Request-Id` 请求头，则复用它
（以便请求经过前置代理后仍可追踪），否则重新生成一个——而服务器在处理该请求期间产生的每一行日志
（工具调用本身，以及失败时的终端错误处理器）都包含相同的 `request_id` 字段，若可推导还会附带
`client_id`。在 MCP 中，每次工具调用还会额外携带一个 `call_id`。这使得运维人员可以从
一个繁忙、并发的服务器中精确提取某一个失败请求的每一行日志——通过对客户端可见的 `request_id`
（来自响应头或错误信息）执行 grep，而不是依赖一个多个并发调用都可能落入的时间窗口。

每一行日志还携带固定的 `service`/`version` 基础字段，且任何异常都会记录在同一个 `err` 字段下
（类型、消息、堆栈，以及——当底层 `Error` 是以 `{ cause }` 构造时——被折叠进同一条 message/stack 的
成因链），而不是每个调用点各自命名不一致、被拍平的 `error`/`message`/`stack` 字段集合。`BrainError`
自身的 `code`/`retryable` 也会被带入同一个 `err` 对象。

CLI（`bhgbrain ...`）始终将自己的结构化日志写入 **stderr**，将 **stdout** 保留给脚本在管道化该命令
输出时期望能干净解析的 JSON 结果（这与现有 stdio MCP 传输的 stdout/stderr 划分保持一致——参见
[stdio 模式](#stdio-模式通过-stdinstdout-的-mcp)）。

一个在进程整个生命周期内都成立的状态（例如"未配置 Bearer 令牌，因此该服务器提供未经身份验证的
流量"）只会在每次服务器启动时记录一次，而不是每个请求都记录一次——一个处理数千个请求的回环部署
不会因为同一行日志重复数千次而淹没其 warn 级别日志。

---

## 安全性

### HTTP 认证

在 HTTP 模式下运行时，除 `/health/live` 与 `/health/ready` 外的所有端点的请求都需要
`Bearer` token —— 完整诊断快照 `/health` 现在与其他路由一样需要认证（参见
[健康状态与指标](#健康状态与指标)）：

```
Authorization: Bearer <your-token>
```

token 值从 `transport.http.bearer_token_env`（默认：`BHGBRAIN_TOKEN`）命名的环境变量中读取。如果环境变量未设置，所有 HTTP 请求都会被放行（会记录警告，但不强制认证——对于仅回环绑定这是可接受的）。

提交的 token 会使用恒定时间比较（`crypto.timingSafeEqual`）与配置的密钥进行比对，因此不匹配时不会泄露关于首个差异字节位置的时间信息。长度与配置密钥不同的 token 会立即安全失败关闭，不会尝试恒定时间比较。

未携带有效 token 的请求会收到 `401`，并在 `WWW-Authenticate` 头中携带符合 RFC 6750 的 Bearer 质询：未发送 token 时为 `Bearer realm="bhgbrain"`，token 已发送但被拒绝时为 `Bearer realm="bhgbrain", error="invalid_token"`。该质询不包含 `resource_metadata` 参数——服务器不是 OAuth 资源服务器，不提供受保护资源元数据。JSON 错误响应体保持不变。

**外部绑定的安全失败关闭：** 如果 HTTP 主机为非回环地址（非 `127.0.0.1`、`localhost` 或 `::1`）且未配置 token，服务器**拒绝启动**：

```
SECURITY: HTTP binding to "0.0.0.0" is externally reachable but no bearer token is configured...
```

要显式允许未认证的外部访问（不推荐），设置：
```json
{ "security": { "allow_unauthenticated_http": true } }
```

启动时会记录高可见性警告。

### 回环强制执行

默认情况下，非回环 HTTP 绑定在认证检查之前就被拒绝：

```json
{ "security": { "require_loopback_http": true } }
```

要绑定到非回环地址（例如，用于局域网上的远程客户端）：
```json
{
  "transport": { "http": { "host": "0.0.0.0" } },
  "security": { "require_loopback_http": false }
}
```

确保在此配置中设置了 `BHGBRAIN_TOKEN`。

### 运维工具暴露

`security.expose_admin_tools`（默认 `false`）控制是否向 MCP（HTTP 和 stdio）及
REST 调用方暴露会替换或重写已存储数据的运维操作：

- **默认关闭（`false`）：** `repair` 不会出现在 MCP `tools/list` 中（通过 MCP
  调用它会返回与未知工具相同的 `-32602` 协议错误；通过 REST 调用则返回
  `INVALID_INPUT`）。`backup` 仅接受 `create` 和 `list`；`action: "restore"`
  会被拒绝并返回 `INVALID_INPUT`，提示使用 CLI 路径。`backup create` 和
  `backup list` 仍可调用，以便会话在高风险操作前先行备份。请注意，每次
  `backup create` 仍会执行保留清理（`backup.retention.max_count`/`max_age_days`）。
- **开启（`true`）：** `repair` 以及所有 `backup` 操作（`create`、`restore`、
  `list`）均可供 MCP 和 REST 调用方使用。即便如此，通过 MCP 和 REST 执行的
  `backup restore` 仍仅限于 `<data_dir>/backups` 内的常规文件（参见
  [从备份恢复](#从备份恢复)）；只有 CLI 才能从任意路径恢复。

CLI（`bhgbrain backup restore <path>`、`bhgbrain repair --re-embed`、
`bhgbrain repair --reconcile`、`bhgbrain repair --from-qdrant`）以及直接
调用 `BackupService.create()`（例如外部
cron 任务运行 `bhgbrain backup create`）不受此设置限制。开启运维工具的方法：

```json
{ "security": { "expose_admin_tools": true } }
```

> **回滚说明：** 由包含此设置的版本首次写入（或因设备 ID 变更而重写）的
> `config.json` 会包含 `security.expose_admin_tools`。旧版本使用严格 schema
> 校验 `config.json`，会拒绝这个未知键——在回滚到旧镜像之前，请先从
> `security` 中删除 `"expose_admin_tools"`。已存在的 `config.json` 在常规启动时
> 不会被重写。

### Origin 与 Host 检查

每个 HTTP 路由都会在认证和任何 handler 运行之前检查 `Origin` 以及（取决于是否配置了 Bearer token）`Host`，从而防止网页利用 DNS 重绑定在未配置 token 的服务器上读取、修改或删除记忆：

- **`Origin`（始终在所有路由上检查）：** 没有 `Origin` 请求头的请求（所有 CLI 和代理 MCP 客户端）不受影响。当 `Origin` 存在时，它必须是回环来源（`http://localhost`、`http://127.0.0.1` 或 `http://[::1]`，任意端口），或与 `security.allowed_origins` 中的条目完全匹配（完整的 `scheme://host[:port]`，默认 `[]`）。其他任何值 —— 包括 `Origin: null`、无法解析的值或形如 `http://localhost.attacker.example` 的相似域名 —— 都会以 HTTP `403`（`{ error: { code: "FORBIDDEN", retryable: false } }`）拒绝。这同样适用于 `/mcp`、`/tool/:name`、`/resource`、`/metrics` 以及健康探针。
- **未配置 Bearer token 时的 `Host`：** 在任何绑定地址（`127.0.0.1` 或 `0.0.0.0`）上，除 `/health/live` 和 `/health/ready` 外的所有路由都要求 `Host` 为 `localhost`、`127.0.0.1` 或 `[::1]`（任意端口），或列在 `security.allowed_hosts` 中（不含端口的主机名，默认 `[]`）。缺失或意外的 `Host` 会以 `403` 拒绝。健康探针豁免 `Host` 检查，以便编排器按 IP 地址探测，但不豁免 `Origin` 检查。
- **配置 Bearer token 后的 `Host`：** 除非 `security.allowed_hosts` 非空，否则不检查 `Host`；一旦填写该列表，`Host` 必须是回环名称或包含在该列表中。

拒绝事件会以 `warn` 级别记录（`origin_rejected` 或 `host_rejected`，包含被拒绝的值和路径），并计入 `bhgbrain_http_origin_rejected_total{reason="origin"|"host"}`。不会添加任何 `Access-Control-Allow-*`（CORS）响应头。

**排查 `403 FORBIDDEN`：** 在服务器日志中查找 `origin_rejected` 或 `host_rejected` 以查看被拒绝的值。将合法的浏览器/工具来源（例如 `"https://tools.example"`）添加到 `security.allowed_origins`，或将访问开放服务器的非回环主机名（例如 `http://nas:3721` 的 `"nas"`）添加到 `security.allowed_hosts`，然后重启。

### 代理信任

`security.trust_proxy`（默认 `false`）会直接传给 Express 的 `app.set('trust proxy', ...)`，从而控制 `req.ip` 的推导方式，也就决定了速率限制器所依据的身份。它接受 `false`、一个正整数跳数，或一个受信任代理 IP/子网数组 —— **不再接受旧式布尔值 `true`（"信任每一跳"）**，配置校验会失败并给出迁移提示，因为它会让调用方提交的、位于 `X-Forwarded-For` *最左侧*的条目自行选择客户端身份，即便只经过恰好一跳真实反向代理：

- **禁用（默认，`false`）：** `req.ip` 为直接 socket 对端地址。这对文档中仅回环的部署方式是精确的。如果前面仍然放置了反向代理，所有被代理的客户端都会被合并为代理的单一 IP，并且调用方提交的 `X-Forwarded-For` 头会被忽略（因此无法被伪造来拆分或规避速率限制）。
- **跳数（正整数）：** 精确信任离服务器最近的这么多跳反向代理。当设为 `1` 且位于一个受信任的反向代理之后时，`req.ip` 会解析为 `X-Forwarded-For` 中最右侧（离服务器最近）的条目 —— 即代理实际设置的那一项 —— 而不是调用方任意提交的最左侧前缀。
- **子网/地址列表（字符串数组）：** 只信任地址匹配给定 IP 或 CIDR 子网之一的跳点（例如 `["10.0.0.0/8"]`），即 Express/`proxy-addr` 的标准形式。

```json
{ "security": { "trust_proxy": 1 } }
```

```json
{ "security": { "trust_proxy": ["10.0.0.0/8"] } }
```

从已有的 `"trust_proxy": true` 迁移：将其替换为您实际反向代理链的跳数（在服务器前只有单一负载均衡器或 ingress 的常见情形下通常为 `1`），或其运行所在的受信任子网。

### 速率限制

HTTP 请求按客户端 IP 地址进行速率限制：

- 默认：每分钟 100 次请求（`security.rate_limit_rpm`）
- 速率限制状态以受信任的 IP 为键（依据上方 `security.trust_proxy` 推导，而非 `x-client-id` 头部）
- 超出限制的客户端收到 HTTP 429 和 `{ error: { code: "RATE_LIMITED", retryable: true } }`
- 无法推导出客户端 IP 的请求会以 HTTP 400（`INVALID_INPUT`）安全失败关闭，而不是共享单一的兜底桶
- 响应头包含 `X-RateLimit-Limit` 和 `X-RateLimit-Remaining`
- 桶映射有一个硬性容量上限 `security.rate_limit_max_buckets`（默认 10,000）。过期的桶通过一个 `unref` 定时器每 30 秒独立清扫一次（不再机会主义地依附于请求到达，因此即使流量完全停止，清理也会继续进行）。达到容量上限时，会先运行最后一次清扫，之后仍会以 HTTP 429（`{ error: { code: "RATE_LIMITED", retryable: true } }`）拒绝一个全新的客户端身份，而不是继续让映射增长 —— 已经存在的客户端永远不会因此受影响。
- 速率限制状态按服务器/中间件实例隔离，因此独立实例（例如测试中）永远不会共享桶

### 请求大小限制

HTTP 请求体限制为 `security.max_request_size_bytes`（默认 1 MB = 1,048,576 字节）。超大请求收到 HTTP 413。

### 日志脱敏

当 `security.log_redaction: true`（默认值）时，出现在日志输出中的 Bearer token 会被脱敏。认证失败日志仅显示无效 token 的截断预览。记忆内容字段（`content`、`preview`、`summary`，以及任何嵌套的 `*.content`）在结构化日志输出中也会以同样方式脱敏——由日志记录器配置的脱敏路径强制执行，而非依赖各记录点的遗漏式省略。

### 内容中的密钥检测

写管道在存储之前扫描所有传入的记忆内容以检测凭据和密钥。任何匹配凭据模式的内容都会被拒绝并返回 `INVALID_INPUT`。这适用于所有工具和传输方式。

---

## MCP 资源

BHGBrain 除了工具之外还通过 `ReadResource` 暴露 MCP 资源。

### 静态资源

| URI | 名称 | 说明 |
|---|---|---|
| `memory://list` | 记忆列表 | 游标分页的记忆列表（最新优先） |
| `memory://inject` | 会话注入 | 用于自动注入的预算上下文块（类别 + 顶部记忆） |
| `category://list` | 类别列表 | 所有类别及其预览 |
| `collection://list` | 集合列表 | 所有集合及记忆数量 |
| `health://status` | 健康状态 | 完整的健康快照 |

### 资源模板（参数化）

| URI 模板 | 名称 | 说明 |
|---|---|---|
| `memory://{id}` | 记忆详情 | 通过 UUID 获取完整记忆记录 |
| `memory://{id}/revisions` | 记忆版本历史 | 某条记忆的版本历史，最新优先 |
| `memory://inject/{hint}` | 会话注入（带提示） | 预算上下文块，其记忆部分依据与提示的混合相关性而非最近程度来选取 |
| `category://{name}` | 类别 | 通过名称获取完整类别内容 |
| `collection://{name}` | 集合 | 特定集合中的记忆 |

### 资源列表变更通知（list_changed）

通过 stdio 传输，BHGBrain 声明 `resources.listChanged` MCP 能力。当 `collections` 调用的
`action: "create"` 或 `"delete"`，或 `category` 调用的 `action: "set"` 或
`"delete"` 成功后，服务器会发送 `notifications/resources/list_changed` 通知，
使已连接的客户端知道 `collection://list` / `category://list` 已发生变化，
而不必依赖过期的缓存副本。只读操作（`list`、`get`）和失败的变更操作
永远不会触发通知；普通的记忆写入（`remember`、`forget` 等）也不会——因为
`memory://list` 每次调用变动过于频繁，通知在那里没有意义。该能力只在真正
送达的地方声明：无状态的 Streamable HTTP `/mcp` 传输不声明
`resources.listChanged`（也从不发送该通知，因为其请求不会保持任何连接打开），因此
HTTP 客户端在服务器的 `initialize` 结果中看到空的 `resources` 能力。

`category://list` 与 `collection://list`（以及 `collection://{name}` 自身的
`memories` 分页，见下文 `memory://list` 部分）同样在 `defaults.max_response_chars`
范围内组装，当需要省略大量行才能保持在预算内时，各自都会报告
`truncated: true`——与 `recall` 的 `results` 相同的模式，被一致地应用于每一个
列表形态的资源。

### `memory://list`——分页记忆列表

查询参数：
- `namespace`——要列出的命名空间（默认：`global`）
- `limit`——每页大小，1–100（默认：20）
- `cursor`——来自上一个响应的不透明游标，用于分页

响应：
```json
{
  "items": [/* MemoryRecord 对象 */],
  "cursor": "2026-03-15T12:00:00.000Z|<uuid>",
  "total_results": 1234,
  "truncated": true
}
```

分页使用复合游标（`created_at|id`）以保证稳定排序。相同时间戳的记录按 ID 打破平局，确保跨页不跳过或重复任何行。

该页（已受 `limit` 限制）还会在 `defaults.max_response_chars` 范围内组装，方式与
`recall` 的 `results` 相同——较大的 `items`（较长的 `content` 字段）可能使
`items.length` 即便在最后一页也小于 `limit`。只要满足其中任一原因（还有更多页，
或本页自身不得不省略末尾的条目），`truncated` 就为 `true`；`cursor` 始终从
`items` 中实际返回的最后一个条目继续，因此字节预算的截断永远不会让下一页悄悄
跳过某条记忆。

`memory://list` 与 `memory://{id}` 应用与 `search`/`recall` 相同的生命周期可见性规则：已过期且具备衰减资格的 `T2`/`T3` 记忆会被排除（通过 `memory://{id}` 读取会返回 `NOT_FOUND`）。`T0` 与 `T1` 记忆不受临时过期影响，始终可见。

### `memory://inject`——会话上下文注入

注入资源构建一个预算文本载荷，用于注入到 LLM 上下文窗口：

1. 类别内容优先插入（完整内容，按顺序），并限制在其保留的预算份额内：
   `(1 - auto_inject.memory_budget_fraction) × 预算`。类别未用完的部分会滚入
   下方的记忆部分（不浪费）。
2. **已固定的记忆接下来始终会被包含**，排在按最近程度/相关性选取之前，
   无论它们本应排在什么位置（详见下文的
   [固定记忆以确保注入](#固定记忆以确保注入)）。
3. 记忆在剩余预算内附加（根据空间决定使用内容或摘要）——只要存在记忆，
   记忆部分始终至少能获得 `auto_inject.memory_budget_fraction × 预算`，
   使类别内容不再能耗尽记忆部分的空间。
   - `memory://inject`（无提示）：按**最近程度**选取顶部记忆，与引入此选项前一致。
   - `memory://inject/{hint}`：按与提示的**混合相关性**选取顶部记忆（见下文）。
   - 既已固定又会被此步骤独立选中的记忆会（按 ID）从此步骤中排除，因此它
     只会出现一次，也不会额外占用 `auto_inject_limit` 的名额。
4. 载荷在 `auto_inject.max_chars` 处截断，依据 `auto_inject.budget_unit` 解释
   （默认 30,000 字符）。这同样适用于固定内容：若某命名空间的固定记忆
   本身就超过了记忆部分的保留份额，会像其他内容一样按条目截断，
   且 `truncated` 为 `true`。

查询参数：
- `namespace`——要注入的命名空间（默认：`global`）

响应：
```json
{
  "content": "## company-standards (company-values)\n...\n## api-contracts (architecture)\n...\n- [semantic] Our auth service uses JWT...\n",
  "truncated": false,
  "total_results": 42,
  "categories_count": 2,
  "memories_count": 10
}
```

通过 `memory://{id}` 访问记忆会增加其访问次数并安排延迟刷写。

### `memory://inject/{hint}`——相关性条件会话注入

`memory://inject` 的参数化变体，依据调用方提供的**提示**（任务短语、仓库名或
主题）与记忆的混合相关性选取记忆部分，而非按最近程度：

- 提示是一个 URI 路径片段：先解码一次，再去除首尾空白并截断到 500 字符
  （与 `search`/`recall` 对查询施加的限制相同），然后据此在已解析的命名空间上
  驱动混合搜索。
- 选取复用与普通 `search`/`recall` 调用相同的复合/RRF 排序、过期过滤和
  Top-K 限制（`defaults.auto_inject_limit`）。与无提示路径不同，带提示的读取
  会**记录访问**——在各方面意义上它都是一次 recall。
- 若嵌入提供方不可用，选取会优雅降级到全文检索分支——载荷仍会生成，
  只是没有语义部分的贡献。
- 空提示（去除首尾空白后为空）会回退到上述最近程度行为。
- **近重复抑制**：当 `auto_inject.dedup_suppression` 为 `true`（默认）时，
  若某候选与已选记忆的向量相似度超过 `deduplication.similarity_threshold`，
  则跳过该候选，释放出的预算用于下一个不同的候选。**已固定的记忆在两个
  方向上都不受此影响**：两条互为近重复的固定记忆会同时被注入（彼此之间
  不会被抑制），且固定记忆既不会抑制、也不会被恰好与其近重复的按相关性
  选出的候选所抑制。

示例：`memory://inject/deploy%20to%20production` 将选取条件设为
"deploy to production"。

响应结构与 `memory://inject` 相同。

### 固定记忆以确保注入

`memory://inject` 与 `memory://inject/{hint}` 通常按最近程度或相关性选取
记忆部分，这意味着某个具体事实只有在排名靠前时才会进入被注入的上下文——
一条关键的运行规则（例如"始终使用 pnpm，绝不使用 npm"）如果近期没有被
引用过，且与当前提示不匹配，就可能悄无声息地被排除在外。**固定（pin）**
弥补了这一缺口：被固定的记忆始终会包含在记忆部分中，无论其按最近程度或
相关性本应排在何处。

- **通过 `remember` 设置**，在写入时指定（`pinned: true`/`false`）——在去重
  `UPDATE` 时，省略 `pinned` 会保留该记忆现有的固定状态，因此一次内容修正
  不会悄悄取消固定；需显式传入才能更改。
- **通过 `tag` 设置**，作为一个专用的轻量开关（`pinned: true`/`false`），
  不涉及内容，也无需重新提交内容。
- **按命名空间限量**：`defaults.pin_limit_per_namespace`（默认 `20`）限制了
  单个命名空间可同时固定的记忆数量，在写入时强制执行。超过上限进行固定会
  返回 `INVALID_INPUT`；先取消固定一条以腾出空间。
- **使用现有的记忆部分预算**（`auto_inject.memory_budget_fraction` 份额）——
  没有单独的预留空间。若固定内容本身就超过该份额，会像其他内容一样按
  条目截断，并设置载荷的 `truncated` 标志。
- **在两个方向上都不受近重复抑制影响**（见上文）。
- **对 `search`/`recall` 没有影响**：`pinned` 从不出现在 `SearchResult` 中，
  也不影响排序或顺序——这与 `T0` 保留层级刻意区分开来：`T0` 只影响
  保留/排序，本身并不提供注入包含的保证。一条记忆可以是 `T0` 且固定、
  `T0` 且未固定，或任意层级且固定——二者相互正交。
- **总开关**：`auto_inject.pinned_enabled: false`（默认 `true`）会完全禁用
  固定记忆的包含步骤——两种注入模板都会表现得就像没有任何记忆被固定一样。
  无论此开关如何，每命名空间的固定上限仍会在写入时强制执行。
- **持久化**：固定状态会持久化到 Qdrant 载荷中，并由 `repair --mode
  from-qdrant` 和跨设备同步恢复，因此能在 SQLite 重建后依然保留。

### `memory://{id}/revisions`——版本历史

返回某条记忆记录的版本历史，最新优先，遵循与 `memory://{id}` 相同的可见性规则（未知或因可见性规则被排除的记忆返回 `NOT_FOUND`）。只有 T0 记忆会累积版本（参见 [T0 版本历史](#t0-版本历史)），其他层级返回空列表。

响应：
```json
{
  "id": "<uuid>",
  "revisions": [
    { "id": 2, "memory_id": "<uuid>", "revision": 2, "content": "...", "updated_at": "2026-03-15T12:00:00.000Z", "updated_by": "client-a" },
    { "id": 1, "memory_id": "<uuid>", "revision": 1, "content": "...", "updated_at": "2026-03-10T09:00:00.000Z", "updated_by": "client-a" }
  ],
  "truncated": false
}
```

`revisions` 与 `recall` 的 `results` 一样在 `defaults.max_response_chars` 范围内
组装——`truncated: true` 表示对于历史较长的记忆，响应省略了末尾（较旧）的版本。

对于不支持资源的 stdio 客户端，可改用 `revisions_list` 工具读取相同数据（参见 [MCP 工具参考](#mcp-工具参考)）。

---

## MCP 提示词

除了工具与资源之外，BHGBrain 还声明了 `prompts` MCP 能力，并通过
`ListPrompts`/`GetPrompt` 提供两个提示词：

| 提示词 | 参数 | 说明 |
|---|---|---|
| `bootstrap-interview` | `section`（可选，`1`–`10`） | 通过 `bootstrap` 工具引导完成引导访谈。省略 `section` 会返回所有环节的概览；指定后会直接跳转到该环节的问题。超出范围或非整数的 `section` 会被拒绝，并返回 JSON-RPC InvalidParams 错误。 |
| `session-context` | `hint`（可选） | 以单条提示消息的形式返回与 `memory://inject`（提供 `hint` 时为 `memory://inject/{hint}`）相同的预算上下文块，用于为新会话预热上下文。 |

两个提示词都返回一条 `user` 角色的消息。对于不支持提示词的客户端，可以直接
通过 `bootstrap` 工具和 `memory://inject` 资源获得相同的功能——提示词只是一层
可发现性封装，并非新增行为。

示例：

```json
// 列出可用提示词
{ "method": "prompts/list" }

// 直接跳转到引导访谈的第 3 环节
{ "method": "prompts/get", "params": { "name": "bootstrap-interview", "arguments": { "section": "3" } } }

// 获取偏向某个主题的会话上下文块
{ "method": "prompts/get", "params": { "name": "session-context", "arguments": { "hint": "deploy to production" } } }
```

---

## 引导提示词

BHGBrain 提供三种构建你的工作档案的方式，从全程引导到批量导入均可。

### 方案 1：交互式引导工具（推荐）

`bootstrap` MCP 工具直接在 BHGBrain 内部驱动一个有状态的 10 节访谈。它会跟踪进度、边访谈边存储记忆，并支持跨会话暂停/恢复。

```json
// 开始（或恢复）访谈
{ "name": "bootstrap", "arguments": { "action": "start" } }

// 提交某一节的答案
{ "name": "bootstrap", "arguments": { "action": "submit", "section": 1, "answers": "Jane Doe, CTO at Acme Corp..." } }

// 查看进度
{ "name": "bootstrap", "arguments": { "action": "status" } }

// 重做某一节——reset 是破坏性操作（会永久删除该节的记忆），需要提供精确的确认值
{ "name": "bootstrap", "arguments": { "action": "reset", "section": 3, "confirm": "RESET" } }
```

每次提交后，该工具会返回下一节的问题，方便智能体自然地推进对话。会话持久化在 SQLite 中——你可以关闭客户端，之后从中断处继续。

### 方案 2：批量档案导入

如果你已经有一份完成的档案文档（来自之前的引导流程、维基页面或结构化笔记），可以使用 `import` 工具一次性导入：

```json
// 导入一份 10 节的引导档案
{ "name": "import", "arguments": { "format": "profile", "content": "## 1. Identity & Role\n..." } }

// 将任意 Markdown 导入为记忆
{ "name": "import", "arguments": { "format": "freeform", "content": "## Architecture\nWe use microservices..." } }

// 预览将被存储的内容而不实际写入
{ "name": "import", "arguments": { "format": "profile", "content": "...", "dry_run": true } }
```

该工具将文档解析为离散记忆，并为每一节赋予正确的集合、层级、类型、重要性和标签。去重逻辑同样适用——更新后重新导入是安全的。

### 方案 3：手动引导提示词

`BootstrapPrompt.txt` 包含一个可粘贴到任意 AI 对话中的独立访谈提示词。智能体会逐节访谈你，并为每个事实调用 `bhgbrain.remember`。这种方式适用于任何已连接 MCP 的客户端，无需 `bootstrap` 或 `import` 工具。

### 涵盖内容

三种方式都会走完相同的 10 个部分：

| 部分 | 捕获内容 |
|---|---|
| 1. 身份与角色 | 姓名、职位、主要职责与面向客户的职责 |
| 2. 职责 | 你负责什么、你有影响力的范围 |
| 3. 目标 | 30 天、季度、年度优先级 |
| 4. 沟通风格 | 你希望信息如何呈现 |
| 5. 工作模式 | 战略思考时间段与执行时间段 |
| 6. 工具与系统 | 真相来源、关键平台 |
| 7. 公司与实体图谱 | 每个组织、客户、产品及关系 |
| 8. GitHub / 代码仓库结构 | 组织、代码库、谁负责什么 |
| 9. 租户与环境图谱 | Azure 租户、开发/预发布/生产环境 |
| 10. 操作规则 | 命名约定、消歧义、默认假设 |

**引导记忆默认为 T0。** 通过引导流程摄入的内容会被标记为相应的来源（`bootstrap` 工具对应 `agent`，批量导入对应 `import`），并按照章节映射表分配层级。

---

## CLI 参考

```bash
# 记忆操作
bhgbrain list                         # 列出最近的记忆（最新优先）
bhgbrain search <query>               # 混合搜索
bhgbrain show <id>                    # 显示完整记忆详情
bhgbrain forget <id>                  # 永久删除记忆

# 层级管理
bhgbrain tier show <id>               # 显示记忆的层级、到期时间、访问次数
bhgbrain tier set <id> <T0|T1|T2|T3> # 更改记忆的保留层级
bhgbrain tier list --tier T0          # 列出特定层级中的所有记忆

# 归档管理
bhgbrain archive list                 # 列出已归档（已删除）的记忆摘要
bhgbrain archive search <query>       # 按文本搜索归档
bhgbrain archive restore <id>         # 将已归档记忆恢复为新的 T2 记忆

# 统计与诊断
bhgbrain stats                        # 数据库统计信息、集合摘要
bhgbrain stats --by-tier              # 按保留层级统计记忆数量
bhgbrain stats --expiring             # 显示未来 7 天内到期的记忆
bhgbrain health                       # 完整系统健康检查

# 垃圾回收（归档并删除过期的 T2/T3；T1 会以 reviewCandidates 形式列出而非
# 删除；一旦受影响集合的已删除向量占比超过配置阈值，Qdrant 压缩会自动执行——
# 参见 retention.compaction_deleted_threshold）
bhgbrain gc                           # 运行清理
bhgbrain gc --dry-run                 # 显示候选项与待审核项，不实际删除
bhgbrain gc --tier T3                 # 仅清理 T3 记忆

# 记忆蒸馏（通过 LLM 调用将 T2/T3 情景记忆合并为 T1 语义记忆——参见记忆蒸馏。
# 默认关闭；需要 retention.distillation.enabled: true 以及提取 API 密钥）
bhgbrain distill                      # 运行蒸馏
bhgbrain distill --dry-run            # 显示候选簇，不调用 LLM 也不写入/归档任何内容

# 审计日志
bhgbrain audit                        # 显示最近的审计条目

# 修复（多设备恢复）
bhgbrain repair --from-qdrant                # 从 Qdrant 恢复本地 SQLite（默认仅恢复当前设备的记忆）
bhgbrain repair --from-qdrant --all-devices  # 恢复所有设备的记忆，而不仅仅是当前设备

# 修复（嵌入模型迁移——参见嵌入模型迁移）
bhgbrain repair --re-embed                   # 迁移带有过期嵌入标记的向量
bhgbrain repair --re-embed --dry-run         # 预览将有多少行会被重新嵌入
bhgbrain repair --re-embed --include-legacy  # 同时纳入完全没有标记的行
bhgbrain repair --re-embed --batch-size 100  # 调整批次大小（默认 50）

# 修复（过期的 vector_synced 标记——对照 Qdrant 校验，仅重新嵌入真正缺失的向量）
bhgbrain repair --reconcile                  # 为在 Qdrant 中确认的向量翻转 vector_synced 标记（不重新嵌入），重建其余部分
bhgbrain repair --reconcile --dry-run        # 预览有多少记忆被标记为未同步

# 类别管理
bhgbrain category list                # 列出所有类别
bhgbrain category get <name>          # 显示类别内容
bhgbrain category set <name>          # 设置/更新类别内容（交互式）
bhgbrain category delete <name>       # 删除类别

# 备份管理
bhgbrain backup create                # 在数据目录中创建备份
bhgbrain backup list                  # 列出所有已知备份
bhgbrain backup restore <path>        # 从 .bhgb 备份文件恢复

# 服务器管理
bhgbrain server start                 # 启动 MCP 服务器
bhgbrain server status                # 检查服务器是否运行且健康
bhgbrain server token                 # 生成新的随机 Bearer token
```

---

## MCP 工具参考

BHGBrain 暴露 21 个 MCP 工具（当 `security.expose_admin_tools` 为默认值 `false`、
`repair` 对 MCP 隐藏时为 20 个）。所有工具使用 Zod schema 验证输入并返回结构化
JSON。错误使用统一的信封格式：

```json
{
  "error": {
    "code": "INVALID_INPUT | NOT_FOUND | CONFLICT | AUTH_REQUIRED | RATE_LIMITED | EMBEDDING_UNAVAILABLE | INTERNAL",
    "message": "人类可读的描述",
    "retryable": true
  }
}
```

意外故障以 `INTERNAL` 报告。当上游依赖（Qdrant 或嵌入提供方）以 `408`/`429` 以外的
HTTP 4xx 永久拒绝请求时，它为 `retryable: false`——重试同一调用不可能成功；原因请查看
服务器日志中的 `tool_error` 事件。其他意外故障仍为 `retryable: true`。

> **破坏性变更（1.35.0）：**
> - **运维操作默认关闭：** `security.expose_admin_tools` 默认为 `false`。`repair`
>   不再通过 MCP 或 REST 列出或调用，`backup` 也不再接受来自 MCP 或 REST 调用方的
>   `action: "restore"`（请使用 `bhgbrain repair` 和 `bhgbrain backup restore <path>`，
>   或设置 `security.expose_admin_tools: true`）。`backup create` 和 `backup list`
>   仍可调用。
> - **读取操作拆分为只读工具：** `collections` 的 `list`、`category` 的
>   `list`/`get`、`revisions` 的 `list`、`review` 的 `list` 以及 `relate` 的
>   `list` 已从这些写入工具中移除，改为 `collections_list`、`category_get`
>   （传入 `name` 读取单个类别，省略则列出全部）、`revisions_list`、`review_list`
>   和 `relate_list`。调用已移除的操作会返回 `INVALID_INPUT` 并列出剩余可用操作。
> - **如实的破坏性提示：** `remember`、`import`、`review` 和 `consolidate` 现在
>   声明 `destructiveHint: true`（见下方规则）。会在破坏性工具前请求确认的客户端，
>   现在也会在 `remember` 和 `import` 前请求确认。

**标题与标注：** 每个工具都声明了一个人类可读的 `title` 以及 MCP 行为
`annotations`（`readOnlyHint`、`destructiveHint`、`idempotentHint` 与
`openWorldHint: false`——每个工具都只操作本地存储，从不涉及开放的外部域）。
**标注规则：** 只有当工具的所有操作都不更改已存储数据时，才标记为
`readOnlyHint: true`（`recall`、`search`、`collections_list`、`category_get`、
`revisions_list`、`review_list`、`relate_list`；只读工具省略 `destructiveHint`
和 `idempotentHint`）。如果写入工具的任一操作可能删除或覆盖已存储内容，且无法
通过服务器自身的工具恢复，则标记为 `destructiveHint: true`（`remember`、`import`、
`forget`、`collections`、`category`、`backup`、`bootstrap`、`revisions`、`review`、
`consolidate`）——例如，`remember` 和 `import` 会运行写入管道，该管道会永久删除
使已有记忆失效或与其矛盾的记录且不归档，而 `review archive` / `consolidate merge`
只保留摘要/标签存根。其更改可以通过服务器工具撤销或重新应用的写入工具标记为
`destructiveHint: false`（`tag`、`feedback`、`relate`、`repair`）。

**服务器说明（Server instructions）：** 在两种传输方式（stdio 和 Streamable HTTP `/mcp`）下，
服务器会在面向 `2026-07-28` 客户端的 MCP `server/discover` 结果中，以及面向 `2025` 时代客户端的
MCP `initialize` 结果中返回 `instructions` 字符串（1,272 字符，预算上限 ≤ 1,500）。
它向模型说明 BHGBrain 存储的内容、在回答依赖早期会话的问题前先调用 `recall`、在需要关键词/
全文匹配、特定搜索模式或已归档记忆时优先使用 `search`、用 `remember` 记录持久的事实与决策
（而非闲聊或机密）、纠正性的 `remember` 可能会替换早期记忆，以及破坏性操作必须经用户要求才执行。
它还说明了**命名空间默认值**：`remember`、`recall`、`search`、`collections`、`collections_list`、
`review_list` 和 `consolidate` 默认使用 `global`；`bootstrap` 和 `import` 默认使用 `profile`
（向 `recall`/`search` 传入 `namespace: "profile"` 即可找到它们存储的内容）；`forget`、`tag`、
`revisions`、`revisions_list`、`review`、`feedback`、`relate` 和 `relate_list` 按 `id` 查找，
无需命名空间参数；`category`、`category_get`、`backup` 和 `repair` 不按命名空间划分。

**outputSchema：** 每个工具都声明了根类型为 `type: "object"` 的 `outputSchema`，描述其
`structuredContent` 的形状，使 MCP 客户端可以校验并推导结果类型，而不必只依赖对文本块做 JSON
解析。只有单一结果形状的工具使用普通对象 schema；结果随动作、模式或选项变化的工具
（`collections`、`category`、`category_get`、`backup`、`bootstrap`、`import`、`review`、`relate`、
`repair`、`consolidate`）使用 `anyOf`，为每种形状提供一个带标题的分支（绝不使用 `oneOf`，因为
`collections` 的 `create` 与 `delete` 等形状存在重叠）。每个分支都保持 `additionalProperties`
开放。SDK 客户端一致性测试会通过真实客户端为每种结果形状调用每个工具，序列化后的 `tools/list`
大小也由专门的测试设定了上限。

---

### `remember`——存储记忆

为后续会话存储持久的事实、决策或偏好，具备自动去重、规范化、嵌入和层级分类功能。用于持久的用户或项目知识，而非短暂闲聊或机密；纠正内容可能会替换早期记忆。默认命名空间为 `global`，默认集合为 `general`。通过 MCP 返回 `{ "results": [{ "id", "summary", "type", "operation", "merged_with_id"?, "created_at" }] }`。

**输入：**

| 参数 | 类型 | 是否必需 | 默认值 | 说明 |
|---|---|---|---|---|
| `content` | `string` | **是** | — | 要存储的内容。最多 100,000 字符。控制字符会被剥离。匹配密钥模式的内容会被拒绝。 |
| `namespace` | `string` | 否 | `"global"` | 命名空间作用域。格式：`^[a-zA-Z0-9/-]{1,200}$` |
| `collection` | `string` | 否 | `"general"` | 命名空间内的集合。最多 100 字符。 |
| `type` | `"episodic" \| "semantic" \| "procedural"` | 否 | `"semantic"` | 记忆类型。影响默认层级分配。 |
| `tags` | `string[]` | 否 | `[]` | 用于过滤和分类的标签。最多 20 个标签，每个最多 100 字符。格式：`^[a-zA-Z0-9-]+$`。存储的记忆可能包含内容自动派生的额外标签——详见[自动标记](#自动标记)。 |
| `category` | `string` | 否 | — | 附加到类别槽（意味着 T0 层级）。最多 100 字符。 |
| `importance` | `number (0–1)` | 否 | `0.5` | 重要性评分。较高值在过期清理中优先保留。 |
| `source` | `"cli" \| "api" \| "agent" \| "import"` | 否 | `"cli"` | 记忆来源。影响默认层级（例如 agent+procedural → T1）。 |
| `retention_tier` | `"T0" \| "T1" \| "T2" \| "T3"` | 否 | 自动分配 | 显式层级覆盖。优先于所有启发式规则。 |
| `pinned` | `boolean` | 否 | ADD 时为 `false`；UPDATE 时保留 | 固定该记忆，使其始终包含在 `memory://inject` 载荷中，受 `defaults.pin_limit_per_namespace`（默认 20）限制。在去重 `UPDATE` 时，省略 `pinned` 会保留该记忆现有的固定状态——需显式传入才能更改。新固定记忆时超过每命名空间上限会返回 `INVALID_INPUT`。 |
| `origin` | `object` | 否 | `null` | 调用方提供的内容溯源信息：`{ session_id?, tool?, repo?, branch? }`，所有字段均为可选的自由文本字符串（分别最多 200/100/200/200 字符）。未知键会被拒绝。与表示向量身份的 `embedding_model` 字段不同——详见[内容溯源](#内容溯源)。在去重 `UPDATE` 时，省略 `origin` 会保留该记忆现有的溯源信息；传入则会替换它。 |
| `confidence` | `number (0–1)` | 否 | 按 `source` 而定（见下文） | 应在多大程度上信任该记忆的内容。省略时按 `pipeline.default_confidence[source]`（配置项，默认值为 `cli: 1.0, api: 1.0, agent: 0.7, import: 0.5`）取默认值。在去重 `UPDATE` 时，合并后的值为 `max(现有值, 新值)`——二次确认永远不会降低信任度。详见[内容溯源](#内容溯源)。 |

**超长内容会被拒绝，而不是被静默嵌入为低质量的"糊状向量"：** 超过 `pipeline.long_content_threshold_chars`（配置项，默认 `8,000` 字符，约 1–2 页）的内容会被拒绝，并返回 `INVALID_INPUT` 错误，其中说明了实际字符数、配置的阈值以及解决方法：改用 `format: "freeform"` 调用 `import` 工具，或将内容拆分为多次较小的 `remember` 调用。这是有意为之：将数千字的文本嵌入为单个向量会产生低质量的"糊状向量"，它会与许多不相关的查询产生弱匹配，而不是与某一个查询产生强匹配。上表中 100,000 字符的硬性上限仍然适用，作为绝对上限，但调用者实际会先触及 `long_content_threshold_chars` 这一限制。

**输出：**

```json
{
  "id": "3f4a1b2c-...",
  "summary": "Our auth service uses JWT with 1h expiry",
  "type": "semantic",
  "operation": "ADD",
  "created_at": "2026-03-15T12:00:00Z"
}
```

> **MCP 信封说明（自 v1.17.0 起）：** 上面（以及下方多候选示例中）展示的
> 对象/数组，是 `handleRemember` 内部实际返回的内容，也正是 `POST
> /tool/:name`（REST）目前仍然返回的内容。而在 **MCP 传输**（stdio 与
> Streamable HTTP `/mcp`）上，`CallTool` 响应会将成功结果规范化为
> `{ "results": [...] }`——单个候选对应一个元素的数组，多候选提取拆分内容时
> 则包含多个元素——`structuredContent` 与 JSON 文本块均如此，从而使单一的
> `outputSchema` 能同时描述这两种情况。若某个 MCP 侧的解析器脆弱地假定为
> 裸对象，需要更新为读取 `results[0]`（或遍历 `results`）；REST 客户端不受
> 影响。

`operation` 为以下之一：
- `ADD`——创建了新记忆
- `UPDATE`——现有相似记忆已更新（内容已合并；对于非 T0 记忆，先前内容不会作为版本保留）
- `DELETE`——新内容使某条现有记忆失效或与其矛盾，该记忆已被永久删除（未归档）并由新记忆替代
- `NOOP`——精确或近似重复；返回现有记忆的 ID

对于 `UPDATE` 和 `DELETE` 操作，`merged_with_id` 包含被更新或替代记忆的 ID。由于 `remember` 调用可能永久删除现有记忆，`remember` 标注为 `destructiveHint: true`。

**多候选提取：** 当 `pipeline.extraction_enabled` 为 `true`（默认 `false`）且内容长度
达到 `pipeline.extraction_min_chars` 时，`remember` 可能通过一次 LLM 调用将包含多个
事实的内容拆分为若干条原子候选记忆，每条候选都会独立去重/分类。此时该工具返回一个
**JSON 数组**，包含与上文相同的逐候选对象——每个候选一条——而不是单个对象：

```json
[
  {
    "id": "3f4a1b2c-...",
    "summary": "Alice owns the infra repo",
    "type": "semantic",
    "operation": "ADD",
    "created_at": "2026-03-15T12:00:00Z"
  },
  {
    "id": "9c7d2e5f-...",
    "summary": "Deploys go through GitHub Actions",
    "type": "semantic",
    "operation": "ADD",
    "created_at": "2026-03-15T12:00:00Z"
  }
]
```

任何类型的提取失败（网络错误、超时、格式错误/空响应）都会透明地回退到当前的单对象
响应——提取永远不会阻塞或导致 `remember` 调用失败。任何假设 `remember` 始终返回单个
对象的调用方，都需要在启用 `extraction_enabled` 之前更新为区分数组与对象。

**示例：**

```json
// 存储架构决策（T0）
{
  "content": "Authentication uses JWT tokens signed with RS256. Public keys are rotated every 90 days and published at /.well-known/jwks.json",
  "type": "semantic",
  "tags": ["auth", "jwt", "architecture"],
  "importance": 0.9,
  "retention_tier": "T0"
}

// 存储会议结果（T2，自动分配）
{
  "content": "Sprint 14 retrospective: team agreed to add integration tests before merging new endpoints",
  "type": "episodic",
  "tags": ["sprint", "retrospective"],
  "source": "agent"
}

// 存储运维手册（通过 procedural 类型自动分配 T1）
{
  "content": "## Deployment Runbook\n1. Run `npm run build`\n2. Push to staging\n3. Run smoke tests\n4. Tag release\n5. Deploy to prod",
  "type": "procedural",
  "tags": ["deployment", "runbook"],
  "source": "import",
  "importance": 0.8
}
```

---

### `recall`——语义召回

按自然语言查询的语义（向量）相似度检索活跃记忆，可选按集合、类型、标签、日期范围或一跳链接过滤。在回答依赖早期会话的问题前优先使用 `recall`；当需要关键词、全文/混合模式或已归档记忆时，改用 [`search`](#search多模式搜索)。默认命名空间为 `global`。返回 `{ "results": [...], "truncated" }`。

**输入：**

| 参数 | 类型 | 是否必需 | 默认值 | 说明 |
|---|---|---|---|---|
| `query` | `string` | **是** | — | 召回查询。最多 500 字符。 |
| `namespace` | `string` | 否 | `"global"` | 要搜索的命名空间。 |
| `collection` | `string` | 否 | — | 过滤到特定集合。省略则搜索默认集合。 |
| `type` | `"episodic" \| "semantic" \| "procedural"` | 否 | — | 将结果过滤到特定记忆类型。下推到存储层，因此 `limit` 计算的是匹配的记忆数量。 |
| `tags` | `string[]` | 否 | — | 过滤到具有至少一个匹配标签的记忆（任意匹配）。下推到存储层，因此 `limit` 计算的是匹配的记忆数量。对调用方提供的标签和自动派生的标签一视同仁——详见[自动标记](#自动标记)。 |
| `limit` | `integer (1–20)` | 否 | `5` | 最大结果数量。 |
| `min_score` | `number (0–1)` | 否 | `0.6` | 最低余弦相似度得分，作用于 `semantic_score`（而非融合/调整后的 `score`）。低于此阈值的结果被排除。 |
| `after` | `string（ISO 8601 日期时间）` | 否 | - | 仅包含 `created_at >= after`（含边界）的记忆。按创建时间过滤，而非 `updated_at`。下推到存储层，使 `limit` 计算匹配的记忆数量。 |
| `before` | `string（ISO 8601 日期时间）` | 否 | - | 仅包含 `created_at <= before`（含边界）的记忆。按创建时间过滤，而非 `updated_at`。下推到存储层，使 `limit` 计算匹配的记忆数量。 |
| `follow_links` | `boolean` | 否 | `false` | 同时返回每条结果的单跳关联记忆（通过 `relate` 工具创建的边，双向，所有关系类型）。附加条目会标记 `linked_from`/`link_relation`/`link_direction`，便于客户端区分扩展出的关联记忆与直接相关的命中结果；参见下文的 `relate`。 |

**输出：**

```json
{
  "results": [
    {
      "id": "3f4a1b2c-...",
      "content": "Authentication uses JWT tokens signed with RS256...",
      "summary": "Authentication uses JWT tokens signed with RS256",
      "type": "semantic",
      "tags": ["auth", "jwt", "architecture"],
      "score": 0.87,
      "semantic_score": 0.87,
      "retention_tier": "T0",
      "expires_at": null,
      "expiring_soon": false,
      "created_at": "2026-01-01T00:00:00Z",
      "last_accessed": "2026-03-15T12:00:00Z",
      "origin": { "session_id": "sess-abc123", "tool": "claude-code", "repo": "BHGBrain", "branch": "main" },
      "confidence": 1.0
    }
  ],
  "truncated": false
}
```

每条结果还携带 `origin`/`confidence`（详见 `remember` 下的[内容溯源](#内容溯源)）——
如果写入该记忆时未提供 `origin`，则为 `null`；如果调用方省略了 `confidence`，则
使用按来源确定的默认值。

当 `follow_links: true` 时，每条基础结果的单跳关联记忆会追加在基础结果之后（不会
减少 `limit` 允许的基础结果数量），并对基础结果集及彼此之间去重，追加条目总数上限
为 `limit`。追加的条目携带 `score: 0`（占位符，而非相关性得分——与 `search` 的
`include_archived` 采用相同约定），以及 `linked_from`（基础结果的 id）、
`link_relation` 和 `link_direction`（若基础结果是该边的源端则为 `"outgoing"`，若是
目标端则为 `"incoming"`）。已归档的关联记忆会被跳过。

`results` 的组装会控制在 `defaults.max_response_chars`（默认 `50000`）字符预算内：
体积较大的结果（较长的 `content` 字段、较高的 `limit`）会逐条纳入，直到达到该字符
预算为止；`truncated: true` 表示为了保持在预算内而省略了末尾的结果——此时即便存在
更多匹配项，`results.length` 也可能小于 `limit`。这与 `min_score`/过滤条件收窄不
同，`recall` 无法将二者与结果本身就很少的情况区分开；如果调用方即便预算充足也需要
获取全部匹配项，应改为收窄查询或降低 `limit`。

---

### `forget`——删除记忆

通过 UUID 永久删除一条记忆及其向量，不归档，并创建审计日志条目。仅在用户要求删除特定记忆时使用；要删除整个集合，请使用 `collections` 的 `action: "delete"`。跨命名空间按 ID 查找记忆（无 `namespace` 参数）。返回 `{ "deleted", "id" }`。

**输入：**

| 参数 | 类型 | 是否必需 | 说明 |
|---|---|---|---|
| `id` | `string (UUID)` | **是** | 要删除的记忆 ID。 |

**输出：**

```json
{
  "deleted": true,
  "id": "3f4a1b2c-..."
}
```

如果 ID 不存在或已被归档，返回 `NOT_FOUND` 错误。

---

### `search`——多模式搜索

使用 `semantic`、`fulltext`（关键词/BM25）或 `hybrid`（默认）模式搜索记忆，可选设置 `include_archived: true` 以追加已归档摘要匹配项。需要精确词条、指定模式或已归档记忆时优先使用 `search`；需要带类型/标签过滤或关联邻居的语义检索时改用 [`recall`](#recall语义召回)。默认命名空间为 `global`。返回 `{ "results": [...], "degraded", "truncated" }`。

**输入：**

| 参数 | 类型 | 是否必需 | 默认值 | 说明 |
|---|---|---|---|---|
| `query` | `string` | **是** | — | 搜索查询。最多 500 字符。 |
| `namespace` | `string` | 否 | `"global"` | 要搜索的命名空间。 |
| `collection` | `string` | 否 | — | 过滤到特定集合。 |
| `mode` | `"semantic" \| "fulltext" \| "hybrid"` | 否 | `"hybrid"` | 搜索算法。 |
| `limit` | `integer (1–50)` | 否 | `10` | 最大结果数量。 |
| `include_archived` | `boolean` | 否 | `false` | 同时搜索已归档的记忆（参见[衰减、清理与归档](#衰减清理与归档)），按摘要/标签进行词条匹配：查询中每个以空白分隔的词条都必须匹配保留的摘要或标签（每个词条按不区分大小写的子串匹配）；不含词条的查询不返回任何结果。归档命中会追加在活跃结果之后，标记为 `archived: true`，且从不减少 `limit` 允许的活跃结果数量。归档命中不会记录访问。 |
| `after` | `string（ISO 8601 日期时间）` | 否 | - | 仅包含 `created_at >= after`（含边界）的记忆。按创建时间过滤，而非 `updated_at`。下推到向量/全文存储层——这是 `search` 的第一个下推过滤条件。 |
| `before` | `string（ISO 8601 日期时间）` | 否 | - | 仅包含 `created_at <= before`（含边界）的记忆。按创建时间过滤，而非 `updated_at`。下推到向量/全文存储层。 |

**输出：** 与 `recall` 相同的结构——`{ "results": [...], "truncated": false }`——但没有 `min_score` 关卡，支持最多 50 条结果，并多一个 `degraded` 字段（混合模式回退为纯全文搜索时为 `true`）。归档命中（当 `include_archived: true` 时）带有 `archived: true`，使用保留的摘要作为 `content`，且没有有意义的 `score`（它们是元数据词条匹配，而非排序结果）。`results` 遵循与上文 `recall` 相同的 `defaults.max_response_chars` 预算及 `truncated` 语义。

---

### `tag`——管理标签

为已有记忆添加或移除标签，或为其固定/取消固定 `memory://inject`，而不改变其内容或嵌入。用于在存储后整理和筛选记忆；更改可逆（`destructiveHint: false`）。跨命名空间按 ID 查找记忆。返回更新后的 `{ "id", "tags" }`。

**输入：**

| 参数 | 类型 | 是否必需 | 默认值 | 说明 |
|---|---|---|---|---|
| `id` | `string (UUID)` | **是** | — | 要打标签的记忆。 |
| `add` | `string[]` | 否 | `[]` | 要添加的标签。合并后总计最多 20 个标签。 |
| `remove` | `string[]` | 否 | `[]` | 要移除的标签。 |
| `pinned` | `boolean` | 否 | 保持不变 | 固定（`true`）或取消固定（`false`）该记忆，与标签无关——为注入固定提供的专用轻量开关，无需重新提交内容。省略该参数则固定状态保持不变。在命名空间已达到 `defaults.pin_limit_per_namespace` 时固定一个尚未固定的记忆会返回 `INVALID_INPUT`。 |

**输出：**

```json
{
  "id": "3f4a1b2c-...",
  "tags": ["auth", "architecture", "jwt"]
}
```

如果添加标签会超过 20 个标签的限制，或固定操作会超过 `defaults.pin_limit_per_namespace`，则返回 `INVALID_INPUT`。

---

### `collections`——管理集合

管理命名空间内的记忆集合（默认：`global`）。`action: "create"` 为 `remember` 或 `import` 注册集合；`action: "delete"` 删除集合（传入 `force: true` 可同时永久删除其中的记忆）。`create` 返回 `{ "ok", "namespace", "name" }`，`delete` 额外返回 `deleted_memory_count`。要列出集合并查看数量，请使用 [`collections_list`](#collections_list列出集合)。

**输入：**

| 参数 | 类型 | 是否必需 | 默认值 | 说明 |
|---|---|---|---|---|
| `action` | `"create" \| "delete"` | **是** | — | 要执行的操作。 |
| `namespace` | `string` | 否 | `"global"` | 命名空间上下文。 |
| `name` | `string` | `create`/`delete` 时必需 | — | 集合名称。最多 100 字符。 |
| `force` | `boolean` | 否 | `false` | 删除非空集合时必需（会删除所有记忆）。 |

**`create` 输出：**
```json
{ "ok": true, "namespace": "global", "name": "architecture" }
```

**`delete` 输出：**
```json
{ "ok": true, "namespace": "global", "name": "architecture", "deleted_memory_count": 10 }
```

**重要：** 在没有 `force: true` 的情况下删除非空集合会返回 `CONFLICT` 错误：
```json
{
  "error": {
    "code": "CONFLICT",
    "message": "Collection \"architecture\" is not empty (10 memories). Retry with force=true to delete all collection data.",
    "retryable": false
  }
}
```

---

### `collections_list`——列出集合

只读（`readOnlyHint: true`）。列出命名空间（默认：`global`）内的集合及其活跃记忆数量。可在创建集合前或选择 `remember`、`recall`、`search` 的 `collection` 过滤条件时使用。返回 `{ "collections": [{ "name", "count" }], "truncated" }`。

**输入：**

| 参数 | 类型 | 是否必需 | 默认值 | 说明 |
|---|---|---|---|---|
| `namespace` | `string` | 否 | `"global"` | 命名空间范围。 |

**输出：**
```json
{
  "collections": [
    { "name": "general", "count": 42 },
    { "name": "architecture", "count": 10 }
  ],
  "truncated": false
}
```

结果与 `recall` 的 `results` 一样在 `defaults.max_response_chars` 范围内
组装；`truncated: true` 表示对于集合数量异常多的命名空间，响应省略了末尾的集合。

---

### `category`——管理策略类别

设置或删除持久化策略类别——始终可用的上下文块，预先插入到每个 `memory://inject`
载荷中。要读取单个类别或列出所有类别，请使用只读工具
[`category_get`](#category_get读取策略类别)。

**输入：**

| 参数 | 类型 | 是否必需 | 说明 |
|---|---|---|---|
| `action` | `"set" \| "delete"` | **是** | 要执行的操作。 |
| `name` | `string` | **是** | 类别名称。最多 100 字符。 |
| `slot` | `"company-values" \| "architecture" \| "coding-requirements" \| "custom"` | 否（`set` 时默认 `"custom"`） | 类别槽类型。 |
| `content` | `string` | `set` 时必需 | 类别内容。最多 100,000 字符。 |

**`set` 输出：** 返回完整的类别记录（与带 `name` 的 `category_get` 相同）。原地覆盖现有内容，不保留先前内容快照。

**`delete` 输出：**
```json
{ "ok": true, "name": "coding-standards" }
```

---

### `category_get`——读取策略类别

只读（`readOnlyHint: true`）。提供 `name` 时读取该类别的完整内容；省略 `name`
时列出所有类别及 200 字符预览。可在用 `category` 应用或更新规则前查看现行规则。

**输入：**

| 参数 | 类型 | 是否必需 | 默认值 | 说明 |
|---|---|---|---|---|
| `name` | `string` | 否 | — | 要读取的类别名称。省略则列出所有类别。 |

**输出（带 `name`）：**
```json
{
  "name": "coding-standards",
  "slot": "coding-requirements",
  "content": "## Coding Standards\n\n- Use TypeScript strict mode\n...",
  "revision": 3,
  "updated_at": "2026-03-01T10:00:00Z"
}
```

**输出（不带 `name`）：**
```json
{
  "categories": [
    {
      "name": "coding-standards",
      "slot": "coding-requirements",
      "preview": "## Coding Standards\n\n- Use TypeScript strict mode...",
      "revision": 3,
      "updated_at": "2026-03-01T10:00:00Z"
    }
  ]
}
```

---

### `backup`——备份与恢复

创建、列出或恢复记忆备份。在默认的 `security.expose_admin_tools: false` 下，
MCP 和 REST 调用方只能使用 `create` 和 `list`；除非设置
`security.expose_admin_tools: true`，否则 `restore` 仅限 CLI
（`bhgbrain backup restore <path>`）使用（参见[运维工具暴露](#运维工具暴露)）。

**输入：**

| 参数 | 类型 | 是否必需 | 说明 |
|---|---|---|---|
| `action` | `"create" \| "list" \| "restore"`（运维工具关闭时为 `"create" \| "list"`） | **是** | 要执行的操作。 |
| `path` | `string` | `restore` 时必需 | 要恢复的备份文件：`backup list` 中的文件名或其完整路径。对于 MCP 和 REST 调用方，必须位于服务器的备份目录（`<data_dir>/backups`）内；CLI（`bhgbrain backup restore <path>`）接受任何可读路径。 |

对于 MCP 和 REST 调用方，`restore` 仅接受 `<data_dir>/backups` 内的常规文件
（纯文件名或完整路径）；目录之外的路径（通过 `..` 或符号链接）或非普通文件会在打开前
被拒绝并返回 `INVALID_INPUT`，无论外部路径是否存在，错误信息都相同。CLI 不受路径限制。

**`create` 输出：**
```json
{
  "path": "/home/user/.bhgbrain/backups/2026-03-15T12-00-00-000Z.bhgb",
  "size_bytes": 2048576,
  "memory_count": 1234,
  "created_at": "2026-03-15T12:00:00Z",
  "missing": false
}
```
每次 `create` 成功后都会自动执行备份文件保留策略（`backup.retention.max_count`/`max_age_days`）——参见[创建备份](#创建备份)。

**`list` 输出：**
```json
{
  "backups": [
    {
      "path": "...",
      "size_bytes": 2048576,
      "memory_count": 1234,
      "created_at": "2026-03-15T12:00:00Z",
      "missing": false
    }
  ]
}
```
`missing: true` 标记某条元数据行在磁盘上已无对应文件的备份，而不是将其呈现为可恢复的备份。

**`restore` 输出：**
```json
{
  "memory_count": 1234,
  "metadata_activated": true,
  "vector_reconciliation": {
    "status": "degraded",
    "state": "reconciling",
    "unsynced_vectors": 42,
    "message": "Restore activated SQLite metadata; vector reconciliation for the drifted subset is continuing in the background."
  }
}
```
当没有向量真正发生漂移、没有纯向量剩余项未清理、无需任何重新嵌入、且没有残留过期的 `vector_synced` 标记时（见上文），`vector_reconciliation.state` 为 `"reconciled"`；当一个有边界的后台任务正在重新嵌入漂移或缺失的子集，或仍有未清理的剩余项作为可重试工作时，为 `"reconciling"`；如果漂移/剩余项检测本身未能完成，则为 `"pending"`。参见[从备份恢复](#从备份恢复)。

---

### `bootstrap`——交互式引导

运行有状态的 10 节引导访谈，将档案记忆存入存储（默认命名空间：`profile`——向 `recall` 或 `search` 传入 `namespace: "profile"` 即可读取已存答案）。支持跨会话暂停/恢复。`start`/`submit` 返回当前/下一节的问题与进度（或完成摘要），`status` 返回 `{ "exists", ... }` 进度（`last_updated` 可为 null），`reset` 返回 `{ "section", "message", "memories_removed" }`。

**输入：**

| 参数 | 类型 | 是否必需 | 默认值 | 说明 |
|---|---|---|---|---|
| `action` | `"start" \| "submit" \| "status" \| "reset"` | **是** | - | 要执行的操作。 |
| `section` | `integer (1-10)` | submit/reset 时需要 | - | 要提交答案或重置的节号。 |
| `answers` | `string` | submit 时需要 | - | 该节的答案。最多 500,000 个字符。 |
| `namespace` | `string` | 否 | `"profile"` | 命名空间范围。 |
| `confirm` | `string` | reset 时需要 | - | 必须精确等于 `"RESET"`。缺失或错误的值不会改变任何存储数据。 |

**动作：**

- **`start`** —— 创建新会话或恢复现有会话。返回第一个未完成节的标题、问题和说明。
- **`submit`** —— 将答案作为离散记忆存储到给定节，将其标记为已完成，并返回下一节。
- **`status`** —— 返回进度概览：哪些节已完成、记忆数量、最后更新时间。
- **`reset`** —— **破坏性操作。** 永久删除某一节的所有记忆，并将其标记为待重新采集。需要提供 `confirm: "RESET"`；缺失或错误的值会被拒绝，且不会删除任何数据。

**输出（start）：**

```json
{
  "complete": false,
  "current_section": 1,
  "title": "Identity & Role",
  "questions": ["What is your full name...?", "..."],
  "instructions": "Answer the questions for Section 1: Identity & Role. Then call bootstrap with action: \"submit\", section: 1, and your answers.",
  "progress": { "complete": 0, "total": 10 }
}
```

**说明：**
- 会话持久化在 SQLite 中——客户端重启后依然存在。
- 每个命名空间一个会话。对已有会话调用 `start` 会恢复它。
- 向已完成的节提交答案会返回错误；请先使用 `reset`。

---

### `import`——批量档案导入

将 10 节 `profile` 或 `freeform` 文档导入为离散记忆，并拆分长文本。默认命名空间为 `profile`（向 `recall` 或 `search` 传入 `namespace: "profile"` 即可找到）。返回 `{ "dry_run", "format", "memories_created", "duplicates_skipped", "collections", "sections_processed"?, "sections_ignored"?, "previews"?（dry run）, "failed"?, "failures"? }`。

**输入：**

| 参数 | 类型 | 是否必需 | 默认值 | 说明 |
|---|---|---|---|---|
| `format` | `"profile" \| "freeform"` | **是** | - | `"profile"` 用于 10 节引导输出，`"freeform"` 用于任意 Markdown。 |
| `content` | `string` | **是** | - | 要导入的文档文本。最多 500,000 个字符。 |
| `namespace` | `string` | 否 | `"profile"` | 命名空间范围。 |
| `dry_run` | `boolean` | 否 | `false` | 为 `true` 时，返回将被存储内容的预览而不实际写入。 |

**输出：**

```json
{
  "dry_run": false,
  "format": "profile",
  "memories_created": 24,
  "duplicates_skipped": 2,
  "collections": ["identity", "goals", "entities", "..."],
  "sections_processed": 10
}
```

**说明：**
- `format: "profile"` 识别 `## N.` 节标题，并将每一节映射到正确的集合、层级、类型、重要性和标签。
- `format: "freeform"` 按标题和段落边界拆分，使用默认元数据（集合：`general`，层级：`T2`）。
- 去重通过现有写入管道生效——重复导入相同内容会返回 `NOOP`，但与现有记忆相近、使其失效或与其矛盾的内容可能触发 `DELETE` 或 `UPDATE`（覆盖），因此 `import` 标注为 `destructiveHint: true`（可先用 `dry_run: true` 预览）。
- `dry_run: true` 返回记忆预览且不产生任何写入：

  ```json
  {
    "dry_run": true,
    "format": "profile",
    "memories_created": 1,
    "duplicates_skipped": 0,
    "collections": ["identity"],
    "sections_processed": 1,
    "sections_ignored": [11],
    "previews": [
      { "content_snippet": "My name is Ada Lovelace...", "collection": "identity", "type": "semantic", "retention_tier": "T0", "tags": ["identity", "role", "profile"], "section": 1 }
    ]
  }
  ```
- 编号超出 10 个存储映射节范围的标题（例如按旧的 12 节模板编写的文档）不会被静默丢弃——其编号会记录在 `sections_ignored` 中，让你知道内容被跳过而不是在毫无提示的情况下丢失。
- 如果 [`remember`](#remember存储记忆) 因内容超过 `pipeline.long_content_threshold_chars` 而拒绝了你的内容，改用 `format: "freeform"` 的 `import`——它会按标题/段落边界拆分文档并独立嵌入每个片段，从而避开 `remember` 的阈值所防范的单一混合向量问题。
- 解析出的片段若长于 `import.max_chunk_chars`（默认 `8000`），会被确定性地按该字符数硬拆分为多块，而不是作为一个超长片段被嵌入或被直接拒绝——每一块仍会成为独立的记忆候选项。
- 若拆分后的片段总数超过 `import.max_chunks`（默认 `500`），整次调用——无论是否为 dry run——都会在发起任何嵌入服务调用之前，以 `INVALID_INPUT` 被拒绝，并说明实际片段数与配置的上限。
- 解析出的片段会按 `import.embedding_batch_size`（默认 `100`）分批向嵌入服务商请求向量，而不是每个片段单独请求一次，因此出站请求数会随片段数/批大小扩展，而非片段数本身。若整批嵌入请求失败，这些片段并不会因此丢失——每个片段会回退为通过正常写入流程单独嵌入。
- 若某个片段彻底写入失败（其每个提取候选都被拒绝），不会中止本次导入的其余部分：该片段会计入 `failed` 字段，并在 `failures` 数组中列出详情（`[{ "chunk_index": 4, "error": "..." }]`），两者仅在至少有一个片段失败时才会出现。

---

### `revisions`——回退记忆版本历史

将某条记忆的内容回退到某个历史版本。命名空间可见性的解析方式与 `forget`、`tag` 相同（先按 ID 查找该记忆）。只有 T0 记忆会累积版本——参见 [T0 版本历史](#t0-版本历史)。要读取版本历史，请使用只读工具 [`revisions_list`](#revisions_list列出记忆版本)。

**输入：**

| 参数 | 类型 | 是否必需 | 默认值 | 说明 |
|---|---|---|---|---|
| `action` | `"revert"` | **是** | - | 要执行的操作。 |
| `id` | `string (UUID)` | **是** | - | 记忆 ID。 |
| `revision` | `number` | **是** | - | 要回退到的版本号。 |

**输出：**

```json
{
  "id": "3f4a1b2c-...",
  "revision": 1,
  "content": "恢复后的内容"
}
```

**说明：**
- 回退通过与 `remember` 的 UPDATE 去重路径相同的流程恢复目标版本的内容：生成新的校验和、重新嵌入向量、重新写入 Qdrant。**仅当记忆为 T0 时**，回退前的内容才会作为一条新的历史记录追加保留（`StorageManager.updateMemory` 只为 T0 保存先前内容）；回退非 T0 记忆（例如经 `bhgbrain tier set` 降级后）会覆盖当前内容且不留快照，因此 `revisions` 标注为 `destructiveHint: true`。
- `REVISE` 审计事件会记录来源版本号，与写入管道在普通 T0 内容变更时记录的通用 REVISE 事件相区分。
- 回退需要嵌入提供方可用——如果不可用，回退会以 `EMBEDDING_UNAVAILABLE` 失败，且记忆保持完全不变（不会发生部分写入，也不会造成向量不同步）。
- 回退到该记忆不存在的版本号会返回 `NOT_FOUND`。

---

### `revisions_list`——列出记忆版本

只读（`readOnlyHint: true`）。按从新到旧的顺序列出某条记忆的版本历史，包含每个版本的完整历史内容。在使用 `revisions` 的 `action: "revert"` 前调用它来选择版本号。返回 `{ "id", "revisions": [...], "truncated" }`。

**输入：**

| 参数 | 类型 | 是否必需 | 默认值 | 说明 |
|---|---|---|---|---|
| `id` | `string (UUID)` | **是** | - | 记忆 ID。 |

**输出：**

```json
{
  "id": "3f4a1b2c-...",
  "revisions": [
    { "id": 2, "memory_id": "3f4a1b2c-...", "revision": 2, "content": "...", "updated_at": "2026-03-15T12:00:00.000Z", "updated_by": "client-a" },
    { "id": 1, "memory_id": "3f4a1b2c-...", "revision": 1, "content": "...", "updated_at": "2026-03-10T09:00:00.000Z", "updated_by": "client-a" }
  ],
  "truncated": false
}
```

从未发生过内容变更的记忆会返回空的 `revisions` 数组，而不是错误。
结果与上文 `recall` 的 `results` 一样在 `defaults.max_response_chars`
范围内组装：每个版本都携带完整的历史 `content`，而 `revisions_per_memory_max`
可以配置为不设上限，因此历史较长的记忆可能超出预算——此时 `truncated: true`
表示响应省略了末尾（较旧）的版本。

---

### `review`——处置审阅队列与恢复归档

处置 T1 审阅队列中的记忆（`keep`/`archive`）并恢复归档记录（`restore`）。要列出待审阅的记忆，请使用只读工具 [`review_list`](#review_list列出审阅队列)。内容修订功能有意不在此处重复实现——请使用 `remember` 的 UPDATE 路径。

**输入：**

| 参数 | 类型 | 是否必需 | 默认值 | 说明 |
|---|---|---|---|---|
| `action` | `"keep" \| "archive" \| "restore"` | **是** | - | 要执行的操作。 |
| `id` | `string (UUID)` | **是** | - | 记忆 ID。对 `restore` 而言，是用于在归档中查找的原始记忆 ID。 |

**输出（`action: "keep"`）：**

```json
{
  "id": "3f4a1b2c-...",
  "review_due": "2027-03-01T00:00:00.000Z",
  "expires_at": "2027-03-01T00:00:00.000Z"
}
```

确认该记忆仍然准确：按该记忆所在层级的生命周期策略（复用 `remember` 与访问驱动晋升所用的同一套计算）同时延长 `review_due` 和 `expires_at`，无论 `sliding_window_enabled` 如何设置——显式的人工确认会获得完整的延长，即便被动的滑动窗口续期已被禁用。记录一条注明"审阅确认"的 `REVISE` 审计事件。若记忆不存在则返回 `NOT_FOUND`。

**输出（`action: "archive"`）：**

```json
{ "id": "3f4a1b2c-...", "archived": true }
```

让该记忆经过与 GC 相同的归档转换：删除其向量和链接，在 `memory_archive` 仅保留摘要、标签、层级和访问统计（**不**保留完整 `content`）后，从 `memories` 中删除其记录行，并记录一条 `ARCHIVE` 审计事件。若该 ID 从未存在过则返回 `NOT_FOUND`，若已被归档则返回 `CONFLICT`。由于完整内容无法通过服务器工具恢复，`review` 标注为 `destructiveHint: true`。

**输出（`action: "restore"`）：**

```json
{
  "id": "9c2e5f10-...",
  "restored_from": "3f4a1b2c-...",
  "archive_id": 42,
  "restored": true
}
```

根据归档记录中保留的摘要和标签，在原始层级重新创建一条活跃记忆——这是一个**带溯源信息的存根**，而非原样复活：原始内容和向量从未被保留，因此恢复后记忆的内容就是其归档摘要，标签为原始标签加上一个 `restored-from-archive` 标记标签，并重新生成嵌入以便参与搜索。归档记录行会被保留（不会删除），这与 CLI 的 `archive restore` 不同。记录一条关联归档来源的 `RESTORE` 审计事件。若给定 ID 没有对应的归档记录则返回 `NOT_FOUND`。

---

### `review_list`——列出审阅队列

只读（`readOnlyHint: true`）。按到期时间从早到晚列出命名空间（默认：`global`）内到期待审阅的未归档 T1 记忆，支持游标分页。用于查找需要通过 `review` 执行 `keep` 或 `archive` 的记忆。返回 `{ "items": [...], "cursor" }`。

**输入：**

| 参数 | 类型 | 是否必需 | 默认值 | 说明 |
|---|---|---|---|---|
| `days` | `integer (0–3650)` | 否 | `0` | 超出"现在到期"之外的提前提醒天数窗口。`0` 表示仅返回已到期的记忆。 |
| `namespace` | `string` | 否 | `"global"` | 命名空间范围。 |
| `limit` | `integer (1–100)` | 否 | `20` | 分页大小。 |
| `cursor` | `string` | 否 | — | 上一次 `review_list` 调用返回的分页游标。 |

**输出：**

```json
{
  "items": [
    {
      "id": "3f4a1b2c-...",
      "namespace": "global",
      "collection": "general",
      "summary": "支付服务的部署手册",
      "tags": ["deployment", "runbook"],
      "retention_tier": "T1",
      "review_due": "2026-03-01T00:00:00.000Z",
      "expires_at": "2026-03-01T00:00:00.000Z"
    }
  ],
  "cursor": "2026-03-01T00:00:00.000Z|3f4a1b2c-..."
}
```

返回的是 `review_due` 在"现在 + `days`"或之前的未归档 T1 记忆，按到期时间从早到晚排列。当一页返回的条目少于 `limit` 时 `cursor` 为 `null`；将其作为 `cursor` 输入传回可获取下一页。

---

### `feedback`——记录召回结果的有用程度

记录之前由 `recall` 或 `search` 返回的某条记忆是否真正有用，作为一条不可变事件写入
与该记忆关联的专用 `recall_feedback` 表。**此版本纯粹是附加性的**：它不会影响排序、
生命周期，也不会影响任何 `recall`/`search`/`review` 的结果——目前没有聚合、没有读取
/列表接口，也没有与排序或生命周期的耦合。收集这些事件是为了让未来的变更可以依据实际
证据而非凭观察选定的默认值来调整 `search.ranking` 的权重、衰减速率和去重阈值。

**输入：**

| 参数 | 类型 | 是否必需 | 默认值 | 说明 |
|---|---|---|---|---|
| `id` | `string (UUID)` | **是** | - | 来自先前 `recall`/`search` 结果的记忆 ID。 |
| `useful` | `boolean` | **是** | - | 该结果是否有用。 |
| `query` | `string`（最多 500 字符） | 否 | - | 产生该结果的查询文本，保留供未来分析使用，不会与任何先前的调用进行校验。 |
| `score` | `number (0-1)` | 否 | - | 调用方观察到的该结果的分数，保留供未来分析使用。 |

**输出：**

```json
{
  "id": "3f4a1b2c-...",
  "useful": true,
  "recorded_at": "2026-03-01T00:00:00.000Z"
}
```

以与 `tag`/`forget` 相同的方式查找记忆（仅活跃行），若不存在则返回 `NOT_FOUND`，
包括仅存在于归档中的 ID。`query`/`score` 会按原样存储——省略时为 `null`，绝不会
使用虚构的默认值——并且不会与任何真实的先前 `recall`/`search` 调用进行交叉校验，
这与 `tag`/`forget` 对调用方提供的任意 `id` 所采用的信任模型相同。同一条记忆的多次
反馈事件会各自作为独立的行保留；不会有任何一次覆盖更早的记录。记录反馈永远不会
修改被引用记忆自身的字段（`access_count`、`importance`、`retention_tier`、
`review_due`、`updated_at` 均保持不变）。

---

### `relate`——用类型化的边连接记忆

用类型化、有向的边连接记忆——这是与写入流水线自动生成的 `merged_from` 替换指针
（`relate` 不会改动它）并存的一种通用、由调用方声明的关系。支持五种关系类型：
`refines`、`contradicts`、`derived_from`、`about_same_entity`、`follows`。边以有向
方式存储（`from_id` → `to_id`），但 `relate_list` 和 `recall` 的 `follow_links`（见上文）
都会遍历两个方向，因此概念上对称的关系（`contradicts`、`about_same_entity`）在实践
中表现为对称。`add` 和 `remove` 都可以通过相反操作撤销，因此 `relate` 为
`destructiveHint: false`。要列出边，请使用只读工具
[`relate_list`](#relate_list列出记忆链接)。

**输入：**

| 参数 | 类型 | 是否必需 | 默认值 | 说明 |
|---|---|---|---|---|
| `action` | `"add" \| "remove"` | **是** | — | 要执行的操作。 |
| `from_id` | `string (UUID)` | **是** | — | 源记忆 ID。 |
| `to_id` | `string (UUID)` | **是** | — | 目标记忆 ID，必须与 `from_id` 不同。 |
| `relation` | `"refines" \| "contradicts" \| "derived_from" \| "about_same_entity" \| "follows"` | **是** | — | 边的类型。 |

**输出（`action: "add"`）：**

```json
{
  "id": 42,
  "namespace": "global",
  "from_id": "3f4a1b2c-...",
  "to_id": "9c2e5f10-...",
  "relation": "refines",
  "created_at": "2026-03-01T00:00:00.000Z",
  "created": true
}
```

幂等：重复添加与已存在的边完全相同（相同的 `from_id`、`to_id` 和 `relation`）的边，
会返回已存在的那一行并附带 `created: false`，而不是报错或创建重复项。若两条记忆中
任一不存在则返回 `NOT_FOUND`；若 `from_id === to_id` 或两条记忆属于不同的命名空间，
则返回 `INVALID_INPUT`（同一命名空间内跨集合建立链接是允许的）。

**输出（`action: "remove"`）：**

```json
{ "removed": true, "from_id": "3f4a1b2c-...", "to_id": "9c2e5f10-...", "relation": "refines" }
```

删除指定的边（可通过 `add` 重新创建）。若该边不存在则返回 `NOT_FOUND`。

删除一条记忆（通过 `forget`，或 `review` 的 `archive` 操作）会级联删除所有引用它的
边，因此 `memory_links` 中不会留下指向已不存在记忆的悬空引用。`relate` 不会记录新的
`AuditOperation`——边表本身，配合每一行的 `created_at`/`created_by`，就是持久化的
记录。

---

### `relate_list`——列出记忆链接

只读（`readOnlyHint: true`）。列出连接到某条记忆的类型化边，默认包含两个方向，可选按 `relation` 或 `direction` 过滤。适用于活跃和已归档记忆。返回 `{ "id", "links": [...] }`。

**输入：**

| 参数 | 类型 | 是否必需 | 默认值 | 说明 |
|---|---|---|---|---|
| `id` | `string (UUID)` | **是** | — | 要列出其边的记忆。 |
| `relation` | `"refines" \| "contradicts" \| "derived_from" \| "about_same_entity" \| "follows"` | 否 | — | 可选的边类型过滤。 |
| `direction` | `"from" \| "to" \| "both"` | 否 | `"both"` | 按相对于 `id` 的方向过滤边。 |

**输出：**

```json
{
  "id": "3f4a1b2c-...",
  "links": [
    {
      "id": 42,
      "from_id": "3f4a1b2c-...",
      "to_id": "9c2e5f10-...",
      "relation": "refines",
      "direction": "outgoing",
      "created_at": "2026-03-01T00:00:00.000Z",
      "created_by": "c1"
    }
  ]
}
```

返回涉及 `id` 的所有边，除非 `direction` 加以限制，否则两个方向都会返回，每条边标
记为 `outgoing`（`id` 是 `from_id`）或 `incoming`（`id` 是 `to_id`）。使用包含已归
档记忆的查找方式，因此即将被归档的记忆的边仍然可以被列出。若 `id` 不存在则返回
`NOT_FOUND`。

---

### `repair`——恢复 SQLite 行、迁移过期嵌入标记，或校验未同步向量

从外部来源修复本地状态。`mode: "from-qdrant"`（默认）从 Qdrant 恢复记忆到本地
SQLite 数据库——用于多设备设置、数据丢失恢复或新设备接入。`mode: "re-embed"`
迁移那些嵌入标记与当前 `embedding.provider`/`embedding.model` 不一致的记忆——参见
[嵌入模型迁移](#嵌入模型迁移)。`mode: "reconcile"` 会针对 Qdrant 重新校验被标记为
`vector_synced = 0` 的记忆：向量已存在且校验和/嵌入标记匹配的行会直接翻转标记而无需
重新嵌入，只有真正缺失的向量才会被重新嵌入——这是在运行中的数据库上清理过期未同步
标记的产品化路径（例如从带有这些标记的备份镜像恢复之后）。另参见[修复与恢复](#修复与恢复)。

> **运维操作：** 除非设置 `security.expose_admin_tools: true`（默认 `false`），
> 否则对 MCP 和 REST 调用方隐藏。请在命令行运行 `bhgbrain repair --from-qdrant`、
> `bhgbrain repair --re-embed` 或 `bhgbrain repair --reconcile`（参见[运维工具暴露](#运维工具暴露)）。

**输入：**

| 参数 | 类型 | 是否必需 | 默认值 | 说明 |
|---|---|---|---|---|
| `mode` | `"from-qdrant" \| "re-embed" \| "reconcile"` | 否 | `"from-qdrant"` | 要执行的修复操作。 |
| `dry_run` | `boolean` | 否 | `false` | 为 `true` 时，报告将发生的变化但不做任何更改。 |
| `device_id` | `string` | 否 | — | （仅 `from-qdrant`）过滤恢复范围到由特定设备创建的记忆。与 `all_devices` 互斥。 |
| `all_devices` | `boolean` | 否 | `false` | （仅 `from-qdrant`）显式恢复所有设备的记忆。与 `device_id` 互斥。这也是两个字段都未提供时的默认行为。 |
| `include_legacy` | `boolean` | 否 | `false` | （仅 `re-embed`）同时重新嵌入完全没有嵌入标记的旧行，而不仅仅是标记为不同模型的行。 |
| `batch_size` | `number` | 否 | `50` | （`re-embed`、`reconcile`）每批处理的记忆数（1-500）。 |

**输出（`mode: "from-qdrant"`）：**

```json
{
  "dry_run": false,
  "all_devices": true,
  "device_id_filter": null,
  "collections_scanned": 2,
  "points_scanned": 47,
  "already_in_sqlite": 12,
  "skipped_no_content": 3,
  "recovered": 32
}
```
传入 `device_id` 时，`device_id_filter` 为该 ID、`all_devices` 为 `false`，并由 `skipped_device_filter` 报告被过滤跳过的点数。`errors` 为空时省略；当某页或某行失败时，为错误字符串数组（`["Failed to insert ...: ..."]`）。

**注意事项：**
- 只有 Qdrant payload 中包含 `content` 的点才能被恢复。1.3 之前不包含 Qdrant 内容的记忆会被报告为 `skipped_no_content`。
- 恢复的记忆保留其 Qdrant payload 中的原始 `device_id`。如果 payload 中不存在 `device_id`，则使用本地设备的 ID。
- 恢复的记忆还会保留其源向量原本携带的嵌入身份（如果有），而不会声称自己拥有当前配置的身份——恢复操作是为已有向量重建元数据，而不是生成新向量。
- 同时传入 `device_id` 和 `all_devices: true` 将被拒绝，视为无效输入。
- 恢复后，如需要请运行 `npm run build` 并重启服务器。恢复的记忆可立即用于搜索和召回。

**输出（`mode: "re-embed"`，`dry_run: true`）：**

```json
{
  "mode": "re-embed",
  "dry_run": true,
  "active_identity": "openai/text-embedding-3-small@1536",
  "expected_identity": "openai/text-embedding-3-large@3072",
  "include_legacy": false,
  "would_re_embed": 118
}
```

（尚未采用任何身份时，`expected_identity` 为 `null`。）

**输出（`mode: "re-embed"`，`dry_run: false`）：**

```json
{
  "mode": "re-embed",
  "dry_run": false,
  "active_identity": "openai/text-embedding-3-small@1536",
  "include_legacy": false,
  "updated": 118,
  "failed": 0,
  "remaining": 0,
  "bound_reached": false,
  "converged": true
}
```

**注意事项：**
- 选择依据是标记本身，因此被中断的运行可以安全续跑——已经用当前身份重新标记的行在下一次调用时会自动不再匹配。
- 单条记忆的 embed/upsert 失败会被隔离（计入 `failed`，留待后续运行处理），而不会中止整个批次。
- `converged: true` 表示（在请求的 `include_legacy` 范围内）已不再有标记过期的行；存储层的期望身份会随之更新，`embedding` 健康降级会立即解除，无需重启。
- 无论 `security.expose_admin_tools` 如何设置，均可通过 CLI 使用：`bhgbrain repair --re-embed [--include-legacy] [--batch-size <n>] [--dry-run]`。

**输出（`mode: "reconcile"`，`dry_run: true`）：**

```json
{
  "mode": "reconcile",
  "dry_run": true,
  "unsynced_vectors": 24
}
```

**输出（`mode: "reconcile"`，`dry_run: false`）：**

```json
{
  "mode": "reconcile",
  "dry_run": false,
  "verified": 22,
  "re_embedded": 2,
  "failed": 0,
  "remaining": 0,
  "bound_reached": false
}
```

**说明：**
- `verified` 统计的是那些在 Qdrant 中已存在的向量得到确认（校验和与嵌入标记均匹配）、并因此翻转了 `vector_synced` 标记的行——这些行没有产生任何嵌入提供商调用（在翻转标记之前，还会先写入该点当前的元数据载荷，因此因元数据刷新失败而过期的载荷会被刷新，而不是被翻转后的标记掩盖）。
- `re_embedded` 统计的是向量确实缺失或已漂移、并在同一轮运行中基于 SQLite 内容重建的行。
- `failed` 仅统计重建轮次未能重新嵌入的行：校验轮次中读取标记失败的行保持未同步状态，并会在同一轮运行中被重建轮次重试，因此绝不会被重复计数。
- 校验轮次是有边界的（批次大小、时间与批次数量上限），且可断点续传：被中断的运行会在下次调用时简单地从剩余的未同步行继续。两个轮次共享同一份 60 秒预算，但校验轮次最多只能使用其中一半——随后的重建轮次始终至少获得 30 秒，因此真正需要重建的行会在同一次运行中被重建，而不是把整个预算都花在下次调用会原样重复的戳记读取上。进度会汇报两个轮次的整体进度。
- 无论 `security.expose_admin_tools` 如何设置，均可通过 CLI 使用：`bhgbrain repair --reconcile [--batch-size <n>] [--dry-run]`。

---

### `consolidate`——发现并合并重复记忆簇

发现并合并近似重复的**已存在**记忆——弥补写入时去重留下的读取侧缺口。去重（参见[去重](#去重)）只会将新写入的内容与已存储的内容比较；从不回头审视已经存在的记忆之间的关系。导入操作，以及降级窗口期的写入（嵌入服务提供方故障时回退到更宽松的校验和/Jaccard 启发式算法），都会在结构上留下写入时去重无法事后捕获的近似重复项。`action: "list"` 使用有界、分页的逐点相似度查询（绝不进行完整的两两全量扫描）在单个命名空间/集合内扫描近似重复记忆簇；`action: "merge"` 将一个由人工明确挑选的簇合并到一条目标记忆，逐条来源复用 `review` 工具归档动作所使用的同一归档转换逻辑。不存在自动或计划性的合并路径——`merge` 始终要求显式提供 `target_id` 和 `source_ids`。

**输入：**

| 参数 | 类型 | 是否必需 | 默认值 | 说明 |
|---|---|---|---|---|
| `action` | `"list" \| "merge"` | **是** | - | 要执行的操作。 |
| `namespace` | `string` | 否 | `"global"` | 命名空间范围。 |
| `collection` | `string` | 否 | `"general"` | 集合范围。簇永远不会跨集合。 |
| `cursor` | `string` | 否 | - | （仅 `list`）上一次 `list` 调用返回的分页游标。 |
| `min_cluster_size` | `integer (>= 2)` | 否 | `2` | （仅 `list`）小于此值的簇会从结果中剔除。 |
| `target_id` | `string (UUID)` | `merge` 必需 | - | 所有来源记忆将合并入的目标记忆。内容和嵌入向量保持不变。 |
| `source_ids` | `array<string (UUID)>` | `merge` 必需 | - | 将被合并入 `target_id` 并归档的记忆 ID 列表。不得包含 `target_id`。 |

**输出（`action: "list"`）：**

```json
{
  "clusters": [
    {
      "members": [
        {
          "id": "3f4a1b2c-...",
          "summary": "支付服务的部署手册",
          "tags": ["deployment", "runbook"],
          "importance": 0.7,
          "access_count": 4,
          "updated_at": "2026-02-01T00:00:00.000Z"
        },
        {
          "id": "9c2e5f10-...",
          "summary": "支付服务部署手册（v2）",
          "tags": ["deployment"],
          "importance": 0.5,
          "access_count": 1,
          "updated_at": "2026-01-15T00:00:00.000Z"
        }
      ],
      "suggested_target": "3f4a1b2c-..."
    }
  ],
  "cursor": null
}
```

在被扫描的这一页内，只要两条记忆之间的相似度边达到或超过 `consolidation.similarity_threshold`（默认 `0.9`——刻意低于写入时去重的 UPDATE 阈值，因此 `list` 会呈现出那些去重机制本身不会自动合并的候选项），就会被归入同一个簇。`suggested_target` **仅是提示**：取 `importance` 最高的成员（若相同则比较 `access_count`，再相同则取 `updated_at` 最新的一个）。`merge` 从不据此自动推断 `target_id`——调用方必须显式指定。当被扫描的这一页小于 `consolidation.max_scan_per_call` 时，`cursor` 为 `null`；否则将其传回以便跨多次调用继续扫描。

扫描到的一页所需的近邻查询，最多以 `consolidation.neighbor_discovery_concurrency`
（默认 `8`）个并发执行——加以限制，使一大页既不会逐个串行查询，也不会一次性并发触发整页
的查询。若 `consolidation.neighbor_discovery_deadline_ms`（默认 `10000`）已过而扇出仍
未完成，`list` 会提前返回一个非空的 `cursor`，从最后一个已解析近邻的成员之后继续——被
截止时间挡在外面的成员本次调用不会被归入任何簇，会在下一次使用该 cursor 调用 `list`
时（重新进行近邻查询）被继续处理。

**输出（`action: "merge"`）：**

```json
{ "target_id": "3f4a1b2c-...", "merged": ["9c2e5f10-..."], "failed": [], "failures": [] }
```

成功后，目标记忆的 `tags` 会变为其自身标签与所有来源标签的并集，其 `importance` 会变为目标与所有来源中的最大值，其 `merged_from` 字段会记录每一个被合并的来源 ID（以逗号连接，并追加在此前已有的值之后——一条记忆在其生命周期内可以多次成为合并目标）。每个来源都会通过与 `review` 工具 `archive` 动作相同的转换流程归档：移除向量和链接，仅在 `memory_archive` 中保留摘要/标签/层级，并记录一条 `ARCHIVE` 审计事件，其中 `action: "consolidate"`，`merged_into` 指向目标记忆。目标原有的 `tags`/`importance` 也不会保留快照，因此 `consolidate` 标注为 `destructiveHint: true`——完整来源内容无法通过服务器工具恢复（`review restore` 只返回摘要存根）。如果 `target_id` 出现在 `source_ids` 中，或某个来源与目标不属于同一命名空间/集合，请求会以 `INVALID_INPUT` 被拒绝（此时不会归档任何内容）；如果某个来源 ID 从未存在过，则返回 `NOT_FOUND`。已归档的来源会被静默跳过而非拒绝，因此对部分成功的合并重试是安全的。若某个来源在归档过程中途失败，响应中的 `merged`/`failed` 数组会区分成功与失败的部分——失败的来源保持存活状态，不会出现既归档又未删除的情况。

---

## Docker

BHGBrain 提供官方 Docker 支持，具有两种部署模式：自托管 Qdrant（sidecar 容器）和 Qdrant Cloud（外部模式）。

### 快速开始

```bash
# 1. 复制并配置环境变量（可选——缺少 .env 不再会导致启动中止；
#    但嵌入功能仍需要 OPENAI_API_KEY）。
cp .env.example .env
# 编辑 .env，填入 OPENAI_API_KEY 及其他设置

# 2a. 自托管 Qdrant（包含 Qdrant sidecar）
docker compose --profile self-hosted up

# 2b. Qdrant Cloud（无 sidecar，在 .env 中配置 BHGBRAIN_QDRANT_URL）
docker compose up
```

服务器默认监听 `http://localhost:3721`（默认仅发布到宿主机回环地址）。使用以下命令检查健康状态：

```bash
curl http://localhost:3721/health/live
```

容器自身的 `HEALTHCHECK` 出于同样原因探测 `/health/live`：它在没有任何凭据的情况下运
行，而完整诊断快照 `/health` 需要 Bearer 认证（参见[健康状态与指标](#健康状态与指标)）。

### 安全默认值

容器将 API 绑定到 `0.0.0.0` 以便发布的端口可访问，并且**默认启用认证**：

- 如果未设置 `BHGBRAIN_TOKEN`，入口脚本会在首次运行时**生成一个 Bearer token**，并将其持久化到 `/data/bhgbrain-token`（文件权限仅限属主访问）。token 的值本身永远不会写入容器日志——只会记录它保存的路径——因此仅凭 `docker compose logs` 永远无法泄露有效凭据。可通过以下方式获取：

  ```bash
  docker compose exec bhgbrain cat /data/bhgbrain-token
  ```

- 通过在 `.env` 中设置 `BHGBRAIN_TOKEN` 来提供你自己的稳定 token：

  ```bash
  echo "BHGBRAIN_TOKEN=$(openssl rand -hex 24)" >> .env
  ```

- 发布的端口映射到宿主机回环地址（`127.0.0.1:3721:3721`），因此默认情况下 API 无法从局域网访问。要对外暴露，请修改 `docker-compose.yml` 中的映射。

- `self-hosted` profile 中的 Qdrant sidecar 出于同样的原因也仅绑定到回环地址（`127.0.0.1:6333:6333`）——该技术栈中 Qdrant 没有配置任何身份验证，否则局域网内的任何人都能访问每一个存储的向量/负载数据。仅在你自己的认证反向代理/防火墙之后才扩大其端口映射。

- 若要刻意在**不启用认证**的情况下运行，设置 `BHGBRAIN_ALLOW_UNAUTHENTICATED=true`（服务器会记录警告；不建议用于非回环绑定）。

容器同时以非 root 用户（`node`）运行。

镜像还设置了 `NODE_ENV=production` 作为纵深防御手段（同时减少 Express 开发模式的开销）。
这并不是错误响应不泄露堆栈跟踪的关键所在——真正保证这一点的是终端 JSON 错误中间件，
它在任何环境（容器与否）下都生效——但无论如何，这对运行时镜像来说都是一个合理的默认值。

### Compose 配置文件

| 命令 | 运行内容 |
|---------|-----------|
| `docker compose --profile self-hosted up` | BHGBrain + Qdrant sidecar（端口 6333） |
| `docker compose up` | 仅 BHGBrain（通过环境变量连接 Qdrant Cloud） |

### Docker 环境变量

以下 `BHGBRAIN_*` 环境变量在设置时会覆盖 `/data/config.json`（`$BHGBRAIN_DATA_DIR/config.json`）中的值。其他所有设置——例如 `embedding.provider`、`embedding.azure.resource_name`、`llm.base_url` 或 `security.expose_admin_tools`——只能通过文件配置：请编辑 `/data/config.json` 并重启容器。

| 变量 | 配置字段 | 容器内默认值 | 说明 |
|----------|-------------|---------------------|-------------|
| `BHGBRAIN_DATA_DIR` | `data_dir` | `/data` | 容器卷路径 |
| `BHGBRAIN_HTTP_HOST` | `transport.http.host` | `0.0.0.0` | 绑定地址 |
| `BHGBRAIN_HTTP_PORT` | `transport.http.port` | `3721` | HTTP 端口 |
| `BHGBRAIN_QDRANT_MODE` | `qdrant.mode` | `embedded` | `embedded` 或 `external` |
| `BHGBRAIN_QDRANT_URL` | `qdrant.external_url` | — | Qdrant 端点 URL |
| `BHGBRAIN_REQUIRE_LOOPBACK` | `security.require_loopback_http` | `false` | 回环限制 |
| `BHGBRAIN_ALLOW_UNAUTHENTICATED` | `security.allow_unauthenticated_http` | `false` | 跳过认证检查 |
| `BHGBRAIN_LOG_LEVEL` | `observability.log_level` | `info` | 日志详细程度 |

此外还有现有的运行时变量：`OPENAI_API_KEY`、`BHGBRAIN_TOKEN`、`QDRANT_API_KEY`、`BHGBRAIN_DEVICE_ID`。

### 卷

`/data` 卷（`BHGBRAIN_DATA_DIR`）在容器重启之间持久化 SQLite 数据库（`brain.db`）、`config.json`、备份（`backups/`）和生成的 bearer 令牌（`bhgbrain-token`）。由于镜像未传入 `--config`，**`/data/config.json`** 既在首次启动时写入，也在之后每次启动时读取——请编辑 `/data/config.json`（通过主机绑定挂载如 `/opt/bhgbrain/data/config.json`，或在容器内编辑）并重启容器，使文件中的设置生效。

### 首次运行时的引导

当容器以空的 `/data` 卷启动，并连接到一个已经存有记忆的 Qdrant 实例时，BHGBrain 会通过 `bootstrapFromQdrant()` 自动将本地 SQLite 数据库从 Qdrant 中回填。无需手动执行 `repair` 步骤。这种自动回填有意不按设备限定范围——它会将每台设备的记忆都恢复到这个全新的空数据库中。之后手动运行 `bhgbrain repair --from-qdrant` 默认只针对当前设备的记忆（传入 `--all-devices` 可扩大范围）；参见 [CLI 参考](#cli-参考)。

### 构建镜像

```bash
docker build -t bhgbrain .
```

该镜像使用基于 `node:22-slim` 的多阶段构建（最终大小约 200MB）。健康检查使用 Node.js 原生的 `fetch()`——无需 `curl`。

### 使用 Tailscale 的 Azure 虚拟机

如需在 Azure Linux 虚拟机上运行一个共享服务器，让您的设备通过 [Tailscale](https://tailscale.com) tailnet 私密访问，且不向互联网开放任何入站端口，请参阅 **[docs/deploy-azure-vm-tailscale.md](docs/deploy-azure-vm-tailscale.md)**（英文指南）。其中涵盖创建虚拟机、安装 Docker 和 Tailscale、适用于该布局的 compose 文件（[`deploy/azure-vm/docker-compose.yml`](deploy/azure-vm/docker-compose.yml)）、Tailscale 访问规则、连接各设备的 MCP 客户端，以及日常运维（重新部署、备份、令牌轮换）。

---

## 升级

### 1.36 → 1.37（面向 Foundry 的 Azure Entra 认证）

**无需手动迁移。** 所有现有安装保留默认的 `"api-key"` 凭据模式，行为与
之前完全一致。

- **无密钥调用 Azure AI Foundry。** 设置 `embedding.azure.auth: "entra"` 后，
  Azure 嵌入提供商会发送托管标识的 Microsoft Entra 令牌而非 `api-key`
  头，`AZURE_FOUNDRY_API_KEY` 不再被读取。设置 `llm.auth: "entra"` 后，
  每个聊天功能（提取、摘要、重排序、查询扩展、矛盾检测、蒸馏）针对
  `llm.base_url` 采用同样的认证方式（在 Foundry 上，各功能的 model 必须
  是部署名称）。新增顶层 `entra` 配置节：`scope`（默认
  `https://cognitiveservices.azure.com/.default`）和 `client_id`（默认
  null = 系统分配标识）。该标识需要在账户上持有 **Cognitive Services
  OpenAI User** 角色；`scripts/azure/Deploy-AzureFoundry.ps1 -ManagedIdentityPrincipalId <ID> [-ChatModel <模型>] [-DisableKeyAuth]`
  可完成预置并写入配置。新增运行时依赖 `@azure/identity`。
- 见 [Azure Entra ID（托管标识）](#azure-entra-id托管标识)。

### 1.35 → 1.36（MCP 2026-07-28 与 SDK v2）

**依赖变更（无需迁移配置或数据）：** BHGBrain 现已在 **MCP TypeScript SDK v2** 上提供
**`2026-07-28`** 版 MCP，运行时以 **`@modelcontextprotocol/server`** 和
**`@modelcontextprotocol/node`** 取代 `@modelcontextprotocol/sdk`（测试使用
**`@modelcontextprotocol/client`**）。现有配置和已存储的记忆均无需更改。

- **同一端点支持两个协议时代：** `2026-07-28` 客户端无需握手即可连接
  （`server/discover`，逐请求校验 `MCP-Protocol-Version`、`Mcp-Method` 和 `Mcp-Name`
  请求头与请求体是否一致，不一致或版本不受支持时返回 `400`）。`2025` 时代客户端
  （如 `2025-11-25`）在 HTTP（`application/json` 响应、无 `Mcp-Session-Id`、
  `GET`/`DELETE` 返回 `405`）和 stdio 上均可继续以无状态方式工作。
- **取消与进度：** `import`、`repair`（`from-qdrant` 和 `re-embed`）、
  `consolidate list` 和 `backup create` 会在客户端断开连接或取消时于下一个安全点停止，
  并记录包含 `units_completed` 的 `tool_cancelled`。当调用方提供 `_meta.progressToken`
  时，`import` 和 `repair` 会发送 `notifications/progress`。
- **可观测性与缓存：** 新增 `mcp_request` 日志事件和 `bhgbrain_mcp_requests_total{era}`
  计数器（`modern`/`legacy`），`bhgbrain_tool_calls_total` 新增 `status="cancelled"`，
  并在 `2026-07-28` 的列表/发现结果上提供 `cacheScope: "public"`、`ttlMs: 300000`
  （`resources/read` 保持 `private`、`0`）。
- **客户端说明（SDK v2 `Client`）：** v2 `Client` 默认使用
  `versionNegotiation.mode: 'legacy'`；请传入
  `{ versionNegotiation: { mode: 'auto' } }`（或 `{ mode: { pin: '2026-07-28' } }`）
  以协商 `2026-07-28`。Claude Code 会协商为 `2026-07-28`（`modern`）；Kimi CLI 目前以
  `2025-11-25`（`legacy`）连接，同一端点同样可以正常服务。

**回滚：** 重新部署之前的镜像/软件包即可；两个方向都不会迁移任何数据或配置。

### 1.34 → 1.35（运维操作与只读工具拆分）

**破坏性变更：**

1. **运维操作默认仅限 CLI（`security.expose_admin_tools: false`）。** `repair`
   不再通过 MCP/REST 列出或调用，MCP/REST 上的 `backup` 仅接受 `create` 和
   `list`（`restore` 会被拒绝并返回 `INVALID_INPUT`）。请在 shell 中运行
   `bhgbrain backup restore <path>` 和 `bhgbrain repair --re-embed` /
   `bhgbrain repair --from-qdrant`，或在 `config.json` 中设置
   `{ "security": { "expose_admin_tools": true } }` 以恢复先前的 MCP/REST 接口。
   `backup create` 和 `backup list` 保持不变，定时/CLI 备份不受影响。参见
   [运维工具暴露](#运维工具暴露)（包括在降级前从新写入的 `config.json` 中删除
   `security.expose_admin_tools` 的回滚说明）。
2. **五个写入工具的读取操作已拆分为五个只读工具：**
   - `collections` 的 `list` → `collections_list`
   - `category` 的 `list` / `get` → `category_get`（省略 `name` 列出全部）
   - `revisions` 的 `list` → `revisions_list`
   - `review` 的 `list` → `review_list`
   - `relate` 的 `list` → `relate_list`

   在写入工具上调用已移除的操作现在会在输入校验时失败，返回 `INVALID_INPUT`
   并列出剩余操作。`backup`、`bootstrap` 和 `consolidate` 保留其 `list` 操作。
3. **工具标注现在与代码一致：** `remember`、`import`、`review` 和 `consolidate`
   声明 `destructiveHint: true`。会确认破坏性工具调用的客户端现在会在
   `remember` 和 `import` 前请求确认。

---

### 1.34.14 → 1.34.15（HTTP Origin 与 Host 校验）

**一种场景下的破坏性变更：** 通过非回环名称访问的未认证服务器（无 `BHGBRAIN_TOKEN`）—— 例如开放容器（`BHGBRAIN_ALLOW_UNAUTHENTICATED=true`）在局域网中通过 `http://nas:3721` 访问 —— 现在会返回 `403 FORBIDDEN`，直到将该名称添加到 `config.json` 的 `security.allowed_hosts` 中。配置了 Bearer token 的服务器以及不发送 `Origin` 请求头的 CLI/代理客户端无需修改配置；`/health/live` 和 `/health/ready` 仍然豁免 `Host` 检查。参见 [Origin 与 Host 检查](#安全性)。

**回滚说明：** 服务器仅在首次启动时（或 `device.id` 变更时）写入 `config.json`。由 1.34.15 首次写入的 `config.json` 包含 `security.allowed_origins` 和 `security.allowed_hosts`，早期版本的严格模式会拒绝这两个键；如果回滚到早期版本，请从 `config.json` 中删除这两个键。

### 1.3 → 1.4（弹性与可观测性）

**无需手动迁移。** 所有新功能均使用向后兼容的默认值。

新增内容：

- **熔断器**，用于 OpenAI 和 Qdrant。当连续失败次数超过阈值（默认 5 次）时，熔断器会打开并在 30 秒内短路请求，之后再探测是否恢复。状态可在健康端点中查看（`circuitBreakers` 字段）。可通过 `config.json` 中的 `resilience.circuit_breaker` 配置。
- **Azure 嵌入提供商。** 新增对 Azure AI Foundry（兼容 Azure OpenAI 的嵌入端点）的支持。配置 `embedding.provider: "azure-foundry"`，并提供 `embedding.azure.resource_name` 及 `AZURE_FOUNDRY_API_KEY` 环境变量。
- **Azure 上线指引。** 将 `embedding.model` 视为 Azure 部署名称，在切换前先在金丝雀命名空间或集合中验证检索质量，回滚方式是将 `embedding.provider` 切回 `"openai"` 并重启进程。
- **百分位指标。** 直方图指标现在除了已有的 `_avg` 和 `_count` 后缀外，还会发出 `_p50`、`_p95` 和 `_p99` 后缀。
- **恢复后协调加固。** `backup.restore` 现在通过 `beginRestoreOperation()` 获取故障保护锁，将向量协调错误按步骤隔离，并增量刷新进度。协调过程中的向量存储故障会返回降级就绪状态，而不是完整的恢复失败。
- **stdio 日志路由。** 当 `--stdio` 处于激活状态时，Pino 结构化日志会被重定向到 stderr，防止破坏标准输出上的 MCP JSON-RPC 握手。
- **类型安全。** 内部的 `as any` 类型转换在整个代码库中被替换为带类型的接口和 `SqlParams`。
- **测试覆盖率。** 为嵌入、HTTP 传输、指标、日志记录器、健康检查和 CLI 模块新增了测试套件。

**新配置部分**：
```jsonc
{
  "resilience": {
    "circuit_breaker": {
      "failure_threshold": 5,       // 触发打开所需的连续失败次数
      "open_window_ms": 30000,      // 半开探测前等待的毫秒数
      "half_open_probe_count": 1    // 关闭所需的探测次数
    }
  }
}
```

**Azure 嵌入配置**（新增 `embedding.azure`）：
```jsonc
{
  "embedding": {
    "provider": "azure-foundry",
    "model": "my-embedding-deployment",
    "dimensions": 1536,
    "azure": {
      "resource_name": "my-foundry-resource"
    }
  }
}
```

---

### 1.2 → 1.3（多设备记忆与数据弹性）

**无需手动迁移。** BHGBrain 在启动时自动升级。

升级后首次启动时发生的情况：

- **SQLite**：在 `memories` 表中添加一个可为空的 `device_id` 列。现有记忆保持 `device_id = null`（迁移前状态）。
- **Qdrant**：在每个集合上创建 `device_id` 关键字索引（由 `ensureCollection` 处理）。
- **配置**：解析 `device.id` 字段（来自配置、环境变量或主机名）并持久化到 `config.json`。
- **写入路径**：所有新记忆在 Qdrant payload 中存储 `content`、`summary` 和 `device_id`，与向量嵌入一起。
- **搜索路径**：如果某条记忆存在于 Qdrant 但不在本地 SQLite 中，搜索结果从 Qdrant payload 构建，而不是被丢弃。

**新工具**：`repair`——从 Qdrant 重建本地 SQLite。在任何 SQLite 数据库为空或不完整的设备上运行此工具以恢复共享记忆。

**新配置部分**：
```jsonc
{
  "device": {
    "id": "my-workstation"  // 可选——省略时从主机名自动生成
  }
}
```

**向后兼容**：不包含 `device_id` 或 Qdrant 内容的 1.3 之前的记忆继续正常工作。它们只是无法通过 `repair` 工具恢复。

**1.3 之后的改进（1.4.10）**：对多设备功能的审计发现并修复了一个真实的迁移缺口以及几处契约偏差：

- `device_id` 的 Qdrant payload 索引现在会在每次调用 `ensureCollection` 时**无条件**确保存在，而不仅仅是在集合首次创建时——在此功能上线之前创建的集合现在也会被迁移。
- `BHGBRAIN_DEVICE_ID` 现在**优先**于持久化的 `device.id`，与其他地方使用的"环境变量优先"约定保持一致。当它覆盖了持久化的值时，新值会被重新持久化。
- 仅当设备 ID 是新生成的或被环境变量覆盖而发生变化时，才会重写 `config.json`，而不是每次启动都重写。
- `repair` 工具新增了显式的 `all_devices` 布尔字段，与 `device_id` 互斥，作为文档化的"所有设备"路径（此前隐式的"省略 `device_id`"行为保持不变）。

---

### 1.0 → 1.2（分层记忆生命周期）

**无需手动迁移。** BHGBrain 在启动时自动升级现有数据库。

升级后首次启动时发生的情况：

- SQLite schema 原地迁移——新列（`retention_tier`、`expires_at`、`decay_eligible`、`review_due`、`archived`、`vector_synced`）以安全默认值添加到 `memories` 表。
- 所有现有记忆被分配 `retention_tier = T2`（标准保留，默认 90 天 TTL）。
- Qdrant 集合不变——无需重新索引。
- 现有的 `config.json` 文件完全向前兼容。新的配置字段（`retention.tier_ttl`、`retention.tier_budgets` 等）从默认值应用。

**升级前建议备份**（预防性措施）：

```bash
bhgbrain backup create
```

备份存储在数据目录中（Windows 为 `%LOCALAPPDATA%\BHGBrain\`，Linux/macOS 为 `~/.bhgbrain/`）。

---

## 行为说明

### 集合删除语义

`collections.delete` 默认拒绝非空集合——此处的“非空”会统计每一条未归档的行，包括已过期或等待保留策略清理的 `deletion_pending` 行；若不加 `force` 直接删除，这些行会在被保留策略归档之前就被硬删除。可使用 `force: true` 覆盖。此外，未加 `force` 的删除在移除 Qdrant 集合之后还会再次检查：在此期间并发写入的行会被保留（标记为未同步），并且该删除会被拒绝，处理方式与非空集合完全一致：

```json
{
  "action": "delete",
  "namespace": "global",
  "name": "general",
  "force": true
}
```

### 备份恢复激活

`backup.restore` 在返回成功之前重新加载运行时 SQLite 状态。当恢复的数据立即生效时，恢复响应包含 `metadata_activated: true`。服务器无需重启。

恢复操作会获取一个故障保护锁（`beginRestoreOperation()`，此外还有跨进程的 `.restore.lock` 文件以及每次写操作自身的锁检查——参见[从备份恢复](#从备份恢复)），该锁在候选数据库于临时副本中被验证、活动/候选数据库文件被交换、以及恢复的向量针对 Qdrant 进行漂移与剩余项检查期间阻止并发写入。向量**不会**被无条件清空并重新嵌入：只有内容校验和与 Qdrant 中不一致（或在其中缺失）的记忆才会被标记为需要重新嵌入，因此无漂移的恢复完成时甚至不会调用嵌入提供方。如果自备份创建以来嵌入模型/维度发生了变化，恢复会转而执行完整重建；如果 Qdrant 的现有状态根本无法读取（一次瞬时故障），则会保守地重新嵌入整个语料库而不清空任何内容，并将其报告为独立的 `inspection-failed` 原因，而不是被错误地归类为模型变更。

漂移/剩余项检查完成后，该锁即被释放——对漂移子集（如果有）的重新嵌入会在一个有边界的后台任务（每轮有超时和批次上限）中运行，而不会拖住恢复调用或在此期间阻塞其他写入。遇到暂时性故障时会自动带退避重试；如果始终未能完全追上进度，`health://status` 会持续报告 `vector_reconciliation.state: "pending"`（或在某轮任务进行中时报告 `"reconciling"`），而不是悄无声息地让语义搜索为空。进度会按批次粒度落盘，因此进程在协调过程中被强制终止最多只会丢失一个批次的工作——重启后会通过幂等的重新 upsert，安全地从剩余未同步集合继续。纯向量剩余项（在 SQLite 中没有对应恢复行的点）的删除操作会作为漂移/剩余项检查本身的一部分同步执行，以有边界的批次进行；某批次删除失败会使 `vector_reconciliation` 连同剩余数量一起保持降级状态，而不是在未解决的孤立工作上被错误地报告为健康。

### HTTP 安全加固

- `/health/live` 与 `/health/ready` 有意设计为无需认证，以兼容探针；完整诊断快照 `/health` 与其他路由一样需要相同的 Bearer 认证。参见[健康状态与指标](#健康状态与指标)。
- 速率限制以受信任的请求身份（IP）为键，忽略 `x-client-id` 用于强制执行。
- 审计/请求日志中的 `client_id` 同样源自受信任的请求身份（`req.ip`），而非调用方提供的 `x-client-id` 头部——该头部仅作为非权威的调试提示接受，绝不用于审计追踪的信任来源。
- `memory://list` 强制 `limit` 范围为 `1..100`；无效值返回 `INVALID_INPUT`。
- 每一条 HTTP 失败路径——抛出或拒绝的路由处理程序、格式错误的 JSON 请求体、`GET /resource` 上格式错误的 `?uri=`——都会返回结构化的 `{error:{code,message,retryable}}` 信封。无论 `NODE_ENV` 为何，进程都绝不会泄露堆栈跟踪或 HTML 错误页面；一个终端 Express 错误中间件会兜底任何路由自身未处理的错误，未预料到的错误仍会在服务端记录日志（只是不会回显到响应体中）。
- 响应会禁用 `X-Powered-By` 头部并设置 `X-Content-Type-Options: nosniff`。当客户端发送 `Accept-Encoding: gzip` 时响应会以 gzip 压缩，但 `text/event-stream` 除外——该类型响应绝不会为压缩而被缓冲。
- `transport.http.keep_alive_timeout_ms` / `headers_timeout_ms` / `request_timeout_ms`（默认 65 秒 / 66 秒 / 300 秒）取代了 Node 自身的套接字超时默认值——这些默认值对于反向代理后的 keep-alive 而言过短，对慢速攻击（slow-loris）而言又过于宽松。`headers_timeout_ms` 必须大于 `keep_alive_timeout_ms`——配置校验会拒绝不满足此条件的值。`request_timeout_ms` 仅限制接收请求和发送响应的时间，因此不会中断 `POST /mcp` 上正在进行的工具调用。

### 优雅关闭

在收到 `SIGINT`/`SIGTERM`（两种传输方式）时——对于 stdio，则是客户端关闭其管道一端时——服务器会执行以下步骤：

1. 立即将任何脏的 SQLite 状态刷新到磁盘。
2. 排空存活连接：关闭正在进行的 MCP 请求的传输实例（HTTP）或 MCP `Server`/传输（stdio）。
3. 停止已调度的清理与蒸馏（distillation）定时器。
4. 关闭 SQLite 连接（对预写日志执行检查点，并在排空期间产生新的脏状态时再次刷新）。
5. 以退出码 `0` 退出。

关闭过程中收到的第二个信号会被忽略——上述流程最多执行一次。如果排空未能在 **10 秒** 内完成，服务器会记录一个 `shutdown_timeout` 事件，同步再刷新一次 SQLite，并以非零退出码 `1` 退出，以便编排系统（Docker、systemd、Kubernetes）能够区分强制关闭与正常关闭。这将 `docker stop`/容器重启的关闭过程限定在一个可预测的时间窗口内，而不是一直拖到 `SIGKILL`。

### 安全失败关闭认证

- 非回环 HTTP 绑定默认要求 Bearer token。
- 如果 `BHGBRAIN_TOKEN` 未设置且主机为非回环，服务器拒绝启动。
- 要显式允许未认证的外部访问，在配置中设置 `security.allow_unauthenticated_http: true`。启动时记录高可见性警告。

### 降级嵌入模式

- 如果启动时缺少嵌入提供商凭据，服务器以**降级模式**启动而非崩溃。
- 依赖嵌入的操作（语义搜索、记忆摄入）在请求时返回 `EMBEDDING_UNAVAILABLE`。
- 全文搜索和类别读取在降级模式下仍正常工作。
- 健康探针在不发起真实 API 调用的情况下将嵌入状态报告为 `degraded`。
- 当配置了提供商时，其嵌入健康探针是一次**单次、有限时的请求**（遵循 `embedding.request_timeout_ms`），不进行重试/退避——在 `openai` 和 `azure-foundry` 之间保持一致。探针绕过熔断器并返回布尔值，从而快速反映提供商当前的健康状况，而不是在故障期间阻塞数秒。

### MCP 响应契约

- 工具调用响应包含结构化 JSON 载荷。
- 错误响应在 MCP 协议中设置 `isError: true` 以便客户端路由。
- 参数化资源（`memory://{id}`、`memory://inject/{hint}`、`category://{name}`、`collection://{name}`）通过 `resources/templates/list` 作为 MCP 资源模板暴露。

### 搜索与分页

- **集合作用域：** 全文和混合搜索在语义和词法候选集中都遵守调用方提供的 `collection` 过滤器。
- **稳定分页：** `memory://list` 使用复合游标（`created_at|id`）保证确定性排序。共享相同时间戳的行在各页间不会被跳过或重复。
- **依赖呈现：** 语义搜索将 Qdrant 失败作为显式错误传播，而不是静默返回空结果。

### 操作可观测性

- **有界指标：** 直方图值使用有界循环缓冲区（最后 1000 个样本）。
- **指标语义：** 直方图指标发出 `_avg`、`_p50`、`_p95`、`_p99` 和 `_count` 后缀。
- **原子写入：** 数据库和备份文件写入使用先写临时文件再重命名的方式，防止崩溃时出现截断的部分文件。
- **延迟刷写：** 读路径的访问元数据（触摸计数）使用有界异步批处理（5 秒窗口），而非每次请求都进行同步的全数据库刷写。
- **跨存储一致性：** 如果相应的 Qdrant 操作失败，SQLite 更新会回滚。

### T0 版本历史

当 T0（基础层）记忆被更新时，先前版本自动快照到 `memory_revisions` 表。这为关键知识变更提供了只追加的审计追踪。当前版本始终是 Qdrant 存储的内容；先前版本仅可通过全文搜索访问。

### 嵌入模型兼容性

集合在创建时锁定其嵌入模型和维度。如果你在配置中更改 `embedding.model` 或 `embedding.dimensions`，现有集合中的新记忆将被拒绝并返回 `CONFLICT` 错误，直到你创建新集合。这防止了在同一 Qdrant 索引中混用不兼容的嵌入空间。

**特定提供商说明：**
- **OpenAI**：`embedding.model` 字段指定 OpenAI 模型名称（例如 `text-embedding-3-small`）。
- **Azure Foundry**：`embedding.model` 字段指定 Azure 部署名称。`embedding.dimensions` 必须与该部署配置的输出维度一致。

请确保相应地将 `embedding.provider` 设置为 `"openai"` 或 `"azure-foundry"`。

**受支持的模型与启动时校验：** 对于这两个提供商，`embedding.model` 都会在启动时针对固定的受支持模型集合进行校验——`text-embedding-ada-002`（固定 1536 维）、`text-embedding-3-small`（最多 1536 维）、`text-embedding-3-large`（最多 3072 维）。不受支持的模型，或超出所选模型上限的 `dimensions`，会在服务器启动前导致配置校验失败，错误信息会指出配置的模型并列出受支持的模型集合。对于 Azure，`embedding.model` 中配置的部署名称必须匹配这些受支持模型系列之一；以不受支持模型命名的部署将无法启动。这取代了此前的静默行为——无法识别的模型可能会针对 Qdrant 集合生成维度错误的向量。

**迁移指引：**
- 在将生产流量切换到 Azure 之前，先使用金丝雀命名空间或集合进行验证。
- 回滚方式是将 `embedding.provider` 切回 `"openai"` 并重启 BHGBrain。
- 只有当模型系列和配置的维度保持兼容时才复用现有集合；否则应创建新集合以避免混用嵌入空间。

### stdio 日志路由

在 stdio 传输模式（`--stdio`）下，Pino 结构化日志会写入 **stderr** 而非 stdout。这对 MCP 协议的正确性是不可妥协的：MCP SDK 专门使用 stdout 进行 JSON-RPC 分帧。stdout 上任何非 JSON 的输出（例如日志行）都会导致 MCP 客户端的初始化握手失败。

- 在 HTTP 模式下，日志照常写入 stdout。
- `createLogger()` 函数接受一个可选的 `destination` 流；当检测到 `isStdio` 时，`index.ts` 会传入 `process.stderr`。
- 要将 stdio 模式的日志捕获到文件：`node dist/index.js --stdio 2>bhgbrain.log`

### 密钥检测

写管道拒绝任何匹配 API keys、数据库凭据、私钥和常见密钥格式模式的内容。这是一个安全网——永远不要将 BHGBrain 用作密钥保险库。

### 层级晋升不能到达 T0

通过访问次数的自动晋升可以将 `T3 → T2` 和 `T2 → T1`，但**绝不到达 T0**。T0 分配需要明确的意图：在 `remember` 调用中传入 `retention_tier: "T0"`，或将记忆附加到类别。这确保基础记忆始终是被刻意指定的。
