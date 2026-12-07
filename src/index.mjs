import { loadConfig } from './config.mjs';
import {
  addDaysToIsoDate,
  addMonthsToIsoDate,
  getEffectiveRemindDays,
  getTodayInTimezone,
  isRenewalTask,
} from './date.mjs';
import { collectDigestReminders } from './digest.mjs';
import { isAllowedTelegramIp, verifyTelegramSecret } from './auth.mjs';
import {
  answerTelegramCallback,
  editTelegramMessage,
  parseTelegramWebhook,
  sendTelegramReply,
} from './platforms.mjs';
import { parseMessageWithAi } from './ai.mjs';
import { createReminderStore } from './db.mjs';
import { sendMailtrapReminderEmail } from './email.mjs';
import {
  buildCardListingReply,
  buildTaskActionKeyboard,
  formatTaskCardText,
  handleBotMessage,
} from './bot.mjs';

function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function decodeBody(event) {
  if (!event.body) return '';
  return event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
}

async function deliverTelegramReply({ botToken, chatId, reply, replyTelegram }) {
  if (reply.cards && reply.cards.length > 0) {
    await replyTelegram(botToken, chatId, reply.text);
    for (const card of reply.cards) {
      await replyTelegram(botToken, chatId, card.text, {
        replyMarkup: { inline_keyboard: card.inlineKeyboard },
      });
    }
    if (reply.overflowText) {
      await replyTelegram(botToken, chatId, reply.overflowText);
    }
    return;
  }

  if (reply.inlineKeyboard) {
    await replyTelegram(botToken, chatId, reply.text, {
      replyMarkup: { inline_keyboard: reply.inlineKeyboard },
    });
    return;
  }

  await replyTelegram(botToken, chatId, reply.text);
}

/**
 * Runs the daily EventBridge digest: fetches overdue + today + 7d/15d reminders in Asia/Kolkata,
 * sends the styled Mailtrap email, and pushes interactive cards to Telegram chats.
 */
export async function runDailyDigest({
  config,
  store,
  sendEmail = sendMailtrapReminderEmail,
  replyTelegram,
  now = new Date(),
} = {}) {
  const today = getTodayInTimezone(config.timezone, now);
  const reminders = await collectDigestReminders({ store, today });
  if (reminders.length === 0) {
    return { sent: false, emailSent: false, telegramSent: 0, today, count: 0 };
  }

  let emailSent = false;
  try {
    await sendEmail({
      apiKey: config.mailtrapApiKey,
      apiUrl: config.mailtrapApiUrl,
      fromEmail: config.emailFrom,
      fromName: config.emailFromName,
      toEmail: config.emailTo,
      today,
      reminders,
    });
    emailSent = true;
  } catch (err) {
    console.error('Failed morning Mailtrap email:', err);
  }

  let telegramSent = 0;
  const telegramChatIds = [...(config.allowedChatIds || [])].filter((id) => /^-?\d+$/.test(id));
  if (config.telegramBotToken && replyTelegram && telegramChatIds.length > 0) {
    const reply = buildCardListingReply(
      `☀️ Morning Digest (${today}) — ${reminders.length} reminder(s):`,
      reminders
    );
    for (const chatId of telegramChatIds) {
      try {
        await deliverTelegramReply({
          botToken: config.telegramBotToken,
          chatId,
          reply,
          replyTelegram,
        });
        telegramSent += 1;
      } catch (err) {
        console.error(`Failed morning Telegram push to ${chatId}:`, err);
      }
    }
  }

  return {
    sent: emailSent || telegramSent > 0,
    emailSent,
    telegramSent,
    today,
    count: reminders.length,
  };
}

/**
 * Creates a testable AWS Lambda handler (supports Function URL HTTP v2 and EventBridge Scheduler).
 */
export function createLambdaHandler({
  getConfig = loadConfig,
  createStore = createReminderStore,
  parseMessage = parseMessageWithAi,
  sendEmail = sendMailtrapReminderEmail,
  replyTelegram = sendTelegramReply,
  editTelegram = editTelegramMessage,
  answerCallback = answerTelegramCallback,
} = {}) {
  return async function handler(event) {
    const config = await getConfig();
    const store = createStore({ tableName: config.tableName });

    // 1. EventBridge Scheduler invocation (no HTTP requestContext)
    if (!event?.requestContext?.http) {
      const result = await runDailyDigest({ config, store, sendEmail, replyTelegram });
      return { statusCode: 200, ...result };
    }

    const method = event.requestContext.http.method?.toUpperCase();
    const path = event.rawPath || event.requestContext.http.path || '/';
    const headers = event.headers || {};
    const sourceIp = event.requestContext.http.sourceIp || '';

    if (method === 'GET' && path === '/health') {
      if (!verifyTelegramSecret(headers, config.telegramSecretToken)) {
        return jsonResponse(404, { error: 'Not Found' });
      }
      return jsonResponse(200, { ok: true, timezone: config.timezone });
    }

    if (method !== 'POST') {
      return jsonResponse(405, { error: 'Method Not Allowed' });
    }

    const rawBody = decodeBody(event);

    if (path === '/webhook/telegram') {
      return handleTelegram({
        rawBody,
        headers,
        sourceIp,
        config,
        store,
        parseMessage,
        sendEmail,
        replyTelegram,
        editTelegram,
        answerCallback,
      });
    }

    return jsonResponse(404, { error: 'Not Found' });
  };
}

