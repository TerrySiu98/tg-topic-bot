# TG Topic Bot

基于 Cloudflare Workers + KV 的 Telegram 双向私聊机器人，将每位私聊用户自动映射到超级群（Forum Topics）的独立话题中进行回复。支持 **单 Worker 托管多个 Bot**（不同 TG 账号/不同群，或同账号多 Bot / 同群多 Bot 均可），共用 1 个 Worker、1 个 KV、1 个 **Cloudflare Turnstile** 组件与一套全局违禁词，同时 100% 向下兼容原有单 Bot 配置。

单文件零依赖，支持直接在 Cloudflare 控制台粘贴部署，也支持 Wrangler CLI。

---

## 功能列表

### 多 Bot 托管与话题管理
- **单 Worker 多 Bot 模式**：通过 `BOTS_CONFIG`（JSON）在同一个 Worker 上运行任意数量的 Bot，支持：
  - **不同 TG 账号 + 不同 Bot + 不同超级群**：每个号完全隔离（话题、验证状态、`/trust` 白名单、`/ban` 黑名单互不串台）。
  - **同 TG 账号 + 多 Bot（含同超级群多 Bot）**：KV 按 `b:<botId>:` 前缀隔离，话题回复仅归属对应 Bot，带 `@机器人名` 的指令自动精确路由，不会相互串台。
  - **向下兼容单 Bot 模式**：原有 `BOT_TOKEN` + `SUPERGROUP_ID` 仍可直接使用，甚至与 `BOTS_CONFIG` 同时并存。
- **独立话题映射**：每位私聊用户自动在对应超级群创建独立 Topic，标题包含姓名与 `@username`。
- **双向转发与媒体组聚合**：支持文字、图片、视频、文件及多图/多视频媒体组（Media Group）合并转发。
- **话题状态同步**：手动关闭/重开 Topic 或使用指令均可同步拦截/恢复用户消息。
- **O(1) 反向索引**：通过 `thread:<id> -> userId` 直接定位用户，兼容旧版本数据并在首次回复时自动回填索引。

### 防广告与安全机制
- **Cloudflare Turnstile 人机验证（推荐）**：配置一套 `TURNSTILE_SITE_KEY` + `TURNSTILE_SECRET_KEY` 即可覆盖该 Worker 下的所有 Bot。未验证用户点击按钮在 Telegram 内弹出小窗完成验证，服务端使用对应 Bot 的 Token 校验 Telegram `initData`（HMAC-SHA256 签名 + 10 分钟有效期）并核验 Turnstile `siteverify`，彻底拦截纯协议脚本；未配置时自动降级为动态算术验证。
- **强制 Username 检查**：未设置 Telegram `@username` 的账号直接拦截并提示。
- **按 Bot 一键重置**：支持按版本号（epoch）秒级失效当前 Bot 的全员普通验证或清空 `/trust` 白名单，不影响其他 Bot 的数据。
- **首条消息风控**：非 `/trust` 用户的第 1 条消息禁止转发频道/群组内容或携带链接/`@用户名`（含隐藏超链接与 `t.me/`），给出友好提示后第 2 条起放行。
- **全局共享违禁词**：直接在任意超级群通过指令增删查违禁词，持久化至 KV 根键 `config:blockwords`，**所有 Bot 立即同步生效**，非 `/trust` 用户命中后静默拦截。
- **Webhook Secret 校验**：支持配置全局 `WEBHOOK_SECRET`，也支持在 `BOTS_CONFIG` 中为单个 Bot 覆写独立 `secret`。

---

## 管理员指令

### 话题内指令（在对应用户的 Topic 中发送）

| 指令 | 说明 |
| --- | --- |
| `/info` | 查看用户 UID、Full Name、Username、Topic ID、所属 Bot 与私聊链接 |
| `/trust` | 设为当前 Bot 的永久信任（豁免人机验证、首条链接限制与违禁词过滤） |
| `/reset` | 重置该用户在当前 Bot 的验证状态、错误次数与临时封禁 |
| `/close` | 关闭当前对话与 Topic，停止接收该用户消息 |
| `/open` | 重新打开当前对话与 Topic |
| `/ban` | 在当前 Bot 永久封禁该用户（静默丢弃后续消息） |
| `/unban` | 解除封禁（含临时封禁与冷却状态） |

### 群全局指令（在 General 或任意 Topic 中发送）

