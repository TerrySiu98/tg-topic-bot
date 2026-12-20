// Cloudflare Worker：Telegram 双向机器人 (Turnstile 防广告版 v6.0)
// 变更说明：
// 1. Cloudflare Turnstile 人机验证（Telegram Mini App 内嵌小窗）：配置 TURNSTILE_SITE_KEY + TURNSTILE_SECRET_KEY 自动启用，服务端校验 Telegram initData HMAC-SHA256 签名 + Turnstile siteverify，100% 拦截纯脚本；未配置时自动降级为动态算术验证。
// 2. 全局一键重置与帮助：/help（显示当前版本与验证模式）、/resetall、/resettrust、/resetall all；升级后自动失效旧版 v4.2 普通验证记录。
// 3. 新对话首条风控：非 /trust 用户的第 1 条消息禁止转发频道/群组或包含链接/@用户名（带友好提示），第 2 条起放行。
// 4. TG 群内管理违禁词：支持 /addword、/delword、/words（存在 TOPIC_MAP KV，无需改 CF 代码），命中静默拦截。
// 5. 安全与兼容：修复 General 常规话题 thread_id=1 兼容；全指令兼容 @机器人名 后缀；支持可选 WEBHOOK_SECRET 校验与 thread 反向索引。

export default {
  async fetch(request, env, ctx) {
    // --- 1. 环境自检 ---
    if (!env.TOPIC_MAP) return new Response("Error: KV 'TOPIC_MAP' not bound.");
    if (!env.BOT_TOKEN) return new Response("Error: BOT_TOKEN not set.");
    if (!env.SUPERGROUP_ID) return new Response("Error: SUPERGROUP_ID not set.");

    const url = new URL(request.url);

    // --- 1.5 Cloudflare Turnstile Mini App 路由（必须在 WEBHOOK_SECRET 校验前处理） ---
    if (request.method === "GET" && url.pathname === "/verify") {
      return renderTurnstilePage(env);
    }
    if (request.method === "POST" && url.pathname === "/api/verify") {
      return await handleTurnstileVerifyApi(request, env);
    }

    if (request.method !== "POST") return new Response("OK");

    // 可选 Webhook Secret 校验（在 CF 环境变量设置 WEBHOOK_SECRET 后生效）
    if (env.WEBHOOK_SECRET) {
      const secretHeader = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (secretHeader !== env.WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("OK");
    }

    // --- 2. 路由分发 ---

    // A. 处理按钮回调
    if (update.callback_query) {
      await handleCallbackQuery(update.callback_query, env, ctx);
      return new Response("OK");
    }

    const msg = update.message;
    if (!msg) return new Response("OK");

    ctx.waitUntil(flushExpiredMediaGroups(env, Date.now()));

    // B. 处理私聊消息
    if (msg.chat && msg.chat.type === "private") {
      try {
        await handlePrivateMessage(msg, url.origin, env, ctx);
      } catch (e) {
        const errText = `⚠️ **系统错误**\n\n\`${e.message}\`\n\n请检查配置: SUPERGROUP_ID / BOT_TOKEN / TOPIC_MAP`;
        await tgCall(env, "sendMessage", { chat_id: msg.chat.id, text: errText, parse_mode: "Markdown" });
        console.error(e);
      }
      return new Response("OK");
    }

    // C. 处理群组消息
    const supergroupId = Number(env.SUPERGROUP_ID);
    if (msg.chat && Number(msg.chat.id) === supergroupId) {
      // 全局群管理指令（在 General 或任意话题下都可用）
      if (await handleGlobalAdminCommand(msg, env)) {
        return new Response("OK");
      }

      if (msg.forum_topic_closed && msg.message_thread_id) {
        await updateThreadStatus(msg.message_thread_id, true, env);
        return new Response("OK");
      }
      if (msg.forum_topic_reopened && msg.message_thread_id) {
        await updateThreadStatus(msg.message_thread_id, false, env);
        return new Response("OK");
      }
      if (msg.message_thread_id) {
        await handleAdminReply(msg, env, ctx);
        return new Response("OK");
      }
    }

    return new Response("OK");
  },
};

// ---------------- 核心业务逻辑 ----------------

async function handlePrivateMessage(msg, origin, env, ctx) {
  const userId = msg.chat.id;
  const key = `user:${userId}`;

  // 1. 过滤掉非 /start 的指令
  if (msg.text && msg.text.startsWith("/") && !/^\/start(\s|$)/i.test(msg.text.trim())) {
    return;
  }

  // 2. 检查永久黑名单 & 临时黑名单（验证多次失败）
  const [isBanned, isTempBanned] = await Promise.all([
    env.TOPIC_MAP.get(`banned:${userId}`),
    env.TOPIC_MAP.get(`tempban:${userId}`),
  ]);
  if (isBanned || isTempBanned) return;

  // 3. 强制检查 Username 是否存在
  if (!msg.from || !msg.from.username) {
    await tgCall(env, "sendMessage", {
      chat_id: userId,
      text: "⚠️ **很抱歉，你的用户名 (username) 未设置，无法进行人机验证流程，消息发送失败。**\n\n(请在 Telegram 设置中配置用户名后重试)",
      parse_mode: "Markdown",
    });
    return;
  }

  // 4. 检查验证状态（按 epoch 校验，自动失效旧版 v4.2 的 "1" 与被 /resetall 重置的记录）
  const [verified, epochs] = await Promise.all([
    env.TOPIC_MAP.get(`verified:${userId}`),
    getAuthEpochs(env),
  ]);
  const isTrusted = isTrustedValue(verified, epochs.trustEpoch);
  const isVerified = isTrusted || verified === `v:${epochs.verifyEpoch}`;

  if (!isVerified) {
    if (isTurnstileEnabled(env)) {
      await sendTurnstileChallenge(userId, origin, env);
      return;
    }

    // 降级模式：动态算术验证（检查答错后的冷却时间）
    const cooldown = await env.TOPIC_MAP.get(`cooldown:${userId}`);
    if (cooldown) {
      await tgCall(env, "sendMessage", {
        chat_id: userId,
        text: "⏳ 操作过于频繁，请 1 分钟后再试。",
      });
      return;
    }

    await sendVerificationChallenge(userId, env);
    return;
  }

  // 5. 违禁词检查（非 /trust 用户，命中直接静默拦截）
  if (!isTrusted) {
    const contentText = [msg.text || "", msg.caption || ""].join("\n").trim();
    if (contentText && (await containsBlockedWord(contentText, env))) {
      return;
    }
  }

  // 6. 新对话首条消息风控（非 /trust 用户第 1 条消息禁止链接/@用户名或转发频道/群组）
  let rec = await env.TOPIC_MAP.get(key, { type: "json" });
  if (rec && rec.closed) {
    await tgCall(env, "sendMessage", { chat_id: userId, text: "🚫 当前对话已被管理员关闭。" });
    return;
  }

  const isFirstMessage = !rec || rec.first_passed_epoch !== epochs.verifyEpoch;
  if (!isTrusted && isFirstMessage) {
    if (isForwardedFromChannelOrGroup(msg)) {
      await tgCall(env, "sendMessage", {
        chat_id: userId,
        text: "⚠️ 为防止广告骚扰，首条消息暂不支持直接转发频道或群组内容，请先用纯文字说明来意。",
      });
      return;
    }
    if (hasLinkOrMention(msg)) {
      await tgCall(env, "sendMessage", {
        chat_id: userId,
        text: "⚠️ 为防止广告骚扰，首条消息暂不支持发送链接或 @用户名，请先用纯文字说明来意，下一条起即可正常发送。",
      });
      return;
    }
  }

  // 7. 已验证用户，转发消息
  await forwardToTopic(msg, userId, key, rec, epochs.verifyEpoch, env, ctx);
}

async function forwardToTopic(msg, userId, key, rec, verifyEpoch, env, ctx) {
  if (!rec || !rec.thread_id) {
    rec = await createTopic(msg.from, key, userId, env);
  }

  // 标记已完成当前验证周期的首条有效消息
  if (rec.first_passed_epoch !== verifyEpoch) {
    rec.first_passed = true;
    rec.first_passed_epoch = verifyEpoch;
    await env.TOPIC_MAP.put(key, JSON.stringify(rec));
  }

  if (msg.media_group_id) {
    await handleMediaGroup(msg, env, ctx, {
      direction: "p2t",
      targetChat: env.SUPERGROUP_ID,
      threadId: rec.thread_id,
    });
    return;
  }

  const res = await tgCall(env, "forwardMessage", {
    chat_id: env.SUPERGROUP_ID,
    from_chat_id: userId,
    message_id: msg.message_id,
    message_thread_id: rec.thread_id,
  });

  if (!res.ok) {
    const desc = (res.description || "").toLowerCase();
    if (desc.includes("thread not found") || desc.includes("topic not found")) {
      const newRec = await createTopic(msg.from, key, userId, env);
      newRec.first_passed = true;
      newRec.first_passed_epoch = verifyEpoch;
      await env.TOPIC_MAP.put(key, JSON.stringify(newRec));
      await tgCall(env, "forwardMessage", {
        chat_id: env.SUPERGROUP_ID,
        from_chat_id: userId,
        message_id: msg.message_id,
        message_thread_id: newRec.thread_id,
      });
      return;
    }

    if (desc.includes("chat not found")) throw new Error(`群组ID错误: ${env.SUPERGROUP_ID}`);
    if (desc.includes("not enough rights")) throw new Error("机器人权限不足 (需 Manage Topics)");

    await tgCall(env, "copyMessage", {
      chat_id: env.SUPERGROUP_ID,
      from_chat_id: userId,
      message_id: msg.message_id,
      message_thread_id: rec.thread_id,
    });
  }
}

// ---------------- 群内全局管理指令 ----------------

async function replyInSupergroup(msg, env, text, useMarkdown = true) {
  const payload = {
    chat_id: env.SUPERGROUP_ID,
    text,
    ...(useMarkdown ? { parse_mode: "Markdown" } : {}),
  };

  // Telegram General 常规话题 (id=1 或 is_topic_message=false) 不能传 message_thread_id
  if (msg.is_topic_message && msg.message_thread_id && Number(msg.message_thread_id) !== 1) {
    payload.message_thread_id = msg.message_thread_id;
  }

  let res = await tgCall(env, "sendMessage", payload);
  if (!res.ok && useMarkdown) {
    const fallback = { ...payload };
    delete fallback.parse_mode;
    res = await tgCall(env, "sendMessage", fallback);
  }
  if (!res.ok && payload.message_thread_id) {
    const fallback = { chat_id: env.SUPERGROUP_ID, text };
    res = await tgCall(env, "sendMessage", fallback);
  }
  return res;
}

async function handleGlobalAdminCommand(msg, env) {
  const text = (msg.text || "").trim();
  if (!text.startsWith("/")) return false;

  const cmd = text.split(/\s+/)[0].replace(/@\w+$/, "").toLowerCase();

  if (cmd === "/help") {
    const modeLabel = isTurnstileEnabled(env)
      ? "✅ Cloudflare Turnstile 网页人机验证"
      : "⚠️ 动态算术验证（未配置 TURNSTILE_SITE_KEY / TURNSTILE_SECRET_KEY）";
    const helpText = [
      "🤖 *TG Topic Bot v6.0 指令说明*",
      `验证模式：${modeLabel}`,
      "",
      "*群全局指令（General 或任意话题）*",
      "• `/help` — 查看本帮助、当前版本与验证模式",
      "• `/words` — 查看当前违禁词列表",
      "• `/addword 关键词` — 添加违禁词（支持逗号/换行批量）",
      "• `/delword 关键词` — 删除指定违禁词",
      "• `/resetall` — 重置全部普通已验证用户（保留 `/trust`）",
      "• `/resettrust` — 清空全部 `/trust` 永久信任白名单",
      "• `/resetall all` — 全部重置（普通验证 + 信任白名单）",
      "",
      "*话题内指令（在对应用户话题中发送）*",
      "• `/info` — 查看用户信息",
      "• `/trust` — 设为永久信任",
      "• `/reset` — 重置该用户验证状态",
      "• `/close` / `/open` — 关闭或恢复对话",
      "• `/ban` / `/unban` — 封禁或解封该用户",
    ].join("\n");
    await replyInSupergroup(msg, env, helpText);
    return true;
  }

  if (cmd === "/resetall") {
    const arg = text.split(/\s+/)[1]?.toLowerCase() || "";
    const epochs = await getAuthEpochs(env);
    const nextVerifyEpoch = String(Number(epochs.verifyEpoch) + 1);

    if (arg === "all") {
      const nextTrustEpoch = String(Number(epochs.trustEpoch) + 1);
      await Promise.all([
        env.TOPIC_MAP.put("config:verify_epoch", nextVerifyEpoch),
        env.TOPIC_MAP.put("config:trust_epoch", nextTrustEpoch),
      ]);
      await replyInSupergroup(
        msg,
        env,
        "🔄 *已全局重置全部验证与信任白名单*\n\n所有用户（含此前 `/trust` 信任用户）下次发消息均需重新通过人机验证。"
      );
      return true;
    }

    await env.TOPIC_MAP.put("config:verify_epoch", nextVerifyEpoch);
    await replyInSupergroup(
      msg,
      env,
      "🔄 *已重置所有普通已验证用户*\n\n此前通过验证的普通用户下次发消息均需重新验证（`/trust` 永久信任白名单已保留）。\n\n如需连同 `/trust` 一起清空，请发送 `/resetall all` 或 `/resettrust`。"
    );
    return true;
  }

  if (cmd === "/resettrust") {
    const epochs = await getAuthEpochs(env);
    const nextTrustEpoch = String(Number(epochs.trustEpoch) + 1);
    await env.TOPIC_MAP.put("config:trust_epoch", nextTrustEpoch);
    await replyInSupergroup(
      msg,
      env,
      "🔄 *已清空全部 `/trust` 永久信任白名单*\n\n此前信任的用户下次发消息需重新通过验证（如需保留个别熟人，请在其话题中重新发送 `/trust`）。"
    );
    return true;
  }

  if (cmd === "/words") {
    const words = await getBlockedWords(env);
    const body =
      words.length > 0
        ? `🛡️ *当前违禁词 (${words.length} 个)*\n\n${words.map((w, i) => `${i + 1}. \`${w}\``).join("\n")}`
        : "🛡️ 当前未设置任何违禁词。\n\n使用 `/addword 关键词` 添加。";
    await replyInSupergroup(msg, env, body);
    return true;
  }

  if (cmd === "/addword") {
    const raw = text.replace(/^\/addword(@\w+)?\s*/i, "").trim();
    if (!raw) {
      await replyInSupergroup(msg, env, "用法：`/addword 关键词`（支持用换行或逗号一次添加多个）");
      return true;
    }
    const incoming = raw
      .split(/[\n,，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const words = await getBlockedWords(env);
    const existingLower = new Set(words.map((w) => w.toLowerCase()));
    const added = [];
    for (const w of incoming) {
      if (!existingLower.has(w.toLowerCase())) {
        words.push(w);
        existingLower.add(w.toLowerCase());
        added.push(w);
      }
    }
    await env.TOPIC_MAP.put("config:blockwords", JSON.stringify(words));
    const resText =
      added.length > 0
        ? `✅ 已添加违禁词：${added.map((w) => `\`${w}\``).join("、")}\n当前共 ${words.length} 个。`
        : "ℹ️ 这些关键词已存在，未重复添加。";
    await replyInSupergroup(msg, env, resText);
    return true;
  }

  if (cmd === "/delword") {
    const target = text.replace(/^\/delword(@\w+)?\s*/i, "").trim();
    if (!target) {
      await replyInSupergroup(msg, env, "用法：`/delword 关键词`");
      return true;
    }
    const words = await getBlockedWords(env);
    const next = words.filter((w) => w.toLowerCase() !== target.toLowerCase());
    if (next.length === words.length) {
      await replyInSupergroup(msg, env, `⚠️ 未找到违禁词：\`${target}\``);
      return true;
    }
    await env.TOPIC_MAP.put("config:blockwords", JSON.stringify(next));
    await replyInSupergroup(msg, env, `🗑️ 已删除违禁词：\`${target}\`\n当前剩余 ${next.length} 个。`);
    return true;
  }

  return false;
}

