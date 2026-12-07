import {
  addDaysToIsoDate,
  diffIsoDays,
  getEffectiveRemindDays,
  getTodayInTimezone,
  isRenewalTask,
} from './date.mjs';
import { collectDigestReminders } from './digest.mjs';
import { sendMailtrapReminderEmail } from './email.mjs';

const MAX_INTERACTIVE_CARDS = 15;

const HELP_TEXT = [
  'Reminder Bot Commands:',
  '• Just type naturally to add tasks (e.g. "Renew Creta insurance on 10 jan 2027" or "Walk dog for 5 days from 10 dec")',
  '• today — show overdue, today, and 7d/15d alert tasks with action buttons',
  '• week / month — show tasks due in the next 7 or 30 days with action buttons',
  '• list — show all pending reminders with action buttons',
  '• history — show completed reminders',
  '• email — send overdue/today/7d/15d digest right now',
  '• email all — send an email with all pending reminders',
  '• done <key|keyword> — mark task(s) complete',
  '• delete <key|keyword> — permanently delete task(s)',
  '• delete all — delete all pending & completed tasks and reset keys to #1',
  '• clear completed — remove all completed reminders',
  '• move <#key> to <date> / rename <#key> to <text> — edit a reminder',
  '• help — show this message',
].join('\n');

/**
 * Builds the inline keyboard beneath a reminder card (adding +6M / +1Y renew buttons for renewals).
 */
export function buildTaskActionKeyboard(itemOrKey) {
  const isObj = itemOrKey && typeof itemOrKey === 'object';
  const taskKey = isObj ? itemOrKey.taskKey : String(itemOrKey);

  const rows = [
    [
      { text: '✅ Done', callback_data: `done:${taskKey}` },
      { text: '📅 Move Date', callback_data: `date:${taskKey}` },
      { text: '🗑️ Delete', callback_data: `del:${taskKey}` },
    ],
  ];

  if (isObj && isRenewalTask(itemOrKey)) {
    rows.push([
      { text: '🔁 Done & +6M', callback_data: `renew:${taskKey}:6m` },
      { text: '🔁 Done & +1Y', callback_data: `renew:${taskKey}:1y` },
    ]);
  }

  return rows;
}

/**
 * Formats a single reminder card text for Telegram interactive listings.
 */
export function formatTaskCardText(item) {
  let urgency = '';
  if (typeof item.daysRemaining === 'number') {
    if (item.daysRemaining < 0) {
      urgency = ` • ⚠️ Overdue ${Math.abs(item.daysRemaining)}d`;
    } else if (item.daysRemaining === 0) {
      urgency = ' • Due Today';
    } else {
      urgency = ` • In ${item.daysRemaining}d`;
    }
  }
  return `[#${item.taskKey}] ${item.task}\n📅 Due: ${item.due_date}${urgency}`;
}

/**
 * Builds a Telegram interactive card listing reply (up to MAX_INTERACTIVE_CARDS cards).
 */
export function buildCardListingReply(header, items) {
  const interactiveItems = items.slice(0, MAX_INTERACTIVE_CARDS);
  const overflowItems = items.slice(MAX_INTERACTIVE_CARDS);

  const cards = interactiveItems.map((item) => ({
    taskKey: item.taskKey,
    text: formatTaskCardText(item),
    inlineKeyboard: buildTaskActionKeyboard(item),
  }));

  let overflowText = '';
  if (overflowItems.length > 0) {
    const lines = overflowItems.map((r) => `• [#${r.taskKey}] ${r.task} (due ${r.due_date})`);
    overflowText = `Plus ${overflowItems.length} more:\n${lines.join('\n')}`;
  }

  return { text: header, cards, overflowText };
}

/**
 * Processes a normalized user message and returns `{ text, cards?, inlineKeyboard?, overflowText? }`.
 */
