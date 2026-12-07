import test from 'node:test';
import assert from 'node:assert/strict';
import { createLambdaHandler, runDailyDigest } from '../src/index.mjs';
import { addDaysToIsoDate } from '../src/date.mjs';
import { sendMailtrapReminderEmail } from '../src/email.mjs';
import { parseMessageWithAi, tryFastParseCommand } from '../src/ai.mjs';
import { sendTelegramReply } from '../src/platforms.mjs';

function createInMemoryStore() {
  let seq = 0;
  const items = new Map();

  return {
    items,
    async addReminders(tasks, { platform, senderId }) {
      return tasks.map((entry) => {
        seq += 1;
        const taskKey = String(seq);
        const item = {
          taskKey,
          task: entry.task,
          taskLower: entry.task.toLowerCase(),
          due_date: entry.due_date,
          status: 'pending',
          platform,
          sender_id: String(senderId),
          created_at: new Date().toISOString(),
        };
        items.set(taskKey, item);
        return item;
      });
    },
    async getDueReminders(dueDate) {
      return [...items.values()].filter((r) => r.status === 'pending' && r.due_date === dueDate);
    },
    async getOverdueReminders(today) {
      return [...items.values()]
        .filter((r) => r.status === 'pending' && r.due_date < today)
        .sort((a, b) => a.due_date.localeCompare(b.due_date) || Number(a.taskKey) - Number(b.taskKey));
    },
    async getRemindersInRange(startDate, endDate) {
      return [...items.values()]
        .filter((r) => r.status === 'pending' && r.due_date >= startDate && r.due_date <= endDate)
        .sort((a, b) => a.due_date.localeCompare(b.due_date) || Number(a.taskKey) - Number(b.taskKey));
    },
    async listPendingReminders() {
      return [...items.values()]
        .filter((r) => r.status === 'pending')
        .sort((a, b) => a.due_date.localeCompare(b.due_date) || Number(a.taskKey) - Number(b.taskKey));
    },
    async listCompletedReminders() {
      return [...items.values()].filter((r) => r.status === 'completed');
    },
    async getReminderByKey(key) {
      return items.get(key) || null;
    },
    async findByKeys(keys) {
      const found = [];
      const missing = [];
      for (const k of keys) {
        const item = items.get(k);
        if (item) found.push(item);
        else missing.push(k);
      }
      return { found, missing };
    },
    async findPendingByKeys(keys) {
      const found = [];
      const missingOrClosed = [];
      for (const k of keys) {
        const item = items.get(k);
        if (item && item.status === 'pending') found.push(item);
        else missingOrClosed.push(k);
      }
      return { found, missingOrClosed };
    },
    async findPendingByKeyword(keyword) {
      const needle = keyword.toLowerCase();
      return [...items.values()].filter(
        (r) => r.status === 'pending' && r.taskLower.includes(needle)
      );
    },
    async findAnyByKeyword(keyword) {
      const needle = keyword.toLowerCase();
      return [...items.values()].filter((r) => r.taskLower.includes(needle));
    },
    async markCompleted(keys) {
      const updated = [];
      for (const k of keys) {
        const item = items.get(k);
        if (item && item.status === 'pending') {
          item.status = 'completed';
          item.completed_at = new Date().toISOString();
          updated.push(item);
        }
      }
      return updated;
    },
    async updateReminder(key, { task, due_date }) {
      const item = items.get(key);
      if (!item) return null;
      if (task) {
        item.task = task;
        item.taskLower = task.toLowerCase();
      }
      if (due_date) item.due_date = due_date;
      return item;
    },
    async deleteReminders(keys) {
      const deleted = [];
      for (const k of keys) {
        const item = items.get(k);
        if (item) {
          items.delete(k);
          deleted.push(item);
        }
      }
      return deleted;
    },
    async clearCompletedReminders() {
      const deleted = [];
      for (const [k, item] of items.entries()) {
        if (item.status === 'completed') {
          items.delete(k);
          deleted.push(item);
        }
      }
      return deleted;
    },
    async deleteAllReminders() {
      const deleted = [...items.values()];
      items.clear();
      seq = 0;
      return deleted;
    },
  };
}

function makeHttpEvent(path, bodyObj, headers = {}, method = 'POST', sourceIp = '149.154.167.220') {
  return {
    rawPath: path,
    headers,
    requestContext: { http: { method, path, sourceIp } },
    body: bodyObj === undefined ? '' : JSON.stringify(bodyObj),
    isBase64Encoded: false,
  };
}

