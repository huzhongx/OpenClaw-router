# OpenClaw Router

本地部署的 AI 模型路由网关，提供统一的 OpenAI / Anthropic 兼容 API 聚合多个 AI 提供商。

一个接口访问 GPT、Claude、Gemini、GLM、Mistral、Ollama 等所有模型。

## 特性

- **OpenAI 兼容** — `/v1/chat/completions`、`/v1/models`，可直接对接 Claude Code、OpenAI SDK 等工具
- **Anthropic Messages 兼容** — `/v1/messages`，完整支持 Claude 原生 API 格式（含 tool use、SSE 流式）
- **多提供商适配** — OpenAI、Anthropic、Google Gemini、Mistral、OpenAI-Compatible (Ollama/vLLM)
- **多提供商回退** — 主提供商失败自动切换备用
- **模型 `auto`** — 请求自动分到 heavy / light 两档模型，按档位顺序和策略调度
- **模型自动发现** — 自动拉取各提供商的模型列表，在面板确认后启用
- **流式 SSE** — 完整支持 `stream: true`，流结束后异步计费，正确处理客户端断开
- **API Key 管理** — 按 Key 独立认证和限流
- **余额与计费** — 按 Token 用量扣费，支持充值和交易记录
- **用量统计** — 请求级别日志，含 Provider、Token、延迟、费用，支持筛选和分页
- **Web 管理面板** — 暗色主题，含仪表盘、图表、用户排行、完整 CRUD

## 快速开始

### 环境要求

- Node.js >= 18
- npm >= 9

### 安装

```bash
git clone https://github.com/huzhongx/OpenClaw-router.git
cd OpenClaw-router
npm install
```

### 配置

```bash
cp .env.example .env
# 编辑 .env，至少设置 ADMIN_JWT_SECRET
```

### 初始化数据

```bash
npm run seed
```

### 启动

```bash
# 开发模式
npm run dev

# 生产模式
npm run build
npm start

# PM2 部署
npm run build
pm2 start ecosystem.config.cjs
pm2 save
```

启动后访问：
- 管理面板：`http://localhost:3000/admin`（`http://localhost:3000/` 打开的也是它）
- API 端点：`http://localhost:3000/v1/`
- 默认账号：`admin` / `admin123`

## 配置说明

### 环境变量

| 变量 | 必填 | 默认值 | 说明 |
|------|------|--------|------|
| `PORT` | 否 | `3000` | 服务端口 |
| `HOST` | 否 | `0.0.0.0` | 监听地址 |
| `NODE_ENV` | 否 | `development` | 运行环境 |
| `ADMIN_JWT_SECRET` | **是** | - | JWT 签名密钥 |
| `ADMIN_USERNAME` | 否 | `admin` | 初始管理员用户名 |
| `ADMIN_PASSWORD` | 否 | `admin123` | 初始管理员密码 |
| `DB_PATH` | 否 | `./data/openclaw.db` | SQLite 数据库路径 |
| `API_KEY_PREFIX` | 否 | `ocr` | 生成的 API Key 前缀 |
| `RATE_LIMIT_DEFAULT_RPM` | 否 | `60` | 默认每 Key 每分钟请求限制 |
| `MINIMUM_BALANCE_CENTS` | 否 | `0` | 最低余额阈值（0=不检查） |
| `LOG_LEVEL` | 否 | `info` | 日志级别 |
| `OPENAI_API_KEY` | 否 | - | OpenAI API Key（覆盖数据库配置） |
| `ANTHROPIC_API_KEY` | 否 | - | Anthropic API Key |
| `GEMINI_API_KEY` | 否 | - | Google Gemini API Key |
| `MISTRAL_API_KEY` | 否 | - | Mistral API Key |
| `MODEL_DISCOVERY_INTERVAL_HOURS` | 否 | `24` | 自动拉取模型列表的间隔（小时），`0` 关闭定时同步 |
| `PROVIDER_<NAME>_BASE_URL` | 否 | - | 自定义提供商 Base URL（`NAME` 为提供商名称大写，不能含连字符） |
| `PROVIDER_<NAME>_API_KEY` | 否 | - | 自定义提供商 API Key（同上） |