export async function handleBotMessage({
  text,
  platform,
  senderId,
  config,
  store,
  parseMessage,
  sendEmail = sendMailtrapReminderEmail,
}) {
  const intent = await parseMessage(text, {
    apiKey: config.llmApiKey,
    baseUrl: config.llmBaseUrl,
    model: config.llmModel,
    models: config.llmModels,
    timezone: config.timezone,
  });

  switch (intent.action) {
    case 'help':
      return { text: HELP_TEXT };

    case 'today': {
      const today = getTodayInTimezone(config.timezone);
      const dueItems = await collectDigestReminders({ store, today });
      if (dueItems.length === 0) {
        return {
          text: `No overdue tasks or reminders due today / in 7 or 15 days (${today}). Send "list" to view all pending reminders.`,
        };
      }
      return buildCardListingReply(`Tasks for today (${dueItems.length}):`, dueItems);
    }

    case 'upcoming': {
      const days = intent.days || 7;
      const today = getTodayInTimezone(config.timezone);
      const endDate = addDaysToIsoDate(today, days);
      const items = (await store.getRemindersInRange(today, endDate)).map((item) => ({
        ...item,
        daysRemaining: diffIsoDays(today, item.due_date),
      }));
      if (items.length === 0) {
        return {
          text: `No reminders due in the next ${days} days (${today} to ${endDate}).`,
        };
      }
      return buildCardListingReply(
        `Upcoming tasks — next ${days} days (${items.length}):`,
        items
      );
    }

    case 'list': {
      const pending = await store.listPendingReminders();
      if (pending.length === 0) {
        return { text: 'You have no pending reminders.' };
      }
      return buildCardListingReply(`Pending reminders (${pending.length}):`, pending);
    }

    case 'history': {
      const completed = await store.listCompletedReminders();
      if (completed.length === 0) {
        return { text: 'No completed reminders found.' };
      }
      const lines = completed
        .slice(0, 20)
        .map((r) => `• [#${r.taskKey}] ${r.task} (was due ${r.due_date})`);
      return { text: `Completed reminders (${completed.length}):\n${lines.join('\n')}` };
    }

    case 'clear_completed': {
      const deleted = await store.clearCompletedReminders();
      if (deleted.length === 0) {
        return { text: 'No completed reminders to clear.' };
      }
      return { text: `🗑️ Cleared ${deleted.length} completed reminder(s).` };
    }

    case 'delete_all': {
      const [pending, completed] = await Promise.all([
        store.listPendingReminders(),
        store.listCompletedReminders(),
      ]);
      const total = pending.length + completed.length;
      if (total === 0) {
        await store.deleteAllReminders();
        return { text: 'No reminders found. Task counter reset to #1.' };
      }
      return {
        text: `⚠️ Delete all ${total} reminder(s) (${pending.length} pending, ${completed.length} completed) and reset keys to #1?`,
        inlineKeyboard: [
          [
            { text: '✅ Yes, delete all', callback_data: 'delall:confirm' },
            { text: '❌ Cancel', callback_data: 'delall:cancel' },
          ],
        ],
      };
    }

    case 'delete_all_confirm': {
      const deleted = await store.deleteAllReminders();
      return {
        text: `🗑️ Deleted ${deleted.length} reminder(s) and reset task keys to #1. Ready for fresh reminders!`,
      };
    }

    case 'email':
      return { text: await handleEmailTrigger({ scope: intent.scope, config, store, sendEmail }) };

    case 'complete':
      return { text: await handleCompletion({ intent, store }) };

    case 'delete':
      return { text: await handleDeletion({ intent, store }) };

    case 'update':
      return { text: await handleUpdate({ intent, store }) };

    default: {
      if (!intent.tasks || intent.tasks.length === 0) {
        return {
          text: 'I couldn\'t find any tasks in that message. Send "help" to see supported commands.',
        };
      }
      const created = await store.addReminders(intent.tasks, { platform, senderId });
      const lines = created.map((r) => {
        const days = getEffectiveRemindDays(r).filter((d) => d > 0);
        const advanceSuffix = days.length > 0 ? ` (alerts: ${days.join('d, ')}d before & due day)` : '';
        return `• [#${r.taskKey}] ${r.task} — ${r.due_date}${advanceSuffix}`;
      });
      return { text: `Saved ${created.length} reminder(s):\n${lines.join('\n')}` };
    }
  }
}

