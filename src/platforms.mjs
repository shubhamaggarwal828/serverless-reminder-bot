import https from 'node:https';

const TELEGRAM_TIMEOUT_MS = 8000;
const TELEGRAM_MAX_ATTEMPTS = 3;
const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

const ipv4KeepAliveAgent = new https.Agent({
  keepAlive: true,
  family: 4,
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Performs an IPv4-only HTTPS POST to avoid AWS Lambda non-VPC IPv6/Happy Eyeballs stalls.
 */
function postTelegramIpv4(url, init = {}, timeoutMs = TELEGRAM_TIMEOUT_MS) {
  const payload = typeof init.body === 'string' ? init.body : '';
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: init.method || 'POST',
        agent: ipv4KeepAliveAgent,
        family: 4,
        headers: {
          ...init.headers,
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode || 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            async text() {
              return raw;
            },
            async json() {
              return JSON.parse(raw);
            },
          });
        });
      }
    );

    req.on('timeout', () => {
      const err = new Error(`Telegram request timed out after ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      req.destroy(err);
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function callTelegramApi(
  botToken,
  method,
  body,
  fetchImpl = postTelegramIpv4,
  { maxAttempts = TELEGRAM_MAX_ATTEMPTS, retryDelayMs = 400 } = {}
) {
  if (!botToken) return null;
  const url = `https://api.telegram.org/bot${botToken}/${method}`;
  const reqInit = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };

  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, reqInit);
      if (response.ok) {
        return response.json();
      }
      const errText = await response.text();
      const apiErr = new Error(`Telegram ${method} failed (${response.status}): ${errText}`);
      apiErr.retryable = RETRYABLE_HTTP_STATUSES.has(response.status);
      if (!apiErr.retryable || attempt === maxAttempts) {
        throw apiErr;
      }
      lastError = apiErr;
    } catch (err) {
      lastError = err;
      if (attempt === maxAttempts || err?.retryable === false) {
        throw err;
      }
    }
    if (retryDelayMs > 0) {
      await sleep(retryDelayMs * attempt);
    }
  }
  throw lastError;
}

/**
 * Sends a Telegram message, optionally attaching reply_markup (inline_keyboard or force_reply).
 */
export async function sendTelegramReply(
  botToken,
  chatId,
  text,
  options = {},
  fetchImpl = postTelegramIpv4
) {
  if (!botToken || !chatId) return null;
  const payload = { chat_id: chatId, text };
  if (options.replyMarkup) {
    payload.reply_markup = options.replyMarkup;
  }
  return callTelegramApi(botToken, 'sendMessage', payload, fetchImpl, options.retryOptions);
}

/**
 * Edits an existing Telegram message's text and optional inline keyboard.
 */
export async function editTelegramMessage(
  botToken,
  chatId,
  messageId,
  text,
  replyMarkup = null,
  fetchImpl = postTelegramIpv4
) {
  if (!botToken || !chatId || !messageId) return null;
  const payload = {
    chat_id: chatId,
    message_id: messageId,
    text,
    reply_markup: replyMarkup || { inline_keyboard: [] },
  };
  return callTelegramApi(botToken, 'editMessageText', payload, fetchImpl);
}

/**
 * Acknowledges a Telegram inline button press so the client spinner stops.
 */
export async function answerTelegramCallback(
  botToken,
  callbackQueryId,
  text = '',
  fetchImpl = postTelegramIpv4
) {
  if (!botToken || !callbackQueryId) return null;
  return callTelegramApi(
    botToken,
    'answerCallbackQuery',
    { callback_query_id: callbackQueryId, text },
    fetchImpl
  );
}

/**
 * Extracts normalized message or callback_query info from a Telegram webhook payload.
 */
export function parseTelegramWebhook(payload) {
  if (payload?.callback_query) {
    const cq = payload.callback_query;
    const chatType = cq.message?.chat?.type;
    if (chatType && chatType !== 'private') {
      return { ignore: true };
    }
    const chatId = cq.message?.chat?.id ?? cq.from?.id;
    if (!chatId || typeof cq.data !== 'string') {
      return { ignore: true };
    }
    return {
      ignore: false,
      isCallback: true,
      platform: 'telegram',
      callbackQueryId: cq.id,
      senderId: String(chatId),
      replyTarget: chatId,
      messageId: cq.message?.message_id,
      data: cq.data,
    };
  }

  const message = payload?.message;
  if (!message || !message.chat || typeof message.text !== 'string') {
    return { ignore: true };
  }
  if (message.chat.type && message.chat.type !== 'private') {
    return { ignore: true };
  }

  let text = message.text.trim();
  const replyPrompt = message.reply_to_message?.text || '';
  const customDatePromptMatch = replyPrompt.match(/new date for \[#(\d+)\]/i);
  if (customDatePromptMatch && text) {
    text = `move #${customDatePromptMatch[1]} to ${text}`;
  }

  return {
    ignore: false,
    isCallback: false,
    platform: 'telegram',
    senderId: String(message.chat.id),
    replyTarget: message.chat.id,
    text,
  };
}

/**
 * Extracts normalized handshake or command text from a Discord Interactions payload.
 */
export function parseDiscordWebhook(payload) {
  if (payload?.type === 1) {
    return { isPing: true };
  }

  if (payload?.type !== 2) {
    return { ignore: true };
  }

  const userId = payload.member?.user?.id || payload.user?.id;
  if (!userId) {
    return { ignore: true };
  }

  const optionValue = extractDiscordText(payload.data);
  if (!optionValue) {
    return { ignore: true };
  }

  return {
    ignore: false,
    isPing: false,
    platform: 'discord',
    senderId: String(userId),
    text: optionValue.trim(),
  };
}

function extractDiscordText(data) {
  if (!data) return '';
  if (Array.isArray(data.options) && data.options.length > 0) {
    const first = data.options[0];
    if (typeof first.value === 'string') {
      if (data.name && data.name !== 'remind' && data.name !== 'bot') {
        return `${data.name} ${first.value}`;
      }
      return first.value;
    }
  }
  return typeof data.name === 'string' ? data.name : '';
}