// ---------------- 管理员话题回复与指令 ----------------

async function handleAdminReply(msg, env, ctx) {
  const threadId = msg.message_thread_id;
  const text = (msg.text || "").trim();
  const cmd = text.startsWith("/") ? text.split(/\s+/)[0].replace(/@\w+$/, "").toLowerCase() : "";

  const userId = await findUserIdByThread(threadId, env);
  if (!userId) return;

  // --- 管理员指令区域 ---
  if (cmd === "/close") {
    const key = `user:${userId}`;
    let rec = await env.TOPIC_MAP.get(key, { type: "json" });
    if (rec) {
      rec.closed = true;
      await env.TOPIC_MAP.put(key, JSON.stringify(rec));
      await tgCall(env, "closeForumTopic", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId });
      await tgCall(env, "sendMessage", {
        chat_id: env.SUPERGROUP_ID,
        message_thread_id: threadId,
        text: "🚫 **对话已强制关闭**",
        parse_mode: "Markdown",
      });
    }
    return;
  }

  if (cmd === "/open") {
    const key = `user:${userId}`;
    let rec = await env.TOPIC_MAP.get(key, { type: "json" });
    if (rec) {
      rec.closed = false;
      await env.TOPIC_MAP.put(key, JSON.stringify(rec));
      await tgCall(env, "reopenForumTopic", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId });
      await tgCall(env, "sendMessage", {
        chat_id: env.SUPERGROUP_ID,
        message_thread_id: threadId,
        text: "✅ **对话已恢复**",
        parse_mode: "Markdown",
      });
    }
    return;
  }

  if (cmd === "/reset") {
    const key = `user:${userId}`;
    const rec = await env.TOPIC_MAP.get(key, { type: "json" });
    const tasks = [
      env.TOPIC_MAP.delete(`verified:${userId}`),
      env.TOPIC_MAP.delete(`fail:${userId}`),
      env.TOPIC_MAP.delete(`cooldown:${userId}`),
      env.TOPIC_MAP.delete(`tempban:${userId}`),
    ];
    if (rec) {
      rec.first_passed = false;
      delete rec.first_passed_epoch;
      tasks.push(env.TOPIC_MAP.put(key, JSON.stringify(rec)));
    }
    await Promise.all(tasks);
    await tgCall(env, "sendMessage", {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: "🔄 **验证已重置**",
      parse_mode: "Markdown",
    });
    return;
  }

  if (cmd === "/trust") {
    const { trustEpoch } = await getAuthEpochs(env);
    await env.TOPIC_MAP.put(`verified:${userId}`, `trusted:${trustEpoch}`);
    await tgCall(env, "sendMessage", {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: "🌟 **已设置永久信任**（豁免验证、首条链接限制与违禁词）",
      parse_mode: "Markdown",
    });
    return;
  }

  if (cmd === "/ban") {
    await env.TOPIC_MAP.put(`banned:${userId}`, "1");
    await tgCall(env, "sendMessage", {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: "🚫 **用户已封禁**",
      parse_mode: "Markdown",
    });
    return;
  }

  if (cmd === "/unban") {
    await Promise.all([
      env.TOPIC_MAP.delete(`banned:${userId}`),
      env.TOPIC_MAP.delete(`tempban:${userId}`),
      env.TOPIC_MAP.delete(`fail:${userId}`),
      env.TOPIC_MAP.delete(`cooldown:${userId}`),
    ]);
    await tgCall(env, "sendMessage", {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: "✅ **用户已解封**",
      parse_mode: "Markdown",
    });
    return;
  }

  if (cmd === "/info") {
    const chatInfo = await tgCall(env, "getChat", { chat_id: userId });
    const r = chatInfo.result || {};
    const username = r.username ? `@${r.username}` : "未设置";
    const fullName = ((r.first_name || "") + " " + (r.last_name || "")).trim() || "未知";
    const info = `👤 **用户信息**\nUID: \`${userId}\`\nName: \`${fullName}\`\nUsername: \`${username}\`\nTopic ID: \`${threadId}\`\nLink: [点击私聊](tg://user?id=${userId})`;

    await tgCall(env, "sendMessage", {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: info,
      parse_mode: "Markdown",
    });
    return;
  }

  if (msg.media_group_id) {
    await handleMediaGroup(msg, env, ctx, { direction: "t2p", targetChat: userId, threadId: null });
    return;
  }
  await tgCall(env, "copyMessage", {
    chat_id: userId,
    from_chat_id: env.SUPERGROUP_ID,
    message_id: msg.message_id,
  });
}