| 指令 | 说明 |
| --- | --- |
| `/help` | 查看全部可用指令、当前 Bot 实例名、版本号与验证模式 |
| `/words` | 查看**全局共享**违禁词列表 |
| `/addword 关键词` | 添加**全局共享**违禁词（支持用逗号或换行一次添加多个，所有 Bot 生效） |
| `/delword 关键词` | 删除指定全局违禁词 |
| `/resetall` | 重置**当前 Bot** 的所有普通已验证用户（保留 `/trust` 白名单） |
| `/resettrust` | 清空**当前 Bot** 的所有 `/trust` 永久信任白名单 |
| `/resetall all` | 重置**当前 Bot** 的全部普通验证 + `/trust` 永久信任白名单 |

*(若同一超级群内有多个 Bot，可使用 `/help@某个机器人用户名`、`/resetall@某个机器人用户名` 精确指定目标 Bot)*

---

## 部署教程

### 第一步：准备 Telegram Bot 与超级群

每个需要接入的 Bot 分别完成以下准备（不同 TG 号或同一 TG 号均可）：

1. 在 Telegram 找 [@BotFather](https://t.me/BotFather) 发送 `/newbot`，获取该 Bot 的 Token。
2. 创建一个 Telegram 群组，在群设置中开启 **话题（Topics）** 功能（开启后会自动升级为超级群）。
3. 将机器人拉入对应群组并设为 **管理员**，确保勾选 **管理话题（Manage Topics）** 权限。
4. 获取该超级群的 ID（必须是以 `-100` 开头的数字，可通过转发群内消息给 `@userinfobot` / `@RawDataBot` 查看）。

### 第二步：部署到 Cloudflare Workers

#### 方式一：Cloudflare 网页控制台（推荐，无需本地环境）

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/)，进入 **Workers & Pages -> KV**，创建一个名为 `TOPIC_MAP` 的 KV 命名空间。
2. 进入 **Workers & Pages -> Create -> Create Worker**，创建 1 个 Worker。
3. 打开仓库中的 [`src/worker.js`](./src/worker.js)，将全部内容复制粘贴进 Worker 编辑器并点击 **Deploy**。
4. 进入该 Worker 的 **Settings -> Bindings**：
   - 添加 **KV Namespace** 绑定：Variable name 填 `TOPIC_MAP`，选择刚才创建的 KV。
5. 进入 **Settings -> Variables and Secrets**，按你需要的模式配置环境变量（敏感变量务必勾选 **Encrypt**）：

**多 Bot 模式（推荐，1 个 Worker 管所有号）：**

| 变量名 | 必填 | 说明 |
| --- | --- | --- |
| `BOTS_CONFIG` | 是 | JSON 对象，键为自定义 Bot 标识（仅限 `A-Za-z0-9_-`），见下方示例（勾选 Encrypt） |
| `TURNSTILE_SITE_KEY` | 推荐 | Cloudflare Turnstile 的 Site Key（所有 Bot 共用） |
| `TURNSTILE_SECRET_KEY` | 推荐 | Cloudflare Turnstile 的 Secret Key（勾选 Encrypt） |
| `WEBHOOK_SECRET` | 否 | 全局默认 Webhook Secret（仅限 `A-Za-z0-9_-`），也可在单 Bot 中用 `secret` 覆写 |
| `PUBLIC_URL` | 否 | 可选，显式指定 Worker 对外 `https://` 域名（默认自动从请求 URL 识别） |
| `API_BASE` | 否 | 自定义 Telegram API 代理地址，默认 `https://api.telegram.org` |

`BOTS_CONFIG` 示例（注意填写合法 JSON，不要有多余尾逗号）：

```json
{
  "acc1": {
    "token": "111111:AAA_BOT1_TOKEN",
    "supergroupId": "-1001111111111"
  },
  "acc2": {
    "token": "222222:BBB_BOT2_TOKEN",
    "supergroupId": "-1002222222222"
  },
  "acc3": {
    "token": "333333:CCC_BOT3_TOKEN",
    "supergroupId": "-1003333333333",
    "secret": "optional_per_bot_secret"
  }
}
```

> **单 Bot 兼容模式**：如果只需要跑 1 个 Bot（或从旧版无缝升级保留原 KV 数据），继续使用 `BOT_TOKEN` + `SUPERGROUP_ID` 即可，Webhook 仍指向根路径 `/`，且可以和 `BOTS_CONFIG` 同时并存。

#### 方式二：Wrangler CLI

