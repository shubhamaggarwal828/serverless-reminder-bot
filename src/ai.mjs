import {
  ADVANCE_REMIND_DAYS,
  DEFAULT_REMIND_DAYS,
  getEffectiveRemindDays,
  getTodayInTimezone,
  getWeekdayInTimezone,
} from './date.mjs';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_EXPANDED_TASKS = 31;
const DEFAULT_MODELS = ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'];

function extractNumericKeys(arg) {
  const trimmed = (arg || '').trim();
  if (!/^(?:#|R-)?\d+(?:(?:[\s,]+|\s+and\s+)(?:#|R-)?\d+)*$/i.test(trimmed)) {
    return null;
  }
  const keys = [...trimmed.matchAll(/\d+/g)].map((m) => m[0]);
  return keys.length > 0 ? [...new Set(keys)] : null;
}

/**
 * Checks deterministic command shortcuts before hitting the LLM API.
 */
export function tryFastParseCommand(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return null;

  if (/^\/?(help|start|commands)$/i.test(trimmed)) {
    return { action: 'help' };
  }

  if (
    /^\/?(?:week|upcoming)(?:\s+(?:tasks|reminders))?$/i.test(trimmed) ||
    /^\/?(?:this\s+week|next\s+7\s+days)(?:\s+(?:tasks|reminders))?$/i.test(trimmed)
  ) {
    return { action: 'upcoming', days: 7 };
  }

  if (
    /^\/?month(?:\s+(?:tasks|reminders))?$/i.test(trimmed) ||
    /^\/?(?:this\s+month|next\s+30\s+days)(?:\s+(?:tasks|reminders))?$/i.test(trimmed)
  ) {
    return { action: 'upcoming', days: 30 };
  }

  if (/^\/?(?:today|due|daily)(?:\s+(?:tasks|reminders))?$/i.test(trimmed)) {
    return { action: 'today' };
  }

  if (
    /^\/?(?:list|show|get)\s+(?:all\s+)?(?:tasks|reminders)\s+(?:for\s+)?(?:the\s+day|today)$/i.test(
      trimmed
    )
  ) {
    return { action: 'today' };
  }

  if (/^\/?(list|pending|tasks|reminders)(\s+(all|pending|reminders|tasks))*$/i.test(trimmed)) {
    return { action: 'list' };
  }

  if (/^\/?(history|completed)(\s+(reminders|tasks))?$/i.test(trimmed)) {
    return { action: 'history' };
  }

  if (/^\/?(clear|delete|remove|purge)\s+completed(\s+(reminders|tasks))?$/i.test(trimmed)) {
    return { action: 'clear_completed' };
  }

  if (/^\/?(?:delete|clear|remove|purge)\s+all(?:\s+(?:tasks|reminders))?\s+confirm$/i.test(trimmed)) {
    return { action: 'delete_all_confirm' };
  }

  if (/^\/?(?:delete|clear|remove|purge)\s+all(?:\s+(?:tasks|reminders))?$/i.test(trimmed)) {
    return { action: 'delete_all' };
  }

  if (/^\/?(?:(?:send|trigger)\s+)?(?:email|digest)\s+(?:all|pending)(\s+(?:reminders|tasks))?$/i.test(trimmed)) {
    return { action: 'email', scope: 'all' };
  }

  if (/^\/?(?:(?:send|trigger)\s+)?(?:email|digest)(\s+(?:today|daily|reminders))?$/i.test(trimmed)) {
    return { action: 'email', scope: 'today' };
  }

  // Matches: "done 12", "done #12", "complete #4, #5", "close R-12", "done #4 and #5"
  const completeMatch = trimmed.match(
    /^\/?(?:done|complete|completed|close|finish|finished)\s+(.+)$/i
  );
  if (completeMatch) {
    const keys = extractNumericKeys(completeMatch[1]);
    if (keys) {
      return { action: 'complete', keys, keyword: '' };
    }
  }

  // Matches: "delete 12", "del #12, #13", "rm 4 and 5"
  const deleteMatch = trimmed.match(/^\/?(?:delete|del|rm|remove)\s+(.+)$/i);
  if (deleteMatch) {
    const keys = extractNumericKeys(deleteMatch[1]);
    if (keys) {
      return { action: 'delete', keys, keyword: '' };
    }
  }

  return null;
}

/**
 * Strips optional markdown code fences and parses JSON safely.
 */
export function extractJsonFromLlm(content) {
  if (typeof content !== 'string') {
    throw new Error('LLM returned non-string response');
  }
  const cleaned = content
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  return JSON.parse(cleaned);
}

/**
 * Parses natural-language reminder requests, edits, completions, or deletions via Groq/xAI API.
 */
export async function parseMessageWithAi(
  incomingText,
  {
    apiKey,
    baseUrl = 'https://api.groq.com/openai/v1',
    model,
    models,
    timezone = 'Asia/Kolkata',
    now = new Date(),
    fetchImpl = fetch,
  } = {}
) {
  const fastResult = tryFastParseCommand(incomingText);
  if (fastResult) {
    return fastResult;
  }

  if (!apiKey) {
    throw new Error('LLM_API_KEY is not configured');
  }

  const today = getTodayInTimezone(timezone, now);
  const weekday = getWeekdayInTimezone(timezone, now);

  const systemPrompt = [
    `You are a smart reminder assistant JSON parser. Today's date in ${timezone} is ${today} (${weekday}).`,
    'Analyze the user message (English or Hinglish) and return ONLY valid JSON matching ONE of these schemas:',
    '1. Adding reminder(s) (expand multi-day ranges like "for 5 days from 10 dec" into one entry per day, max 31 days):',
    '{"action":"add","tasks":[{"task":"Clean task title","due_date":"YYYY-MM-DD","remind_days_before":[15,7,0]}]}',
    '   - Set "remind_days_before": [15, 7, 0] for renewal/expiry/important milestone tasks (insurance, PUCC, pollution, DL, license, passport, tax, EMI, subscription, etc.).',
    '   - Set "remind_days_before": [0] for simple chores or multi-day daily routine tasks.',
    '2. Completing reminder(s):',
    '{"action":"complete","keys":["12"],"keyword":"search keyword"}',
    '3. Deleting reminder(s):',
    '{"action":"delete","keys":["12"],"keyword":"search keyword"}',
    '4. Clearing completed reminders or deleting all reminders:',
    '{"action":"clear_completed"} or {"action":"delete_all"}',
    '5. Updating/rescheduling an existing reminder by key:',
    '{"action":"update","key":"12","task":"Optional new title","due_date":"Optional YYYY-MM-DD"}',
    '6. Listing tasks for today / upcoming window / all pending / history / email digest / help:',
    '{"action":"today"} or {"action":"upcoming","days":7} or {"action":"list"} or {"action":"history"} or {"action":"email","scope":"today"|"all"} or {"action":"help"}',
    'Rules:',
    `- Resolve relative dates ("today", "tomorrow", "next Monday", "10 dec") relative to ${today}.`,
    '- If a message mentions both an expiry/event date (e.g. "expiring 17 Nov") and an earlier reminder/renewal target date (e.g. "remind on 10 Nov" or "renew before 30 Oct 2027"), set due_date to the reminder/target date AND keep the expiry/event date inside the "task" text (e.g. "Renew Toyota Hyryder insurance (expiring 17 Nov)").',
    '- Clean up obvious typos and capitalize task titles cleanly while keeping vehicle/ID numbers, context dates, and Hinglish meaning intact.',
    '- For complete/delete: put numeric IDs in "keys" if given (otherwise []), and put subject keywords in "keyword".',
    `- If no due date is mentioned for "add", default due_date to ${today}.`,
  ].join('\n');

  const candidateModels =
    Array.isArray(models) && models.length > 0
      ? models
      : model
        ? [model]
        : DEFAULT_MODELS;

  let lastError;
  for (const currentModel of candidateModels) {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: currentModel,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: incomingText },
        ],
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      if (response.status === 401 || response.status === 403) {
        throw new Error(`LLM API auth failed (${response.status}): ${errText}`);
      }
      lastError = new Error(`Model ${currentModel} failed (${response.status}): ${errText}`);
      continue;
    }

    try {
      const data = await response.json();
      const content = data?.choices?.[0]?.message?.content;
      const parsed = extractJsonFromLlm(content);
      return normalizeParsedIntent(parsed, today);
    } catch (err) {
      lastError = new Error(`Model ${currentModel} invalid JSON: ${err.message}`);
    }
  }

  throw lastError || new Error('All configured LLM models failed');
}