// ---------------- Cloudflare Turnstile Mini App 验证模块 ----------------

function isTurnstileEnabled(env) {
  return Boolean(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY);
}

async function sendTurnstileChallenge(userId, origin, env) {
  const baseUrl = (env.PUBLIC_URL || origin).replace(/\/+$/, "");
  const verifyUrl = `${baseUrl}/verify`;

  await tgCall(env, "sendMessage", {
    chat_id: userId,
    text: "🛡️ *人机验证*\n\n请点击下方按钮完成安全验证，验证通过后再发送您的消息。",
    parse_mode: "Markdown",
    reply_markup: {
      inline_keyboard: [[{ text: "🛡️ 点击进行人机验证", web_app: { url: verifyUrl } }]],
    },
  });
}

function escapeHtmlAttr(str) {
  return String(str).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

function renderTurnstilePage(env) {
  if (!isTurnstileEnabled(env)) {
    return new Response("Turnstile is not configured.", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  const siteKey = escapeHtmlAttr(env.TURNSTILE_SITE_KEY.trim());
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <title>人机验证</title>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  <script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" async defer></script>
  <style>
    :root {
      color-scheme: light dark;
      --bg: var(--tg-theme-bg-color, #ffffff);
      --card: var(--tg-theme-secondary-bg-color, #f4f4f5);
      --text: var(--tg-theme-text-color, #18181b);
      --hint: var(--tg-theme-hint-color, #71717a);
      --btn: var(--tg-theme-button-color, #2563eb);
      --btn-text: var(--tg-theme-button-text-color, #ffffff);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .card {
      width: 100%;
      max-width: 360px;
      background: var(--card);
      border-radius: 16px;
      padding: 24px 20px;
      text-align: center;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 18px;
      font-weight: 600;
    }
    p.desc {
      margin: 0 0 20px;
      font-size: 14px;
      line-height: 1.5;
      color: var(--hint);
    }
    #cf-widget {
      min-height: 68px;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    #status {
      margin-top: 16px;
      font-size: 14px;
      line-height: 1.5;
      min-height: 22px;
    }
    .ok { color: #16a34a; font-weight: 600; }
    .err { color: #dc2626; }
    button.retry {
      display: none;
      margin: 14px auto 0;
      padding: 10px 18px;
      border: 0;
      border-radius: 10px;
      background: var(--btn);
      color: var(--btn-text);
      font-size: 14px;
      font-weight: 500;
      cursor: pointer;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>🛡️ 人机安全验证</h1>
    <p class="desc">请完成下方 Cloudflare 安全验证，通过后即可返回聊天发送消息。</p>
    <div id="cf-widget"></div>
    <div id="status">正在加载验证组件...</div>
    <button id="retryBtn" class="retry" type="button">重新加载验证</button>
  </div>
  <script>
    const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
    if (tg) tg.ready();

    const statusEl = document.getElementById("status");
    const retryBtn = document.getElementById("retryBtn");
    const siteKey = "${siteKey}";
    let widgetId = null;

    function setStatus(text, cls) {
      statusEl.textContent = text;
      statusEl.className = cls || "";
    }

    async function submitToken(token) {
      setStatus("正在校验，请稍候...", "");
      retryBtn.style.display = "none";
      try {
        const resp = await fetch("/api/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ initData: tg.initData, token }),
        });
        const data = await resp.json();
        if (resp.ok && data.ok) {
          setStatus("✅ 验证成功！正在返回聊天...", "ok");
          setTimeout(() => { if (tg) tg.close(); }, 1000);
        } else {
          setStatus("❌ " + (data.error || "验证失败，请重试"), "err");
          retryBtn.style.display = "inline-block";
        }
      } catch (e) {
        setStatus("❌ 网络异常，请重试", "err");
        retryBtn.style.display = "inline-block";
      }
    }

    function mountTurnstile() {
      if (!tg || !tg.initData) {
        setStatus("⚠️ 请从 Telegram 机器人私聊窗口点击按钮打开本页面。", "err");
        return;
      }
      if (!window.turnstile) {
        setTimeout(mountTurnstile, 150);
        return;
      }
      setStatus("请完成上方验证", "");
      const theme = tg.colorScheme === "dark" ? "dark" : "light";
      widgetId = window.turnstile.render("#cf-widget", {
        sitekey: siteKey,
        theme,
        callback: (token) => submitToken(token),
        "expired-callback": () => {
          setStatus("⏳ 验证已过期，请重新验证", "err");
          retryBtn.style.display = "inline-block";
        },
        "error-callback": () => {
          setStatus("❌ 验证组件加载失败，请点击重试", "err");
          retryBtn.style.display = "inline-block";
        },
      });
    }

    retryBtn.addEventListener("click", () => {
      retryBtn.style.display = "none";
      setStatus("正在重新验证...", "");
      if (window.turnstile && widgetId !== null) {
        window.turnstile.reset(widgetId);
      } else {
        mountTurnstile();
      }
    });

    mountTurnstile();
  </script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

async function handleTurnstileVerifyApi(request, env) {
  if (!isTurnstileEnabled(env)) {
    return jsonResp({ ok: false, error: "Turnstile 未启用" }, 503);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ ok: false, error: "无效请求体" }, 400);
  }

  const initData = typeof body.initData === "string" ? body.initData : "";
  const token = typeof body.token === "string" ? body.token.trim() : "";
  if (!initData || !token) {
    return jsonResp({ ok: false, error: "缺少必要参数" }, 400);
  }

  // 1. 严格校验 Telegram WebApp initData HMAC-SHA256 签名与有效期
  const user = await verifyTelegramInitData(initData, env.BOT_TOKEN);
  if (!user || !user.id) {
    return jsonResp({ ok: false, error: "Telegram 身份校验失败或已过期，请关闭后重新点击按钮" }, 403);
  }

  const userId = user.id;

  // 2. 检查封禁与用户名要求
  const [isBanned, isTempBanned] = await Promise.all([
    env.TOPIC_MAP.get(`banned:${userId}`),
    env.TOPIC_MAP.get(`tempban:${userId}`),
  ]);
  if (isBanned || isTempBanned) {
    return jsonResp({ ok: false, error: "当前账号无法使用此机器人" }, 403);
  }
  if (!user.username) {
    return jsonResp({ ok: false, error: "请先在 Telegram 设置中配置用户名 (username) 后重试" }, 403);
  }

  // 3. 向 Cloudflare Turnstile Siteverify 核验一次性 token
  const form = new URLSearchParams();
  form.set("secret", env.TURNSTILE_SECRET_KEY.trim());
  form.set("response", token);
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) form.set("remoteip", ip);

  let verifyResult;
  try {
    const resp = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    verifyResult = await resp.json();
  } catch {
    return jsonResp({ ok: false, error: "Cloudflare 验证服务暂时不可用，请重试" }, 502);
  }

  if (!verifyResult || !verifyResult.success) {
    return jsonResp({ ok: false, error: "人机验证未通过，请重试" }, 403);
  }

  // 4. 写入当前 epoch 的已验证状态
  const [prevVerified, epochs] = await Promise.all([
    env.TOPIC_MAP.get(`verified:${userId}`),
    getAuthEpochs(env),
  ]);
  const alreadyTrusted = isTrustedValue(prevVerified, epochs.trustEpoch);
  const alreadyVerified = alreadyTrusted || prevVerified === `v:${epochs.verifyEpoch}`;

  if (!alreadyTrusted) {
    await Promise.all([
      env.TOPIC_MAP.put(`verified:${userId}`, `v:${epochs.verifyEpoch}`, { expirationTtl: 2592000 }),
      env.TOPIC_MAP.delete(`fail:${userId}`),
      env.TOPIC_MAP.delete(`cooldown:${userId}`),
    ]);
  }

  if (!alreadyVerified) {
    await tgCall(env, "sendMessage", {
      chat_id: userId,
      text: "✅ *验证成功*\n\n现在可以发送您的消息了。",
      parse_mode: "Markdown",
    });
  }

  return jsonResp({ ok: true });
}

async function verifyTelegramInitData(initData, botToken) {
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return null;

  const authDate = Number(params.get("auth_date") || "0");
  const nowSec = Math.floor(Date.now() / 1000);
  // 10 分钟有效期，防止重放
  if (!authDate || Math.abs(nowSec - authDate) > 600) return null;

  const pairs = [];
  for (const [k, v] of params.entries()) {
    if (k !== "hash") pairs.push([k, v]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join("\n");

  const enc = new TextEncoder();
  const webAppKey = await crypto.subtle.importKey(
    "raw",
    enc.encode("WebAppData"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const secretKeyBuf = await crypto.subtle.sign("HMAC", webAppKey, enc.encode(botToken));
  const hmacKey = await crypto.subtle.importKey(
    "raw",
    secretKeyBuf,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", hmacKey, enc.encode(dataCheckString));
  const calcHex = [...new Uint8Array(sigBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");

  if (!constantTimeEqual(calcHex, hash.toLowerCase())) return null;

  try {
    const user = JSON.parse(params.get("user") || "null");
    return user && user.id ? user : null;
  } catch {
    return null;
  }
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

// ---------------- 动态算术验证模块（未配置 Turnstile 时降级使用） ----------------

function generateMathChallenge() {
  const isAdd = Math.random() < 0.6;
  let a, b, ans, question;

  if (isAdd) {
    a = Math.floor(Math.random() * 20) + 5; // 5..24
    b = Math.floor(Math.random() * 15) + 3; // 3..17
    ans = a + b;
    question = `请计算：${a} + ${b} = ?`;
  } else {
    a = Math.floor(Math.random() * 20) + 15; // 15..34
    b = Math.floor(Math.random() * 12) + 3;  // 3..14
    ans = a - b;
    question = `请计算：${a} - ${b} = ?`;
  }

  const options = new Set([ans]);
  while (options.size < 4) {
    const offset = Math.floor(Math.random() * 11) - 5; // -5..+5
    const candidate = ans + offset;
    if (candidate > 0 && candidate !== ans) {
      options.add(candidate);
    }
  }

  return {
    question,
    correct: String(ans),
    options: shuffleArray([...options].map(String)),
  };
}

async function sendVerificationChallenge(userId, env) {
  const challenge = generateMathChallenge();
  const verifyId = Math.random().toString(36).substring(2, 10);

  // 绑定 userId，防止跨用户重放；有效期 3 分钟
  const state = { uid: userId, ans: challenge.correct };
  await env.TOPIC_MAP.put(`chal:${verifyId}`, JSON.stringify(state), { expirationTtl: 180 });

  const buttons = challenge.options.map((opt) => ({
    text: opt,
    callback_data: `verify:${verifyId}:${opt}`,
  }));

  const keyboard = [];
  for (let i = 0; i < buttons.length; i += 2) keyboard.push(buttons.slice(i, i + 2));

  await tgCall(env, "sendMessage", {
    chat_id: userId,
    text: `🛡️ **人机验证**\n\n${challenge.question}\n\n请点击下方正确答案（答错将作废并进入冷却；验证通过后再发送您的消息）。`,
    parse_mode: "Markdown",
    reply_markup: { inline_keyboard: keyboard },
  });
}

async function handleCallbackQuery(query, env, ctx) {
  try {
    const data = query.data || "";
    if (!data.startsWith("verify:")) return;

    if (isTurnstileEnabled(env)) {
      await tgCall(env, "answerCallbackQuery", {
        callback_query_id: query.id,
        text: "⚠️ 验证方式已升级，请重新发送消息获取新验证按钮",
        show_alert: true,
      });
      return;
    }

    const parts = data.split(":");
    if (parts.length < 3) return;

    const verifyId = parts[1];
    const userAns = parts.slice(2).join(":");
    const userId = query.from.id;

    const stateStr = await env.TOPIC_MAP.get(`chal:${verifyId}`);
    if (!stateStr) {
      await tgCall(env, "answerCallbackQuery", {
        callback_query_id: query.id,
        text: "❌ 该验证已过期或失效，请重新发送消息获取新题目",
        show_alert: true,
      });
      return;
    }

    let state;
    try {
      state = JSON.parse(stateStr);
    } catch {
      await tgCall(env, "answerCallbackQuery", { callback_query_id: query.id, text: "❌ 数据错误", show_alert: true });
      return;
    }

    if (state.uid && Number(state.uid) !== Number(userId)) {
      await tgCall(env, "answerCallbackQuery", { callback_query_id: query.id, text: "❌ 无效操作", show_alert: true });
      return;
    }

    // 无论对错，先立即作废本次题目，杜绝暴力穷举按钮
    await env.TOPIC_MAP.delete(`chal:${verifyId}`);

    if (userAns === state.ans) {
      await tgCall(env, "answerCallbackQuery", { callback_query_id: query.id, text: "✅ 验证通过" });

      const { verifyEpoch } = await getAuthEpochs(env);
      await Promise.all([
        env.TOPIC_MAP.put(`verified:${userId}`, `v:${verifyEpoch}`, { expirationTtl: 2592000 }),
        env.TOPIC_MAP.delete(`fail:${userId}`),
        env.TOPIC_MAP.delete(`cooldown:${userId}`),
      ]);

      await tgCall(env, "editMessageText", {
        chat_id: userId,
        message_id: query.message.message_id,
        text: "✅ **验证成功**\n\n现在可以发送您的消息了。",
        parse_mode: "Markdown",
      });
    } else {
      // 记录错误次数：错 1 次冷却 60 秒，累计错 3 次临时拉黑 24 小时
      const prevFails = Number((await env.TOPIC_MAP.get(`fail:${userId}`)) || "0");
      const fails = prevFails + 1;

      if (fails >= 3) {
        await Promise.all([
          env.TOPIC_MAP.put(`tempban:${userId}`, "1", { expirationTtl: 86400 }),
          env.TOPIC_MAP.delete(`fail:${userId}`),
        ]);
        await tgCall(env, "answerCallbackQuery", {
          callback_query_id: query.id,
          text: "🚫 验证多次失败，已暂停服务 24 小时",
          show_alert: true,
        });
        await tgCall(env, "editMessageText", {
          chat_id: userId,
          message_id: query.message.message_id,
          text: "🚫 **验证多次失败**\n\n已暂停接收消息 24 小时。",
          parse_mode: "Markdown",
        });
      } else {
        await Promise.all([
          env.TOPIC_MAP.put(`fail:${userId}`, String(fails), { expirationTtl: 3600 }),
          env.TOPIC_MAP.put(`cooldown:${userId}`, "1", { expirationTtl: 60 }),
        ]);
        await tgCall(env, "answerCallbackQuery", {
          callback_query_id: query.id,
          text: `❌ 答案错误（${fails}/3），请 1 分钟后重试`,
          show_alert: true,
        });
        await tgCall(env, "editMessageText", {
          chat_id: userId,
          message_id: query.message.message_id,
          text: `❌ **验证失败 (${fails}/3)**\n\n本题已作废，请 1 分钟后重新发送消息获取新题目。`,
          parse_mode: "Markdown",
        });
      }
    }
  } catch (e) {
    console.error("Callback Error", e);
    await tgCall(env, "answerCallbackQuery", {
      callback_query_id: query.id,
      text: `⚠️ 系统错误: ${e.message}`,
      show_alert: true,
    });
  }
}

// ---------------- 风控与内容检测辅助函数 ----------------

async function getAuthEpochs(env) {
  const [verifyEpoch, trustEpoch] = await Promise.all([
    env.TOPIC_MAP.get("config:verify_epoch"),
    env.TOPIC_MAP.get("config:trust_epoch"),
  ]);
  return {
    verifyEpoch: verifyEpoch || "1",
    trustEpoch: trustEpoch || "0",
  };
}

function isTrustedValue(verified, trustEpoch) {
  if (!verified) return false;
  if (verified === `trusted:${trustEpoch}`) return true;
  // 兼容旧版 v4.2 的 "trusted" 标记（在未执行 /resettrust 前保持有效）
  if (trustEpoch === "0" && verified === "trusted") return true;
  return false;
}

async function getBlockedWords(env) {
  const words = await env.TOPIC_MAP.get("config:blockwords", { type: "json" });
  return Array.isArray(words) ? words : [];
}

async function containsBlockedWord(text, env) {
  const words = await getBlockedWords(env);
  if (words.length === 0) return false;
  const lower = text.toLowerCase();
  return words.some((w) => w && lower.includes(w.toLowerCase()));
}

function isForwardedFromChannelOrGroup(msg) {
  if (msg.forward_from_chat) return true;
  if (msg.forward_origin && (msg.forward_origin.type === "channel" || msg.forward_origin.type === "chat")) {
    return true;
  }
  return false;
}

function hasLinkOrMention(msg) {
  const entities = [...(msg.entities || []), ...(msg.caption_entities || [])];
  for (const ent of entities) {
    if (ent.type === "url" || ent.type === "text_link" || ent.type === "mention") {
      return true;
    }
  }
  const text = [msg.text || "", msg.caption || ""].join(" ");
  if (/(https?:\/\/|t\.me\/|telegram\.me\/|@[a-zA-Z0-9_]{4,})/i.test(text)) {
    return true;
  }
  return false;
}

// ---------------- 话题与索引辅助函数 ----------------

async function createTopic(from, key, userId, env) {
  const title = buildTopicTitle(from);
  if (!env.SUPERGROUP_ID.toString().startsWith("-100")) throw new Error("SUPERGROUP_ID必须以-100开头");
  const res = await tgCall(env, "createForumTopic", { chat_id: env.SUPERGROUP_ID, name: title });
  if (!res.ok) throw new Error(`创建话题失败: ${res.description}`);
  const threadId = res.result.message_thread_id;
  const rec = { thread_id: threadId, title, closed: false, first_passed: false };
  await Promise.all([
    env.TOPIC_MAP.put(key, JSON.stringify(rec)),
    env.TOPIC_MAP.put(`thread:${threadId}`, String(userId)),
  ]);
  return rec;
}

async function findUserIdByThread(threadId, env) {
  // 优先走反向索引 O(1)
  const cached = await env.TOPIC_MAP.get(`thread:${threadId}`);
  if (cached) return Number(cached);

  // 兼容旧数据：回退遍历并顺手回填索引
  const list = await env.TOPIC_MAP.list({ prefix: "user:" });
  for (const { name } of list.keys) {
    const rec = await env.TOPIC_MAP.get(name, { type: "json" });
    if (rec && Number(rec.thread_id) === Number(threadId)) {
      const uid = Number(name.slice(5));
      await env.TOPIC_MAP.put(`thread:${threadId}`, String(uid));
      return uid;
    }
  }
  return null;
}

async function updateThreadStatus(threadId, isClosed, env) {
  const userId = await findUserIdByThread(threadId, env);
  if (!userId) return;
  const key = `user:${userId}`;
  const rec = await env.TOPIC_MAP.get(key, { type: "json" });
  if (rec) {
    rec.closed = isClosed;
    await env.TOPIC_MAP.put(key, JSON.stringify(rec));
  }
}

function shuffleArray(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function buildTopicTitle(from) {
  const name = ((from.first_name || "") + " " + (from.last_name || "")).trim();
  return (name || "User") + (from.username ? ` @${from.username}` : "");
}

async function tgCall(env, method, body) {
  const base = env.API_BASE || "https://api.telegram.org";
  const resp = await fetch(`${base}/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return await resp.json();
}

async function handleMediaGroup(msg, env, ctx, { direction, targetChat, threadId }) {
  const groupId = msg.media_group_id;
  const key = `mg:${direction}:${groupId}`;
  const item = extractMedia(msg);
  if (!item) {
    await tgCall(env, "copyMessage", {
      chat_id: targetChat,
      from_chat_id: msg.chat.id,
      message_id: msg.message_id,
      message_thread_id: threadId,
    });
    return;
  }
  let rec = await env.TOPIC_MAP.get(key, { type: "json" });
  if (!rec) rec = { direction, targetChat, threadId, items: [], last_ts: Date.now() };
  rec.items.push({ ...item, msg_id: msg.message_id });
  rec.last_ts = Date.now();
  await env.TOPIC_MAP.put(key, JSON.stringify(rec), { expirationTtl: 60 });
  ctx.waitUntil(delaySend(env, key, rec.last_ts));
}

function extractMedia(msg) {
  if (msg.photo) return { type: "photo", id: msg.photo.pop().file_id, cap: msg.caption };
  if (msg.video) return { type: "video", id: msg.video.file_id, cap: msg.caption };
  if (msg.document) return { type: "document", id: msg.document.file_id, cap: msg.caption };
  return null;
}

async function flushExpiredMediaGroups(env, now) {}

async function delaySend(env, key, ts) {
  await new Promise((r) => setTimeout(r, 2000));
  const rec = await env.TOPIC_MAP.get(key, { type: "json" });
  if (rec && rec.last_ts === ts) {
    const media = rec.items.map((it, i) => ({ type: it.type, media: it.id, caption: i === 0 ? it.cap : "" }));
    if (media.length > 0) {
      await tgCall(env, "sendMediaGroup", {
        chat_id: rec.targetChat,
        message_thread_id: rec.threadId,
        media,
      });
    }
    await env.TOPIC_MAP.delete(key);
  }
}