async function handleTelegram({
  rawBody,
  headers,
  sourceIp,
  config,
  store,
  parseMessage,
  sendEmail,
  replyTelegram,
  editTelegram,
  answerCallback,
}) {
  if (
    config.enforceTelegramIpAllowlist !== false &&
    !isAllowedTelegramIp(sourceIp, config.allowedTelegramCidrs)
  ) {
    return jsonResponse(403, { error: 'Forbidden' });
  }

  if (!verifyTelegramSecret(headers, config.telegramSecretToken)) {
    return jsonResponse(401, { error: 'Invalid Telegram secret token' });
  }

  const payload = safeJsonParse(rawBody);
  if (!payload) return jsonResponse(400, { error: 'Invalid JSON' });

  const parsed = parseTelegramWebhook(payload);
  if (parsed.ignore) return jsonResponse(200, { ok: true });

  if (!config.allowedChatIds.has(parsed.senderId)) {
    if (parsed.isCallback) {
      await answerCallback(config.telegramBotToken, parsed.callbackQueryId, 'Unauthorized');
    }
    return jsonResponse(200, { ok: true });
  }

  if (parsed.isCallback) {
    await handleTelegramCallback({
      parsed,
      config,
      store,
      replyTelegram,
      editTelegram,
      answerCallback,
    });
    return jsonResponse(200, { ok: true });
  }

  const reply = await handleBotMessage({
    text: parsed.text,
    platform: parsed.platform,
    senderId: parsed.senderId,
    config,
    store,
    parseMessage,
    sendEmail,
  });

  await deliverTelegramReply({
    botToken: config.telegramBotToken,
    chatId: parsed.replyTarget,
    reply,
    replyTelegram,
  });

  return jsonResponse(200, { ok: true });
}

async function scheduleNextCycle({ item, intervalCode, store, senderId }) {
  const months = intervalCode === '6m' ? 6 : 12;
  const nextDue = addMonthsToIsoDate(item.due_date, months);
  const [created] = await store.addReminders(
    [
      {
        task: item.task,
        due_date: nextDue,
        remind_days_before: getEffectiveRemindDays(item),
      },
    ],
    { platform: item.platform || 'telegram', senderId }
  );
  return created;
}