function normalizeParsedIntent(parsed, today) {
  if (Array.isArray(parsed)) {
    return {
      action: 'add',
      tasks: normalizeTasks(parsed, today),
    };
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Unexpected AI JSON structure');
  }

  if (
    parsed.action === 'today' ||
    parsed.action === 'list' ||
    parsed.action === 'history' ||
    parsed.action === 'help' ||
    parsed.action === 'clear_completed' ||
    parsed.action === 'delete_all' ||
    parsed.action === 'delete_all_confirm'
  ) {
    return { action: parsed.action };
  }

  if (parsed.action === 'upcoming') {
    const days = Number(parsed.days);
    return {
      action: 'upcoming',
      days: Number.isInteger(days) && days >= 1 && days <= 365 ? days : 7,
    };
  }

  if (parsed.action === 'email') {
    return {
      action: 'email',
      scope: parsed.scope === 'all' ? 'all' : 'today',
    };
  }

  if (parsed.action === 'complete' || parsed.action === 'delete') {
    const keys = Array.isArray(parsed.keys)
      ? parsed.keys.map((k) => String(k).replace(/\D/g, '')).filter(Boolean)
      : [];
    const keyword =
      typeof parsed.keyword === 'string'
        ? parsed.keyword.trim()
        : typeof parsed.task_id_or_keyword === 'string'
          ? parsed.task_id_or_keyword.trim()
          : '';
    return {
      action: parsed.action,
      keys: [...new Set(keys)],
      keyword,
    };
  }

  if (parsed.action === 'update') {
    const key = String(parsed.key || '').replace(/\D/g, '');
    const task = typeof parsed.task === 'string' ? parsed.task.trim() : '';
    const dueDate =
      typeof parsed.due_date === 'string' && ISO_DATE_RE.test(parsed.due_date.trim())
        ? parsed.due_date.trim()
        : '';
    return { action: 'update', key, task, due_date: dueDate };
  }

  const rawTasks = Array.isArray(parsed.tasks) ? parsed.tasks : [];
  return {
    action: 'add',
    tasks: normalizeTasks(rawTasks, today),
  };
}