test('Telegram flow: auth, AI add, complete, delete, edit, history, clear completed, and help', async () => {
  const store = createInMemoryStore();
  const telegramReplies = [];
  const sentEmails = [];

  const config = {
    tableName: 'reminders',
    timezone: 'Asia/Kolkata',
    allowedChatIds: new Set(['999']),
    llmApiKey: 'test-llm-key',
    llmBaseUrl: 'https://api.groq.com/openai/v1',
    llmModel: 'openai/gpt-oss-20b',
    mailtrapApiKey: 'mailtrap-key',
    mailtrapApiUrl: 'https://send.api.mailtrap.io/api/send',
    emailFrom: 'bot@example.com',
    emailFromName: 'Reminder Bot',
    emailTo: 'me@example.com',
    telegramSecretToken: 'tg-secret',
    telegramBotToken: 'tg-bot-token',
    allowedTelegramCidrs: ['149.154.160.0/20', '91.108.4.0/22'],
    enforceTelegramIpAllowlist: true,
    discordPublicKey: '',
  };

  const fakeAiFetch = async (_url, opts) => {
    const reqBody = JSON.parse(opts.body);
    const userMsg = reqBody.messages[1].content;
    if (userMsg.includes('creta 1310 insurance')) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  action: 'add',
                  tasks: [
                    { task: 'Renew Creta 1310 insurance', due_date: '2028-01-13' },
                    { task: 'Creta 1310 pollution check', due_date: '2028-01-26' },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (userMsg.startsWith('move #2')) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  action: 'update',
                  key: '2',
                  due_date: '2028-02-01',
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (userMsg === 'delete creta') {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({ action: 'delete', keys: [], keyword: 'creta' }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({ action: 'complete', keys: [], keyword: 'creta' }),
            },
          },
        ],
      }),
      { status: 200 }
    );
  };

  const handler = createLambdaHandler({
    getConfig: async () => config,
    createStore: () => store,
    parseMessage: (text, opts) => parseMessageWithAi(text, { ...opts, fetchImpl: fakeAiFetch }),
    sendEmail: async (opts) => {
      sentEmails.push(opts);
      return { success: true };
    },
    replyTelegram: async (_token, chatId, text) => {
      telegramReplies.push({ chatId, text });
    },
  });

  const sendTg = (text, chatId = 999) =>
    handler(
      makeHttpEvent(
        '/webhook/telegram',
        { message: { chat: { id: chatId }, text } },
        { 'x-telegram-bot-api-secret-token': 'tg-secret' }
      )
    );

  // 0. Non-Telegram IP -> 403 Forbidden; unauthenticated /health -> 404; group chat -> ignored
  const badIpRes = await handler(
    makeHttpEvent(
      '/webhook/telegram',
      { message: { chat: { id: 999, type: 'private' }, text: 'hi' } },
      { 'x-telegram-bot-api-secret-token': 'tg-secret' },
      'POST',
      '1.2.3.4'
    )
  );
  assert.equal(badIpRes.statusCode, 403);

  const unauthHealth = await handler(makeHttpEvent('/health', undefined, {}, 'GET', '1.2.3.4'));
  assert.equal(unauthHealth.statusCode, 404);

  const authHealth = await handler(
    makeHttpEvent('/health', undefined, { 'x-telegram-bot-api-secret-token': 'tg-secret' }, 'GET')
  );
  assert.equal(authHealth.statusCode, 200);

  await handler(
    makeHttpEvent(
      '/webhook/telegram',
      { message: { chat: { id: 999, type: 'group' }, text: 'remind me tomorrow' } },
      { 'x-telegram-bot-api-secret-token': 'tg-secret' }
    )
  );
  assert.equal(telegramReplies.length, 0);

  // 1. Bad secret token -> 401
  const badSecretRes = await handler(
    makeHttpEvent('/webhook/telegram', { message: { chat: { id: 999 }, text: 'hi' } }, {})
  );
  assert.equal(badSecretRes.statusCode, 401);

  // 2. Unauthorized chat ID -> 200 OK, no reply
  const unauthRes = await sendTg('remind me tomorrow', 777);
  assert.equal(unauthRes.statusCode, 200);
  assert.equal(telegramReplies.length, 0);

  // 3. Valid multi-task add -> #1 and #2
  await sendTg(
    'remind me to renew creta 1310 insurance on 13th jan 2026 and also its pollution on 26th jan 2026'
  );
  assert.match(telegramReplies.at(-1).text, /\[#1\] Renew Creta 1310 insurance/);
  assert.match(telegramReplies.at(-1).text, /\[#2\] Creta 1310 pollution check/);

  // 4. Ambiguous completion "done creta" -> asks which key, leaves both pending
  await sendTg('done creta');
  assert.match(telegramReplies.at(-1).text, /Multiple pending reminders matched "creta"/);
  assert.equal(store.items.get('1').status, 'pending');
  assert.equal(store.items.get('2').status, 'pending');

  // 5. Explicit complete "done 1" -> marks #1 completed
  await sendTg('done 1');
  assert.match(telegramReplies.at(-1).text, /Completed \[#1\]/);
  assert.equal(store.items.get('1').status, 'completed');

  // 6. History shows #1
  await sendTg('history');
  assert.match(telegramReplies.at(-1).text, /Completed reminders \(1\):/);
  assert.match(telegramReplies.at(-1).text, /\[#1\] Renew Creta 1310 insurance/);

  // 7. Update/reschedule #2
  await sendTg('move #2 to 2028-02-01');
  assert.match(telegramReplies.at(-1).text, /Updated \[#2\].*2028-02-01/);
  assert.equal(store.items.get('2').due_date, '2028-02-01');

  // 8. Email today (none due/overdue) vs email all (emails #2)
  await sendTg('email');
  assert.match(telegramReplies.at(-1).text, /No overdue tasks or reminders due today/);
  assert.equal(sentEmails.length, 0);

  await sendTg('email all');
  assert.match(telegramReplies.at(-1).text, /Sent 1 pending reminder\(s\) to me@example\.com/);
  assert.equal(sentEmails.length, 1);
  assert.equal(sentEmails[0].scope, 'all');

  // 9. Ambiguous delete "delete creta" -> disambiguates instead of deleting both
  await sendTg('delete creta');
  assert.match(telegramReplies.at(-1).text, /Multiple reminders matched "creta"/);
  assert.equal(store.items.size, 2);

  // 9. Explicit delete "delete 2" -> permanently deletes #2
  await sendTg('delete 2');
  assert.match(telegramReplies.at(-1).text, /Deleted \[#2\]/);
  assert.equal(store.items.has('2'), false);

  // 10. Clear completed -> removes #1
  await sendTg('clear completed');
  assert.match(telegramReplies.at(-1).text, /Cleared 1 completed reminder/);
  assert.equal(store.items.size, 0);

  // 11. Help command
  await sendTg('help');
  assert.match(telegramReplies.at(-1).text, /Reminder Bot Commands:/);
});

test('parseMessageWithAi falls back across configured models on 429 rate limit', async () => {
  const attempted = [];
  const res = await parseMessageWithAi('pay rent tomorrow', {
    apiKey: 'k',
    models: ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'],
    now: new Date('2026-12-02T06:00:00Z'),
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      attempted.push(body.model);
      if (body.model === 'qwen/qwen3.8-27b') {
        return new Response('rate limit', { status: 429 });
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  action: 'add',
                  tasks: [{ task: 'Pay rent', due_date: '2026-12-03' }],
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    },
  });

  assert.deepEqual(attempted, ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b']);
  assert.deepEqual(res, {
    action: 'add',
    tasks: [{ task: 'Pay rent', due_date: '2026-12-03', remind_days_before: [0] }],
  });
});

test('runDailyDigest includes overdue + 15d/7d/0d, sends Mailtrap email, and pushes Telegram cards', async () => {
  const store = createInMemoryStore();
  const sentPayloads = [];
  const telegramPushed = [];
  const today = '2026-12-26';

  await store.addReminders(
    [
      { task: 'Renew Access scooty PUCC', due_date: addDaysToIsoDate(today, 15) }, // 2027-01-10 (15d)
      { task: 'Renew Creta insurance', due_date: addDaysToIsoDate(today, 7) }, // 2027-01-02 (7d)
      { task: 'Pay DL renewal fee', due_date: today }, // 2026-12-26 (0d)
      { task: 'Submit tax form', due_date: addDaysToIsoDate(today, -2) }, // 2026-12-24 (overdue -2d)
      { task: 'Kutte ko doodh pilana hai', due_date: addDaysToIsoDate(today, 7) }, // routine chore: skip at 7d
    ],
    { platform: 'telegram', senderId: '999' }
  );

  const result = await runDailyDigest({
    config: {
      timezone: 'Asia/Kolkata',
      allowedChatIds: new Set(['999']),
      telegramBotToken: 'tg-token',
      mailtrapApiKey: 'mailtrap-key',
      mailtrapApiUrl: 'https://send.api.mailtrap.io/api/send',
      emailFrom: 'bot@example.com',
      emailFromName: 'Reminder Bot',
      emailTo: 'me@example.com',
    },
    store,
    now: new Date('2026-12-26T02:30:00Z'), // 08:00 IST on 2026-12-26
    replyTelegram: async (_token, chatId, text, opts = {}) => {
      telegramPushed.push({ chatId, text, opts });
    },
    sendEmail: (opts) =>
      sendMailtrapReminderEmail({
        ...opts,
        fetchImpl: async (_url, req) => {
          sentPayloads.push(JSON.parse(req.body));
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        },
      }),
  });

  assert.equal(result.sent, true);
  assert.equal(result.telegramSent, 1);
  assert.equal(result.count, 4);
  assert.match(sentPayloads[0].html, /Overdue by 2d/);
  assert.match(sentPayloads[0].html, /Due Today/);
  assert.match(sentPayloads[0].html, /In 7 days/);
  assert.match(sentPayloads[0].html, /In 15 days/);
  assert.doesNotMatch(sentPayloads[0].html, /Kutte ko doodh pilana hai/);
  // Morning Telegram push sent header + 4 interactive cards
  assert.equal(telegramPushed.length, 5);
  assert.match(telegramPushed[0].text, /Morning Digest/);
  assert.match(telegramPushed[1].text, /Overdue 2d/);
});

test('Telegram interactive task cards, inline button callbacks, ForceReply custom date, and delete all', async () => {
  const store = createInMemoryStore();
  const sentMessages = [];
  const editedMessages = [];
  const answeredCallbacks = [];

  const istToday = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

  await store.addReminders(
    [
      { task: 'Renew Creta insurance', due_date: istToday },
      { task: 'Pay electricity bill', due_date: addDaysToIsoDate(istToday, 20) },
    ],
    { platform: 'telegram', senderId: '999' }
  );

  const config = {
    tableName: 'reminders',
    timezone: 'Asia/Kolkata',
    allowedChatIds: new Set(['999']),
    llmApiKey: 'k',
    llmBaseUrl: 'https://api.groq.com/openai/v1',
    llmModels: ['qwen/qwen3.8-27b'],
    telegramSecretToken: 'tg-secret',
    telegramBotToken: 'tg-bot-token',
    allowedTelegramCidrs: ['149.154.160.0/20', '91.108.4.0/22'],
    enforceTelegramIpAllowlist: true,
  };

  const handler = createLambdaHandler({
    getConfig: async () => config,
    createStore: () => store,
    parseMessage: async (text) => {
      const fast = tryFastParseCommand(text);
      if (fast) return fast;
      if (text === 'move #1 to 2027-05-01') {
        return { action: 'update', key: '1', due_date: '2027-05-01' };
      }
      return { action: 'list' };
    },
    replyTelegram: async (_token, chatId, text, options = {}) => {
      sentMessages.push({ chatId, text, options });
    },
    editTelegram: async (_token, chatId, messageId, text, replyMarkup) => {
      editedMessages.push({ chatId, messageId, text, replyMarkup });
    },
    answerCallback: async (_token, callbackId, text) => {
      answeredCallbacks.push({ callbackId, text });
    },
  });

  const postTg = (bodyObj) =>
    handler(
      makeHttpEvent('/webhook/telegram', bodyObj, {
        'x-telegram-bot-api-secret-token': 'tg-secret',
      })
    );

  // 1. "list tasks for the day" sends header + interactive card with Done / Move Date / Delete buttons
  await postTg({ message: { chat: { id: 999 }, text: 'list tasks for the day' } });
  assert.equal(sentMessages.length, 2);
  assert.match(sentMessages[0].text, /Tasks for today \(1\):/);
  assert.match(sentMessages[1].text, /\[#1\] Renew Creta insurance/);
  assert.deepEqual(
    sentMessages[1].options.replyMarkup.inline_keyboard[0].map((b) => b.callback_data),
    ['done:1', 'date:1', 'del:1']
  );

  // 2. Tap "Move Date" -> edits card to show quick date buttons + Custom Date
  await postTg({
    callback_query: { id: 'cb-1', data: 'date:1', message: { chat: { id: 999 }, message_id: 50 } },
  });
  assert.match(editedMessages.at(-1).text, /Choose a new due date:/);
  const dateButtons = editedMessages.at(-1).replyMarkup.inline_keyboard.flat();
  assert.ok(dateButtons.some((b) => b.callback_data.startsWith('setdate:1:')));
  assert.ok(dateButtons.some((b) => b.callback_data === 'askdate:1'));

  // 3. Tap "Custom Date" -> sends ForceReply prompt; replying with date updates #1
  await postTg({
    callback_query: {
      id: 'cb-2',
      data: 'askdate:1',
      message: { chat: { id: 999 }, message_id: 50 },
    },
  });
  assert.equal(sentMessages.at(-1).options.replyMarkup.force_reply, true);
  await postTg({
    message: {
      chat: { id: 999 },
      text: '2027-05-01',
      reply_to_message: { text: sentMessages.at(-1).text },
    },
  });
  assert.equal(store.items.get('1').due_date, '2027-05-01');

  // 4. Tap "Done" -> marks #1 completed and offers Schedule +6M / +1Y for renewal tasks
  await postTg({
    callback_query: { id: 'cb-3', data: 'done:1', message: { chat: { id: 999 }, message_id: 50 } },
  });
  assert.equal(store.items.get('1').status, 'completed');
  assert.match(editedMessages.at(-1).text, /Completed \[#1\]/);
  assert.deepEqual(
    editedMessages.at(-1).replyMarkup.inline_keyboard[0].map((b) => b.callback_data),
    ['schednext:1:6m', 'schednext:1:1y']
  );

  // 4b. Tap "Schedule +1Y" -> schedules #3 for 2028-05-01
  await postTg({
    callback_query: {
      id: 'cb-3b',
      data: 'schednext:1:1y',
      message: { chat: { id: 999 }, message_id: 50 },
    },
  });
  assert.equal(store.items.get('3').due_date, '2028-05-01');
  assert.match(editedMessages.at(-1).text, /Scheduled next \[#3\] for 2028-05-01/);

  // 4c. "/month" shows #2 (due +20d) with inline action buttons, and "Done & +6M" renews cleanly
  await postTg({ message: { chat: { id: 999 }, text: '/month' } });
  assert.match(sentMessages.at(-2).text, /Upcoming tasks — next 30 days \(1\):/);
  assert.match(sentMessages.at(-1).text, /\[#2\] Pay electricity bill/);

  await postTg({
    callback_query: {
      id: 'cb-3c',
      data: 'renew:2:6m',
      message: { chat: { id: 999 }, message_id: 51 },
    },
  });
  assert.equal(store.items.get('2').status, 'completed');
  assert.equal(store.items.get('4').task, 'Pay electricity bill');
  assert.match(editedMessages.at(-1).text, /Next renewal \[#4\]/);

  // 5. "delete all" -> sends confirmation buttons -> tapping confirm deletes everything & resets seq
  await postTg({ message: { chat: { id: 999 }, text: 'delete all' } });
  assert.deepEqual(
    sentMessages.at(-1).options.replyMarkup.inline_keyboard[0].map((b) => b.callback_data),
    ['delall:confirm', 'delall:cancel']
  );
  await postTg({
    callback_query: {
      id: 'cb-4',
      data: 'delall:confirm',
      message: { chat: { id: 999 }, message_id: 55 },
    },
  });
  assert.equal(store.items.size, 0);
  const recreated = await store.addReminders([{ task: 'Fresh task', due_date: istToday }], {
    platform: 'telegram',
    senderId: '999',
  });
  assert.equal(recreated[0].taskKey, '1');
});

test('Discord route is paused (404) and EventBridge Mailtrap digest sends due reminders', async () => {
  const store = createInMemoryStore();
  const mailtrapPayloads = [];

  const config = {
    tableName: 'reminders',
    timezone: 'Asia/Kolkata',
    allowedChatIds: new Set(['999']),
    llmApiKey: 'k',
    llmBaseUrl: 'https://api.groq.com/openai/v1',
    llmModel: 'openai/gpt-oss-20b',
    mailtrapApiKey: 'mailtrap-key',
    mailtrapApiUrl: 'https://send.api.mailtrap.io/api/send',
    emailFrom: 'bot@example.com',
    emailFromName: 'Reminder Bot',
    emailTo: 'me@example.com',
    telegramSecretToken: 'tg-secret',
    telegramBotToken: 'tg-bot-token',
    allowedTelegramCidrs: ['149.154.160.0/20', '91.108.4.0/22'],
    enforceTelegramIpAllowlist: true,
    discordPublicKey: '',
  };

  const istToday = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

  const handler = createLambdaHandler({
    getConfig: async () => config,
    createStore: () => store,
    parseMessage: async () => ({
      action: 'add',
      tasks: [{ task: 'Renew Passport <urgent>', due_date: istToday }],
    }),
    replyTelegram: async () => {},
    sendEmail: (opts) =>
      sendMailtrapReminderEmail({
        ...opts,
        fetchImpl: async (url, req) => {
          mailtrapPayloads.push({ url, headers: req.headers, body: JSON.parse(req.body) });
          return new Response(JSON.stringify({ success: true, message_ids: ['msg-1'] }), {
            status: 200,
          });
        },
      }),
  });

  // Discord endpoint paused -> 404
  const discordRes = await handler({
    rawPath: '/webhook/discord',
    headers: {},
    requestContext: { http: { method: 'POST', path: '/webhook/discord' } },
    body: JSON.stringify({ type: 1 }),
  });
  assert.equal(discordRes.statusCode, 404);

  // EventBridge digest with 0 reminders -> skips Mailtrap call
  const emptyCron = await handler({ action: 'daily-digest' });
  assert.equal(emptyCron.sent, false);
  assert.equal(mailtrapPayloads.length, 0);

  // Telegram webhook adds reminder due today
  const tgRes = await handler(
    makeHttpEvent(
      '/webhook/telegram',
      { message: { chat: { id: 999 }, text: 'Renew Passport today' } },
      { 'x-telegram-bot-api-secret-token': 'tg-secret' }
    )
  );
  assert.equal(tgRes.statusCode, 200);

  // EventBridge digest sends Mailtrap email
  const sentCron = await handler({ action: 'daily-digest' });
  assert.equal(sentCron.sent, true);
  assert.equal(sentCron.count, 1);
  assert.equal(mailtrapPayloads[0].url, 'https://send.api.mailtrap.io/api/send');
  assert.equal(mailtrapPayloads[0].headers.Authorization, 'Bearer mailtrap-key');
  assert.match(mailtrapPayloads[0].body.html, /\[#1\].*Renew Passport &lt;urgent&gt;/s);
  assert.match(mailtrapPayloads[0].body.text, /\[#1\] Renew Passport <urgent>/);
});

test('sendTelegramReply retries transient network failures and does not retry 400 errors', async () => {
  let attempts = 0;
  const okRes = await sendTelegramReply(
    'tg-token',
    12345,
    'Hello',
    { retryOptions: { maxAttempts: 3, retryDelayMs: 0 } },
    async () => {
      attempts += 1;
      if (attempts < 3) {
        const err = new TypeError('fetch failed');
        err.cause = { code: 'UND_ERR_CONNECT_TIMEOUT' };
        throw err;
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }
  );
  assert.equal(attempts, 3);
  assert.equal(okRes.ok, true);

  let badAttempts = 0;
  await assert.rejects(
    () =>
      sendTelegramReply(
        'tg-token',
        12345,
        'Hello',
        { retryOptions: { maxAttempts: 3, retryDelayMs: 0 } },
        async () => {
          badAttempts += 1;
          return new Response('Bad Request', { status: 400 });
        }
      ),
    /Telegram sendMessage failed \(400\)/
  );
  assert.equal(badAttempts, 1);
});

test('runDailyDigest still delivers Telegram cards if Mailtrap email fails', async () => {
  const store = createInMemoryStore();
  const telegramPushed = [];
  const today = '2026-12-26';

  await store.addReminders(
    [{ task: 'Pay internet bill', due_date: today }],
    { platform: 'telegram', senderId: '999' }
  );

  const result = await runDailyDigest({
    config: {
      timezone: 'Asia/Kolkata',
      allowedChatIds: new Set(['999']),
      telegramBotToken: 'tg-token',
    },
    store,
    now: new Date('2026-12-26T02:30:00Z'),
    sendEmail: async () => {
      throw new Error('Mailtrap unavailable');
    },
    replyTelegram: async (_token, chatId, text, opts = {}) => {
      telegramPushed.push({ chatId, text, opts });
    },
  });

  assert.equal(result.sent, true);
  assert.equal(result.emailSent, false);
  assert.equal(result.telegramSent, 1);
  assert.equal(telegramPushed.length, 2);
});