async function handleTelegramCallback({
  parsed,
  config,
  store,
  replyTelegram,
  editTelegram,
  answerCallback,
}) {
  const { callbackQueryId, replyTarget, messageId, data, senderId } = parsed;
  const [action, key, value] = data.split(':');

  if (action === 'delall') {
    if (key === 'confirm') {
      const deleted = await store.deleteAllReminders();
      await answerCallback(config.telegramBotToken, callbackQueryId, 'All reminders deleted');
      await editTelegram(
        config.telegramBotToken,
        replyTarget,
        messageId,
        `🗑️ Deleted ${deleted.length} reminder(s) and reset task keys to #1. Ready for fresh reminders!`
      );
      return;
    }
    await answerCallback(config.telegramBotToken, callbackQueryId, 'Cancelled');
    await editTelegram(
      config.telegramBotToken,
      replyTarget,
      messageId,
      '❌ Cancelled delete all. All reminders kept.'
    );
    return;
  }

  if (!key) {
    await answerCallback(config.telegramBotToken, callbackQueryId, 'Invalid action');
    return;
  }

  if (action === 'done') {
    const updated = await store.markCompleted([key]);
    if (updated.length === 0) {
      await answerCallback(config.telegramBotToken, callbackQueryId, 'Already closed or missing');
      return;
    }
    const item = updated[0];
    const followUpMarkup = isRenewalTask(item)
      ? {
          inline_keyboard: [
            [
              { text: '🔁 Schedule +6M', callback_data: `schednext:${key}:6m` },
              { text: '🔁 Schedule +1Y', callback_data: `schednext:${key}:1y` },
            ],
          ],
        }
      : null;

    await answerCallback(config.telegramBotToken, callbackQueryId, `Completed #${key}`);
    await editTelegram(
      config.telegramBotToken,
      replyTarget,
      messageId,
      `✅ Completed [#${item.taskKey}]: ${item.task}`,
      followUpMarkup
    );
    return;
  }

  if (action === 'renew' && value) {
    const existing = await store.getReminderByKey(key);
    if (!existing || existing.status !== 'pending') {
      await answerCallback(config.telegramBotToken, callbackQueryId, 'Already closed or missing');
      return;
    }
    await store.markCompleted([key]);
    const nextItem = await scheduleNextCycle({ item: existing, intervalCode: value, store, senderId });
    await answerCallback(
      config.telegramBotToken,
      callbackQueryId,
      `Renewed -> #${nextItem.taskKey} (${nextItem.due_date})`
    );
    await editTelegram(
      config.telegramBotToken,
      replyTarget,
      messageId,
      `✅ Completed [#${existing.taskKey}]: ${existing.task}\n🔁 Next renewal [#${nextItem.taskKey}] scheduled for ${nextItem.due_date}`
    );
    return;
  }

  if (action === 'schednext' && value) {
    const existing = await store.getReminderByKey(key);
    if (!existing) {
      await answerCallback(config.telegramBotToken, callbackQueryId, 'Reminder not found');
      return;
    }
    const nextItem = await scheduleNextCycle({ item: existing, intervalCode: value, store, senderId });
    await answerCallback(
      config.telegramBotToken,
      callbackQueryId,
      `Scheduled #${nextItem.taskKey} (${nextItem.due_date})`
    );
    await editTelegram(
      config.telegramBotToken,
      replyTarget,
      messageId,
      `✅ Completed [#${existing.taskKey}]: ${existing.task}\n🔁 Scheduled next [#${nextItem.taskKey}] for ${nextItem.due_date}`
    );
    return;
  }

  if (action === 'del') {
    const deleted = await store.deleteReminders([key]);
    if (deleted.length === 0) {
      await answerCallback(config.telegramBotToken, callbackQueryId, 'Reminder not found');
      return;
    }
    await answerCallback(config.telegramBotToken, callbackQueryId, `Deleted #${key}`);
    await editTelegram(
      config.telegramBotToken,
      replyTarget,
      messageId,
      `🗑️ Deleted [#${deleted[0].taskKey}]: ${deleted[0].task}`
    );
    return;
  }

  if (action === 'date') {
    const item = await store.getReminderByKey(key);
    if (!item || item.status !== 'pending') {
      await answerCallback(config.telegramBotToken, callbackQueryId, 'Task is no longer pending');
      return;
    }
    const today = getTodayInTimezone(config.timezone);
    const tomorrow = addDaysToIsoDate(today, 1);
    const plus7 = addDaysToIsoDate(today, 7);
    const plus1Month = addMonthsToIsoDate(today, 1);

    await answerCallback(config.telegramBotToken, callbackQueryId, 'Pick a new date');
    await editTelegram(
      config.telegramBotToken,
      replyTarget,
      messageId,
      `${formatTaskCardText(item)}\n\nChoose a new due date:`,
      {
        inline_keyboard: [
          [
            { text: `Today (${today})`, callback_data: `setdate:${key}:${today}` },
            { text: `Tomorrow (${tomorrow})`, callback_data: `setdate:${key}:${tomorrow}` },
          ],
          [
            { text: `+7 Days (${plus7})`, callback_data: `setdate:${key}:${plus7}` },
            { text: `+1 Month (${plus1Month})`, callback_data: `setdate:${key}:${plus1Month}` },
          ],
          [
            { text: '✏️ Custom Date', callback_data: `askdate:${key}` },
            { text: '↩️ Back', callback_data: `back:${key}` },
          ],
        ],
      }
    );
    return;
  }

  if (action === 'setdate' && value) {
    const updated = await store.updateReminder(key, { due_date: value });
    if (!updated) {
      await answerCallback(config.telegramBotToken, callbackQueryId, 'Reminder not found');
      return;
    }
    await answerCallback(config.telegramBotToken, callbackQueryId, `Moved to ${value}`);
    await editTelegram(
      config.telegramBotToken,
      replyTarget,
      messageId,
      formatTaskCardText(updated),
      { inline_keyboard: buildTaskActionKeyboard(updated) }
    );
    return;
  }

  if (action === 'askdate') {
    const item = await store.getReminderByKey(key);
    if (!item || item.status !== 'pending') {
      await answerCallback(config.telegramBotToken, callbackQueryId, 'Task is no longer pending');
      return;
    }
    await answerCallback(config.telegramBotToken, callbackQueryId, 'Reply with a new date');
    await editTelegram(
      config.telegramBotToken,
      replyTarget,
      messageId,
      formatTaskCardText(item),
      { inline_keyboard: buildTaskActionKeyboard(item) }
    );
    await replyTelegram(
      config.telegramBotToken,
      replyTarget,
      `Reply with new date for [#${key}] (${item.task}) — e.g. "10 nov 2027" or "next Friday":`,
      { replyMarkup: { force_reply: true, selective: true } }
    );
    return;
  }

  if (action === 'back') {
    const item = await store.getReminderByKey(key);
    if (!item) {
      await answerCallback(config.telegramBotToken, callbackQueryId, 'Reminder not found');
      return;
    }
    await answerCallback(config.telegramBotToken, callbackQueryId);
    await editTelegram(
      config.telegramBotToken,
      replyTarget,
      messageId,
      formatTaskCardText(item),
      { inline_keyboard: buildTaskActionKeyboard(item) }
    );
    return;
  }

  await answerCallback(config.telegramBotToken, callbackQueryId, 'Unknown action');
}

function safeJsonParse(str) {
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

export const handler = createLambdaHandler();
