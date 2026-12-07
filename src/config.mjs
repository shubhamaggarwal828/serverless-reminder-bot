import { SSMClient, GetParametersByPathCommand } from '@aws-sdk/client-ssm';
import { TELEGRAM_WEBHOOK_CIDRS } from './auth.mjs';

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_LLM_MODELS = ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'];

let cachedConfig = null;
let cacheExpiresAt = 0;

/**
 * Loads configuration from AWS Systems Manager Parameter Store (under SSM_PREFIX)
 * with in-memory caching across warm Lambda invocations, plus env fallbacks.
 */
export async function loadConfig({ ssmClient, forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && cachedConfig && now < cacheExpiresAt) {
    return cachedConfig;
  }

  const prefix = process.env.SSM_PREFIX || '/reminder-bot/';
  const normalizedPrefix = prefix.endsWith('/') ? prefix : `${prefix}/`;
  const params = {};

  if (process.env.SKIP_SSM !== 'true') {
    const client = ssmClient || new SSMClient({});
    let nextToken;

    do {
      const response = await client.send(
        new GetParametersByPathCommand({
          Path: normalizedPrefix,
          Recursive: true,
          WithDecryption: true,
          NextToken: nextToken,
        })
      );

      for (const param of response.Parameters || []) {
        const key = param.Name?.slice(normalizedPrefix.length);
        if (key) {
          params[key] = param.Value ?? '';
        }
      }
      nextToken = response.NextToken;
    } while (nextToken);
  }

  const get = (key, fallback = '') => process.env[key] || params[key] || fallback;

  const llmModels = parseModelList(get('LLM_MODELS', ''), get('LLM_MODEL', ''));

  cachedConfig = {
    tableName: get('DYNAMODB_TABLE', 'reminders'),
    timezone: get('TIMEZONE', 'Asia/Kolkata'),
    allowedChatIds: parseAllowedChatIds(get('ALLOWED_CHAT_IDS', '[]')),
    llmApiKey: get('LLM_API_KEY'),
    llmBaseUrl: get('LLM_BASE_URL', 'https://api.groq.com/openai/v1').replace(/\/+$/, ''),
    llmModel: llmModels[0],
    llmModels,
    mailtrapApiKey: get('MAILTRAP_API_KEY'),
    mailtrapApiUrl: get('MAILTRAP_API_URL', 'https://send.api.mailtrap.io/api/send'),
    emailFrom: get('EMAIL_FROM'),
    emailFromName: get('EMAIL_FROM_NAME', 'Reminder Bot'),
    emailTo: get('EMAIL_TO'),
    telegramSecretToken: get('TELEGRAM_SECRET_TOKEN'),
    telegramBotToken: get('TELEGRAM_BOT_TOKEN'),
    allowedTelegramCidrs: parseCidrList(get('ALLOWED_TELEGRAM_CIDRS', '')),
    enforceTelegramIpAllowlist: get('ENFORCE_TELEGRAM_IP_ALLOWLIST', 'true') !== 'false',
    discordPublicKey: get('DISCORD_PUBLIC_KEY'),
  };

  const ttlMs = Number(process.env.SSM_CACHE_TTL_MS ?? DEFAULT_CACHE_TTL_MS);
  cacheExpiresAt = now + (Number.isFinite(ttlMs) ? ttlMs : DEFAULT_CACHE_TTL_MS);

  return cachedConfig;
}

/**
 * Clears the in-memory parameter cache (primarily for tests).
 */
export function clearConfigCache() {
  cachedConfig = null;
  cacheExpiresAt = 0;
}

/**
 * Parses ALLOWED_CHAT_IDS from a JSON array string or comma-separated list.
 */
export function parseAllowedChatIds(raw) {
  if (Array.isArray(raw)) {
    return new Set(raw.map((id) => String(id).trim()).filter(Boolean));
  }
  if (!raw || typeof raw !== 'string') {
    return new Set();
  }

  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return new Set(parsed.map((id) => String(id).trim()).filter(Boolean));
      }
    } catch {
      // Fall through to comma-separated parsing if JSON is malformed.
    }
  }

  return new Set(
    trimmed
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
  );
}

/**
 * Parses comma-separated LLM_MODELS (falling back to single LLM_MODEL or defaults).
 */
export function parseModelList(modelsRaw, singleModelRaw) {
  const raw = modelsRaw || singleModelRaw || '';
  const list = String(raw)
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);

  if (list.length === 0) {
    return [...DEFAULT_LLM_MODELS];
  }
  return [...new Set(list)];
}

/**
 * Parses comma-separated ALLOWED_TELEGRAM_CIDRS, defaulting to official Telegram webhook subnets.
 */
export function parseCidrList(raw) {
  const list = String(raw || '')
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  return list.length > 0 ? list : [...TELEGRAM_WEBHOOK_CIDRS];
}