> `.env` 中留空的变量会清掉启动命令里传入的同名变量。密钥在面板里配置时保持这些行为空即可；要让密钥来自环境变量，请写在 `.env` 里。

### 添加提供商

在管理面板的 **Providers** 页面添加，或通过环境变量配置。

#### OpenAI

```env
OPENAI_API_KEY=sk-xxx
```

#### Anthropic

```env
ANTHROPIC_API_KEY=sk-ant-xxx
```

#### Google Gemini

```env
GEMINI_API_KEY=xxx
```

#### GLM Token Plan (智谱)

管理面板添加 Provider：
- **Type**: `Anthropic`
- **Base URL**: `https://open.bigmodel.cn/api/anthropic/v1`
- **API Key**: 你的智谱 Token
- **Config JSON**: `{"auth_type":"authorization"}`

> `auth_type: "authorization"` 让适配器使用 `Authorization` header 而非 `x-api-key`

#### Ollama (本地)

管理面板添加 Provider：
- **Type**: `OpenAI-Compatible`
- **Base URL**: `http://localhost:11434/v1`
- **API Key**: `ollama`（任意值即可）

#### vLLM (本地)

- **Type**: `OpenAI-Compatible`
- **Base URL**: `http://localhost:8000/v1`

### 添加模型

在管理面板的 **Models** 页面添加，关联到已配置的 Provider。先点一个 Provider，再添加或查看它提供的模型。

**自动发现：** 路由器会定期拉取每个已启用 Provider 的模型列表（启动 2 分钟后第一次，之后每 `MODEL_DISCOVERY_INTERVAL_HOURS` 小时，默认 24），也可以在 **Models** 页点 **Sync all providers** 手动同步。拉取到的模型在确认之前不可用：在列表里点 **Add**，填写价格和档位后才会启用。不想要的可以选择忽略，之后不再默认显示。

**同一个模型 ID 来自多个 Provider：** 再次添加一个已存在的模型 ID 时，这个 Provider 会成为该模型路由的下一级回退，价格、档位和顺序不变。

**档位（heavy / light）：** 每个模型可以标记为 heavy 或 light。`auto` 的调度顺序见[模型 auto](#模型-auto)。

## API 文档

### 认证

所有 `/v1/` 和 `/user/` 接口需要 API Key 认证：

```
Authorization: Bearer ocr-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

### POST /v1/chat/completions

与 OpenAI API 完全兼容。

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer ocr-xxx" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4o",
    "messages": [
      {"role": "system", "content": "You are a helpful assistant."},
      {"role": "user", "content": "Hello!"}
    ],
    "temperature": 0.7,
    "max_tokens": 1000,
    "stream": false
  }'
```

**流式请求：**

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer ocr-xxx" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4o",
    "messages": [{"role": "user", "content": "Hello!"}],
    "stream": true
  }'
```

**工具调用 (Tool Use)：**

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer ocr-xxx" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-4o",
    "messages": [{"role": "user", "content": "What is the weather?"}],
    "tools": [{
      "type": "function",
      "function": {
        "name": "get_weather",
        "description": "Get the current weather",
        "parameters": {
          "type": "object",
          "properties": {
            "location": {"type": "string"}
          }
        }
      }
    }]
  }'
```

### POST /v1/messages

与 Anthropic Messages API 兼容，支持 tool use 和 SSE 流式。

```bash
curl http://localhost:3000/v1/messages \
  -H "x-api-key: ocr-xxx" \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "claude-sonnet-4-20250514",
    "max_tokens": 1024,
    "messages": [
      {"role": "user", "content": "Hello!"}
    ]
  }'
```

**流式请求：**

```bash
curl http://localhost:3000/v1/messages \
  -H "x-api-key: ocr-xxx" \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "claude-sonnet-4-20250514",
    "max_tokens": 1024,
    "stream": true,
    "messages": [
      {"role": "user", "content": "Hello!"}
    ]
  }'
```

### GET /v1/models

列出所有可用模型。

```bash
curl http://localhost:3000/v1/models \
  -H "Authorization: Bearer ocr-xxx"
```

