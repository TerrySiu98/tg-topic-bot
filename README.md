# TG Topic Bot

基于 Cloudflare Workers + KV 的 Telegram 双向私聊机器人，将每位私聊用户自动映射到超级群（Forum Topics）的独立话题中进行回复，内置 **Cloudflare Turnstile（Telegram Mini App 内嵌小窗）** 人机验证、首条消息风控与群内违禁词管理。

单文件零依赖，支持直接在 Cloudflare 控制台粘贴部署，也支持 Wrangler CLI。

---

## 功能列表

### 双向消息与话题管理
- **独立话题映射**：每位私聊用户自动在超级群创建独立 Topic，标题包含姓名与 `@username`。
- **双向转发与媒体组聚合**：支持文字、图片、视频、文件及多图/多视频媒体组（Media Group）合并转发。
- **话题状态同步**：手动关闭/重开 Topic 或使用指令均可同步拦截/恢复用户消息。
- **O(1) 反向索引**：通过 `thread:<id> -> userId` 直接定位用户，兼容旧版本数据并在首次回复时自动回填索引。

### 防广告与安全机制
- **Cloudflare Turnstile 人机验证（推荐）**：配置 `TURNSTILE_SITE_KEY` 与 `TURNSTILE_SECRET_KEY` 后自动启用。未验证用户点击按钮在 Telegram 内弹出小窗完成 Turnstile 验证，服务端同时校验 Telegram 官方 `initData`（HMAC-SHA256 签名 + 10 分钟有效期）与 Turnstile `siteverify`，彻底拦截纯协议脚本；未配置时自动降级为动态算术验证。
- **强制 Username 检查**：未设置 Telegram `@username` 的账号直接拦截并提示。
- **全局一键重置**：支持按版本号（epoch）秒级失效全员普通验证或清空 `/trust` 白名单（无需逐个清理 KV），且从旧版 v4.2 升级后会自动失效此前通过旧验证的普通用户。
- **首条消息风控**：非 `/trust` 用户的第 1 条消息禁止转发频道/群组内容或携带链接/`@用户名`（含隐藏超链接与 `t.me/`），给出友好提示后第 2 条起放行。
- **群内自定义违禁词**：直接在超级群通过指令增删查违禁词（持久化至 KV，无需修改 Worker 代码），非 `/trust` 用户命中后静默拦截。
- **Webhook Secret 校验**：支持配置 `WEBHOOK_SECRET`，校验 `X-Telegram-Bot-Api-Secret-Token` 请求头，防止伪造回调。

---

## 管理员指令

### 话题内指令（在对应用户的 Topic 中发送）

| 指令 | 说明 |
| --- | --- |
| `/info` | 查看用户 UID、Full Name、Username、Topic ID 与私聊链接 |
| `/trust` | 设为永久信任（豁免人机验证、首条链接限制与违禁词过滤） |
| `/reset` | 重置该用户的验证状态、错误次数与临时封禁 |
| `/close` | 关闭当前对话与 Topic，停止接收该用户消息 |
| `/open` | 重新打开当前对话与 Topic |
| `/ban` | 永久封禁该用户（静默丢弃后续消息） |
| `/unban` | 解除封禁（含临时封禁与冷却状态） |

### 群全局指令（在 General 或任意 Topic 中发送）

| 指令 | 说明 |
| --- | --- |
| `/help` | 查看全部可用指令与当前部署版本 |
| `/words` | 查看当前违禁词列表 |
| `/addword 关键词` | 添加违禁词（支持用逗号或换行一次添加多个） |
| `/delword 关键词` | 删除指定违禁词 |
| `/resetall` | 全局重置所有**普通已验证用户**（保留 `/trust` 永久信任白名单） |
| `/resettrust` | 全局清空所有 `/trust` **永久信任白名单** |
| `/resetall all` | 全局重置所有普通验证 + `/trust` 永久信任白名单 |

---

## 部署教程

### 第一步：准备 Telegram Bot 与超级群

1. 在 Telegram 找 [@BotFather](https://t.me/BotFather) 发送 `/newbot`，获取 `BOT_TOKEN`。
2. 创建一个新的 Telegram 群组，在群设置中开启 **话题（Topics）** 功能（开启后会自动升级为超级群）。
3. 将机器人拉入群组并设为 **管理员**，确保勾选 **管理话题（Manage Topics）** 权限。
4. 获取该超级群的 `SUPERGROUP_ID`（必须是以 `-100` 开头的数字，可通过转发群内消息给 `@userinfobot` / `@RawDataBot` 查看）。

### 第二步：部署到 Cloudflare Workers

#### 方式一：Cloudflare 网页控制台（推荐，无需本地环境）

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/)，进入 **Workers & Pages -> KV**，创建一个名为 `TOPIC_MAP` 的 KV 命名空间。
2. 进入 **Workers & Pages -> Create -> Create Worker**，创建新 Worker。
3. 打开仓库中的 [`src/worker.js`](./src/worker.js)，将全部内容复制粘贴进 Worker 编辑器并点击 **Deploy**。
4. 进入该 Worker 的 **Settings -> Bindings**：
   - 添加 **KV Namespace** 绑定：Variable name 填 `TOPIC_MAP`，选择刚才创建的 KV。