function normalizeTasks(rawTasks, today) {
  const validTasks = rawTasks.filter((item) => item && typeof item.task === 'string' && item.task.trim());
  const distinctTitles = new Set(validTasks.map((item) => item.task.trim().toLowerCase()));
  const isRepeatedDailySeries = validTasks.length > 1 && distinctTitles.size === 1;

  return validTasks
    .slice(0, MAX_EXPANDED_TASKS)
    .map((item) => {
      const task = item.task.trim();
      const due_date =
        typeof item.due_date === 'string' && ISO_DATE_RE.test(item.due_date.trim())
          ? item.due_date.trim()
          : today;

      let remind_days_before;
      if (Array.isArray(item.remind_days_before) && item.remind_days_before.length > 0) {
        const parsed = item.remind_days_before
          .map((n) => Number(n))
          .filter((n) => Number.isInteger(n) && n >= 0 && n <= 365);
        remind_days_before =
          parsed.length > 0 ? [...new Set([0, ...parsed])].sort((a, b) => b - a) : undefined;
      }

      if (!remind_days_before) {
        remind_days_before = isRepeatedDailySeries
          ? [...DEFAULT_REMIND_DAYS]
          : getEffectiveRemindDays({ task });
      }

      return { task, due_date, remind_days_before };
    });
}