### 模型 `auto`

请求里的 `model` 填 `auto` 时，路由器按请求内容选择模型，`/v1/chat/completions` 和 `/v1/messages` 都支持。

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer ocr-xxx" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto",
    "messages": [{"role": "user", "content": "把变量 x 重命名为 userName"}]
  }'
```

使用前需要先在面板里给模型标记档位（**Models** 页，编辑模型时的 Auto Tier）。没有模型标记档位时，所有模型一起按策略排序，不分档。

**分档：** 规划、分析类请求归为 heavy，执行类的简单请求归为 light；拿不准的按 heavy 处理。判断只依据用户输入的内容，客户端附带的环境信息和系统提示不参与。工具调用的后续轮次沿用本次会话的档位。

**调度顺序：**

1. 先用本档的模型，按 **Quality & Routing** 页为该档选择的策略排序：
   - `priority`：按 **Models** 页的 Order（数值小的在前）
   - `cheapest`：按价格从低到高
   - `quality`：按质量评分从高到低
   - `balanced`：质量和价格各占一半
   - `fastest`：按最近的响应延迟，从快到慢

   除 `priority` 外，Order 只用于策略分不出先后的情况。某档不单独设置时跟随默认策略。
2. 本档的模型都不可用时，是否改用另一档由两个开关决定：heavy 任务改用 light 模型默认开启，light 任务改用 heavy 模型默认关闭。

**上下文窗口：** 请求长度超过某个模型的上下文窗口时，会跳过该模型。窗口取模型列表接口报告的值，也可以在编辑模型时手动填写。

每次请求的分档结果和选择依据记录在 **Usage Logs** 页，可以按档位筛选。

### GET /user/balance

查询当前余额和最近交易。

### GET /user/usage

查询用量日志（分页）。

### GET /user/keys

列出当前用户的所有 API Key。

## 管理面板

管理面板提供完整的平台管理功能：

| 页面 | 功能 |
|------|------|
| Dashboard | 总览统计、用量趋势图表、用户排行 |
| Users | 创建/编辑用户、充值余额 |
| API Keys | 创建/撤销 Key、限流设置 |
| Providers | 添加/编辑提供商、连接测试 |
| Models | 按 Provider 查看和添加模型、从发现的模型中确认、设置定价、档位和 Order |
| Routes | 配置多提供商回退链，编辑、调整顺序、停用单个条目 |
| Quality & Routing | 各档位的调度策略、跨档开关、模型质量评分 |
| Usage Logs | 查看所有请求日志（按用户/状态/日期筛选，分页） |
| Billing | 查看所有交易记录（按用户/日期筛选，分页） |

## 路由回退

在 Routes 页面可以为一个虚拟模型配置多个提供商，按优先级回退：

```
用户请求 gpt-4o
  → Provider A (OpenAI) — 失败
  → Provider B (Anthropic) — 失败
  → Provider C (Ollama) — 成功
```

限流、服务端错误、连接超时和请求超出模型上下文窗口时，会自动切换到下一个提供商。认证失败（401）和请求格式错误不会触发切换。

路由的 **Edit** 可以调整条目顺序、增删条目，或把某个条目单独停用（保留在链里但不参与）。使用 `auto` 时，先按[调度顺序](#模型-auto)选出一个模型，再按该模型路由的优先级尝试各个提供商。

## 错误格式

### OpenAI 格式

```json
{
  "error": {
    "message": "Model not found: xxx",
    "type": "invalid_request_error",
    "param": null,
    "code": "model_not_found"
  }
}
```

### Anthropic 格式

```json
{
  "type": "error",
  "error": {
    "type": "invalid_request_error",
    "message": "Model not found: xxx"
  }
}
```

## 对接 Claude Code

### OpenAI 兼容模式

```bash
export OPENAI_API_KEY=ocr-<your-api-key>
export OPENAI_BASE_URL=https://your-domain.com/v1
```

### Anthropic 兼容模式

```bash
export ANTHROPIC_API_KEY=ocr-<your-api-key>
export ANTHROPIC_BASE_URL=https://your-domain.com
```

模型名填路由器里的模型 ID，或者填 `auto` 让路由器选择。

也可以写进 `~/.claude/settings.json`：

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://your-domain.com",
    "ANTHROPIC_AUTH_TOKEN": "ocr-<your-api-key>",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "auto",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "auto",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "auto"
  }
}
```