5. 进入 **Settings -> Variables and Secrets**，添加以下环境变量（建议勾选 Encrypt）：

| 变量名 | 必填 | 说明 |
| --- | --- | --- |
| `BOT_TOKEN` | 是 | BotFather 提供的机器人 Token |
| `SUPERGROUP_ID` | 是 | 开启 Topics 的超级群 ID（如 `-1001234567890`） |
| `TURNSTILE_SITE_KEY` | 推荐 | Cloudflare Turnstile 的 Site Key（与下方配对配置后启用网页人机验证） |
| `TURNSTILE_SECRET_KEY` | 推荐 | Cloudflare Turnstile 的 Secret Key（勾选 Encrypt） |
| `WEBHOOK_SECRET` | 否 | 自定义随机字符串（仅限 `A-Za-z0-9_-`），配置后自动开启 Webhook 鉴权 |
| `PUBLIC_URL` | 否 | 可选，显式指定 Worker 对外 `https://` 域名（默认自动从请求 URL 识别） |
| `API_BASE` | 否 | 自定义 Telegram API 代理地址，默认 `https://api.telegram.org` |

### 第二步（补充）：创建 Cloudflare Turnstile 组件（强烈推荐）

1. 在 Cloudflare Dashboard 左侧栏进入 **Turnstile** -> 点击 **Add widget**。
2. **Widget name**：随便填（例如 `tg-topic-bot`）。
3. **Hostname Management**：点击 **Add Hostnames** -> 输入你的 Worker 访问域名（例如 `tg-topic-bot.your-name.workers.dev` 或你绑定的自定义域名，**不要**带 `https://`）。
4. **Widget Mode**：保持默认 **Managed（托管）** 即可，点击 **Create**。
5. 将生成的 **Site Key** 和 **Secret Key** 分别填入 Worker 的环境变量 `TURNSTILE_SITE_KEY` 和 `TURNSTILE_SECRET_KEY` 并保存部署。
6. 在超级群里发送 `/help`，看到 `验证模式：✅ Cloudflare Turnstile 网页人机验证` 即表示启用成功；如果之前已有旧验证用户，顺手发一次 `/resetall` 让所有人切到 Turnstile 重新验证。

#### 方式二：Wrangler CLI

```bash
git clone https://github.com/TerrySiu98/tg-topic-bot.git
cd tg-topic-bot

# 1. 创建 KV 命名空间
npx wrangler kv namespace create TOPIC_MAP

# 2. 复制配置模板并填入上一步返回的 KV id
cp wrangler.toml.example wrangler.toml

# 3. 写入密钥环境变量
npx wrangler secret put BOT_TOKEN
npx wrangler secret put SUPERGROUP_ID
npx wrangler secret put WEBHOOK_SECRET

# 4. 部署
npx wrangler deploy
```

### 第三步：绑定 Telegram Webhook

将以下命令中的 `<BOT_TOKEN>`、`<WORKER_URL>`（如 `https://tg-topic-bot.your-name.workers.dev`）和 `<WEBHOOK_SECRET>` 替换为你的实际值后执行：

```bash
# 如果配置了 WEBHOOK_SECRET（推荐）
curl -X POST "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "<WORKER_URL>",
    "secret_token": "<WEBHOOK_SECRET>"
  }'

# 如果未配置 WEBHOOK_SECRET
curl -X POST "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{"url": "<WORKER_URL>"}'
```

返回 `{"ok":true,"result":true,"description":"Webhook was set"}` 即表示绑定成功。

---

## 注意事项

- **已有旧版升级**：直接覆盖 `src/worker.js` 即可，沿用原有 `TOPIC_MAP` KV 数据，老对话话题与黑名单均保留。升级到 v5.1 后，**旧版 v4.2 此前通过验证的普通用户会自动失效**（下次发消息需重新通过动态算术验证与首条消息风控），而此前手动设置的 `/trust` 白名单默认保留；如需一并清空旧 `/trust`，部署后在群里发 `/resettrust` 或 `/resetall all` 即可。
- **免费额度**：Cloudflare Workers 与 KV 免费版足够个人日常私聊使用；KV 为最终一致性，极端并发下媒体组偶发拆分为单条属正常现象。
- **安全建议**：建议同时配置 `WEBHOOK_SECRET` 并在 `setWebhook` 时传入相同的 `secret_token`，防止外部直接向 Worker URL 发送伪造更新。

---

## 开发状态

- 当前版本：`v6.0`（单文件 Cloudflare Worker，已通过本地 HMAC 签名与 Turnstile 全流程模拟测试）。
- 已覆盖：Cloudflare Turnstile Telegram Mini App 验证（含 `initData` HMAC-SHA256 验签与降级算术验证）、全员/白名单一键重置（epoch 机制）、群内 `/help` 与违禁词管理、首条消息链接/`@用户名`/频道转发风控、General 话题与 `@机器人名` 指令兼容、Webhook Secret 校验、话题反向索引。
- 许可证：[MIT](./LICENSE)