async function handleCompletion({ intent, store }) {
  if (intent.keys && intent.keys.length > 0) {
    const { found, missingOrClosed } = await store.findPendingByKeys(intent.keys);
    if (found.length === 0) {
      return `No pending reminder found for key(s): ${missingOrClosed.map((k) => `#${k}`).join(', ')}.`;
    }

    const completed = await store.markCompleted(found.map((item) => item.taskKey));
    const parts = completed.map((item) => `✅ Completed [#${item.taskKey}]: ${item.task}`);
    if (missingOrClosed.length > 0) {
      parts.push(
        `Skipped (not pending / not found): ${missingOrClosed.map((k) => `#${k}`).join(', ')}`
      );
    }
    return parts.join('\n');
  }

  if (!intent.keyword) {
    const pending = await store.listPendingReminders();
    if (pending.length === 0) {
      return 'You have no pending reminders to complete.';
    }
    const lines = pending.map((r) => `• [#${r.taskKey}] ${r.task} (due ${r.due_date})`);
    return `Which reminder would you like to complete? Reply with "done <key>":\n${lines.join('\n')}`;
  }

  const matches = await store.findPendingByKeyword(intent.keyword);
  if (matches.length === 0) {
    return `No pending reminders matched "${intent.keyword}".`;
  }

  if (matches.length === 1) {
    const [only] = await store.markCompleted([matches[0].taskKey]);
    return `✅ Completed [#${only.taskKey}]: ${only.task}`;
  }

  const options = matches.map((r) => `• [#${r.taskKey}] ${r.task} (due ${r.due_date})`);
  return [
    `Multiple pending reminders matched "${intent.keyword}". Which one should I complete?`,
    ...options,
    `Reply with "done ${matches[0].taskKey}" (or "done ${matches[0].taskKey}, ${matches[1].taskKey}").`,
  ].join('\n');
}

async function handleDeletion({ intent, store }) {
  if (intent.keys && intent.keys.length > 0) {
    const { found, missing } = await store.findByKeys(intent.keys);
    if (found.length === 0) {
      return `No reminder found for key(s): ${missing.map((k) => `#${k}`).join(', ')}.`;
    }

    const deleted = await store.deleteReminders(found.map((item) => item.taskKey));
    const parts = deleted.map((item) => `🗑️ Deleted [#${item.taskKey}]: ${item.task}`);
    if (missing.length > 0) {
      parts.push(`Not found: ${missing.map((k) => `#${k}`).join(', ')}`);
    }
    return parts.join('\n');
  }

  if (!intent.keyword) {
    const pending = await store.listPendingReminders();
    if (pending.length === 0) {
      return 'No pending reminders found. Use "clear completed" to purge completed tasks.';
    }
    const lines = pending.map((r) => `• [#${r.taskKey}] ${r.task} (due ${r.due_date})`);
    return `Which reminder would you like to delete? Reply with "delete <key>":\n${lines.join('\n')}`;
  }

  const matches = await store.findAnyByKeyword(intent.keyword);
  if (matches.length === 0) {
    return `No reminders matched "${intent.keyword}".`;
  }

  if (matches.length === 1) {
    const [deleted] = await store.deleteReminders([matches[0].taskKey]);
    return `🗑️ Deleted [#${deleted.taskKey}]: ${deleted.task}`;
  }

  const options = matches.map(
    (r) => `• [#${r.taskKey}] ${r.task} (${r.status}, due ${r.due_date})`
  );
  return [
    `Multiple reminders matched "${intent.keyword}". Which one should I delete?`,
    ...options,
    `Reply with "delete ${matches[0].taskKey}" (or "delete ${matches[0].taskKey}, ${matches[1].taskKey}").`,
  ].join('\n');
}

async function handleUpdate({ intent, store }) {
  if (!intent.key) {
    return 'Please specify the reminder key to update (e.g. "move #7 to 25 oct 2027").';
  }
  if (!intent.task && !intent.due_date) {
    return `What would you like to change on [#${intent.key}]? Provide a new task name or due date.`;
  }

  const updated = await store.updateReminder(intent.key, {
    task: intent.task,
    due_date: intent.due_date,
  });
  if (!updated) {
    return `No reminder found with key #${intent.key}.`;
  }

  return `✏️ Updated [#${updated.taskKey}]: ${updated.task} — ${updated.due_date}`;
}

async function handleEmailTrigger({ scope, config, store, sendEmail }) {
  const today = getTodayInTimezone(config.timezone);
  const isAll = scope === 'all';
  const reminders = isAll
    ? await store.listPendingReminders()
    : await collectDigestReminders({ store, today });

  if (reminders.length === 0) {
    return isAll
      ? 'You have no pending reminders to email.'
      : `No overdue tasks or reminders due today / in 7 or 15 days (${today}). Send "email all" to email all pending reminders.`;
  }

  await sendEmail({
    apiKey: config.mailtrapApiKey,
    apiUrl: config.mailtrapApiUrl,
    fromEmail: config.emailFrom,
    fromName: config.emailFromName,
    toEmail: config.emailTo,
    today,
    reminders,
    scope: isAll ? 'all' : 'today',
  });

  return isAll
    ? `📧 Sent ${reminders.length} pending reminder(s) to ${config.emailTo}.`
    : `📧 Sent digest (${reminders.length} reminder(s)) to ${config.emailTo}.`;
}