这个文件里 `env` 的优先级高于终端里 export 的环境变量。如果 export 之后 Claude Code 仍然连向别的地址，检查这个文件。

## 对接其他 OpenAI SDK

```python
from openai import OpenAI

client = OpenAI(
    api_key="ocr-xxx",
    base_url="https://your-domain.com/v1"
)

response = client.chat.completions.create(
    model="gpt-4o",
    messages=[{"role": "user", "content": "Hello!"}]
)
```

## 部署

### PM2（推荐）

```bash
npm run build
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup
```

### Docker

```bash
docker-compose up -d
```

### Nginx 反向代理（HTTPS + 外网访问）

需要在 `/etc/nginx/nginx.conf` 的 `http` 块中添加 WebSocket upgrade 映射：

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
```

站点配置参考 `nginx.conf.example`：

```nginx
server {
    listen 443 ssl;
    server_name api.yourdomain.com;
    ssl_certificate /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # WebSocket (only when client requests upgrade)
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;

        # SSE streaming
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
```

## 项目结构

```
openclaw-router/
├── src/
│   ├── index.ts              # 入口
│   ├── app.ts                # Express 应用配置（gzip、CORS）
│   ├── config.ts             # 环境变量
│   ├── types.ts              # 类型定义
│   ├── db/
│   │   ├── connection.ts      # SQLite 连接 (WAL 模式)
│   │   ├── migrate.ts         # 手动迁移 (npm run migrate)
│   │   └── schema.sql        # 数据库 Schema
│   ├── middleware/
│   │   ├── auth.ts           # API Key 认证
│   │   ├── admin-auth.ts     # Admin JWT 认证
│   │   ├── rate-limit.ts     # 内存滑动窗口限流
│   │   └── error-handler.ts  # 全局错误处理
│   ├── providers/
│   │   ├── base.ts           # 抽象 Provider 接口
│   │   ├── openai.ts         # OpenAI 适配器
│   │   ├── anthropic.ts      # Anthropic 适配器
│   │   ├── gemini.ts         # Gemini 适配器
│   │   ├── mistral.ts        # Mistral 适配器
│   │   ├── openai-compatible.ts  # 通用 OpenAI 兼容适配器
│   │   ├── registry.ts       # 提供商注册表
│   │   └── router.ts         # 路由解析与回退
│   ├── routes/
│   │   ├── v1/               # OpenAI + Anthropic 兼容 API
│   │   ├── admin/            # 管理接口
│   │   └── user/             # 用户接口
│   ├── services/
│   │   ├── billing.ts        # 余额与计费
│   │   ├── key-manager.ts    # API Key 生成/验证
│   │   ├── token-counter.ts  # Token 估算
│   │   ├── usage-logger.ts   # 异步批量用量日志
│   │   ├── auto-routing.ts   # 模型 "auto" 的调度顺序
│   │   ├── task-tier.ts      # heavy / light 分档
│   │   ├── model-discovery.ts # 模型自动发现
│   │   └── model-catalog.ts  # 添加模型（含多 Provider 同名模型）
│   └── dashboard/
│       ├── index.html        # 管理面板 SPA
│       └── dashboard.ts      # 静态文件路由
├── scripts/
│   └── seed.ts              # 数据初始化
├── Dockerfile
├── docker-compose.yml
├── ecosystem.config.cjs     # PM2 配置
└── nginx.conf.example       # Nginx 配置示例
```

## 技术栈

| 组件 | 技术 |
|------|------|
| 运行时 | Node.js + TypeScript |
| Web 框架 | Express |
| 数据库 | SQLite (better-sqlite3, WAL 模式) |
| 管理面板 | 纯 HTML/CSS/JS (无构建步骤) |
| 图表 | Chart.js |
| 日志 | Pino |
| 验证 | Zod |
| 部署 | PM2 / Docker |

## License

MIT