```bash
git clone https://github.com/TerrySiu98/tg-topic-bot.git
cd tg-topic-bot

# 1. 创建 KV 命名空间
npx wrangler kv namespace create TOPIC_MAP

# 2. 复制配置模板并填入上一步返回的 KV id
cp wrangler.toml.example wrangler.toml

# 3. 写入密钥环境变量（多 Bot 写 BOTS_CONFIG；单 Bot 写 BOT_TOKEN + SUPERGROUP_ID）
npx wrangler secret put BOTS_CONFIG
npx wrangler secret put TURNSTILE_SITE_KEY
npx wrangler secret put TURNSTILE_SECRET_KEY
npx wrangler secret put WEBHOOK_SECRET

# 4. 部署
npx wrangler deploy
```

### 第三步：创建 1 个 Cloudflare Turnstile 组件（所有 Bot 共用）

1. 在 Cloudflare Dashboard 左侧栏进入 **Turnstile** -> 点击 **Add widget**。
2. **Widget name**：随便填（例如 `tg-topic-bot`）。
3. **Hostname Management**：点击 **Add Hostnames** -> 输入这 1 个 Worker 的访问域名（例如 `tg-topic-bot.your-name.workers.dev` 或自定义域名，**不要**带 `https://`）。
4. **Widget Mode**：保持默认 **Managed（托管）** 即可，点击 **Create**。
5. 将生成的 **Site Key** 和 **Secret Key** 填入 Worker 环境变量 `TURNSTILE_SITE_KEY` 和 `TURNSTILE_SECRET_KEY` 并保存部署。

### 第四步：绑定各 Bot 的 Telegram Webhook

**多 Bot 模式**下，每个 Bot 绑定到 `<WORKER_URL>/bot/<botId>`（`<botId>` 必须与 `BOTS_CONFIG` 里的键名一致，例如 `acc1`、`acc2`）：

```bash
# 为 acc1 绑定 Webhook（配置了 WEBHOOK_SECRET 时一并传入 secret_token）
curl -X POST "https://api.telegram.org/bot<ACC1_BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://<WORKER_DOMAIN>/bot/acc1",
    "secret_token": "<WEBHOOK_SECRET>"
  }'

# 为 acc2 绑定 Webhook
curl -X POST "https://api.telegram.org/bot<ACC2_BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://<WORKER_DOMAIN>/bot/acc2",
    "secret_token": "<WEBHOOK_SECRET>"
  }'
```

*(如果未配置 `WEBHOOK_SECRET`，去掉 `"secret_token"` 这一行即可；**单 Bot 模式**则直接绑定到 `"url": "https://<WORKER_DOMAIN>"`。)*

返回 `{"ok":true,"result":true,"description":"Webhook was set"}` 即表示绑定成功。随后在对应超级群里发 `/help`，确认显示了对应的 Bot 实例名和 `✅ Cloudflare Turnstile 网页人机验证`。

---

## 注意事项

- **单 Bot 迁入多 Bot（保留旧数据）**：如果此前已有 1 个旧版单 Bot 在运行，可以直接保留它的 `BOT_TOKEN` + `SUPERGROUP_ID`（走 `/` 与无前缀 KV），同时把其他新号写进 `BOTS_CONFIG`（走 `/bot/<botId>`）；或者在 `BOTS_CONFIG` 里给那个旧号加上 `"prefix": ""` 并改绑 Webhook 到 `/bot/<botId>`，原有对话与黑名单均保留。
- **旧版已验证用户失效**：升级到 v5.1+ 后，旧版 v4.2 此前通过验证的普通用户会自动失效；部署完 Turnstile 后在群里发一次 `/resetall`（或 `/resetall all`）即可让现有普通用户切到 Turnstile 重新验证。
- **数据隔离边界**：
  - **按 Bot 隔离**：用户话题、验证状态、`/trust` 白名单、`/ban` 黑名单、`/resetall` 与 `/resettrust`。
  - **所有 Bot 共享**：全局违禁词（`/words`、`/addword`、`/delword`）与 Turnstile 组件。
- **免费额度**：Cloudflare Workers 与 KV 免费版足够个人多号日常私聊使用；KV 为最终一致性，极端并发下媒体组偶发拆分为单条属正常现象。

---

## 开发状态

- 当前版本：`v6.1`（单文件 Cloudflare Worker，已通过本地多 Bot 隔离、同群多 Bot、全局违禁词与 Turnstile HMAC 签名全流程测试）。
- 已覆盖：单 Worker 多 Bot 托管（兼容单 Bot）、全局共享违禁词、Cloudflare Turnstile Telegram Mini App 验证（含按 Bot 独立 `initData` 验签与降级算术验证）、按 Bot 一键重置（epoch 机制）、群内 `/help`、首条消息链接/`@用户名`/频道转发风控、General 话题与同群 `@机器人名` 指令精确路由、Webhook Secret 校验、话题反向索引。
- 许可证：[MIT](./LICENSE)
