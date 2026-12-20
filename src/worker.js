// Cloudflare Worker：Telegram 双向机器人 (防广告加强版 v5.2)
// 变更说明：
// 1. 人机验证升级：动态随机算术题；答错即作废 + 冷却 60 秒；累计错 3 次自动拉黑 24 小时；取消未验证自动补发。
// 2. 全局一键重置与帮助：新增 /help、/resetall（重置普通已验证用户，保留 /trust）、/resettrust（清空 /trust 白名单）、/resetall all（全部重置）；升级后自动失效旧版 v4.2 普通验证记录。
// 3. 新对话首条风控：非 /trust 用户的第 1 条消息禁止转发频道/群组或包含链接/@用户名（带友好提示），第 2 条起放行。
// 4. TG 群内管理违禁词：支持 /addword、/delword、/words（存在 TOPIC_MAP KV，无需改 CF 代码），命中静默拦截。
// 5. 修复与兼容：修复 General 常规话题发送指令携带 thread_id=1 导致无响应的问题；群指令与话题指令均兼容 @机器人名 后缀；Markdown 解析失败自动降级纯文本回复；支持可选 WEBHOOK_SECRET 校验与 thread 反向索引。

export default {
  async fetch(request, env, ctx) {
    // --- 1. 环境自检 ---
    if (!env.TOPIC_MAP) return new Response("Error: KV 'TOPIC_MAP' not bound.");
    if (!env.BOT_TOKEN) return new Response("Error: BOT_TOKEN not set.");
    if (!env.SUPERGROUP_ID) return new Response("Error: SUPERGROUP_ID not set.");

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
        await handlePrivateMessage(msg, env, ctx);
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

async function handlePrivateMessage(msg, env, ctx) {
  const userId = msg.chat.id;
  const key = `user:${userId}`;

  // 1. 过滤掉非 /start 的指令
  if (msg.text && msg.text.startsWith("/") && msg.text.trim() !== "/start") {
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
    // 检查答错后的冷却时间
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
    const helpText = [
      "🤖 *TG Topic Bot v5.2 指令说明*",
      "",
      "*群全局指令（General 或任意话题）*",
      "• `/help` — 查看本帮助与当前版本",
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

// ---------------- 动态算术验证模块 ----------------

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
