import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addDaysToIsoDate,
  addMonthsToIsoDate,
  diffIsoDays,
  getEffectiveRemindDays,
  getTodayInTimezone,
  isRenewalTask,
} from '../src/date.mjs';
import { clearConfigCache, loadConfig, parseAllowedChatIds, parseModelList } from '../src/config.mjs';
import { tryFastParseCommand } from '../src/ai.mjs';

test('getTodayInTimezone accurately converts UTC evening to next day in Asia/Kolkata', () => {
  // 20:00 UTC on Jan 12 is 01:30 IST on Jan 13.
  const utcEvening = new Date('2026-01-12T20:00:00Z');
  assert.equal(getTodayInTimezone('Asia/Kolkata', utcEvening), '2026-01-13');
  assert.equal(getTodayInTimezone('UTC', utcEvening), '2026-01-12');
});

test('parseAllowedChatIds supports JSON array and comma-separated formats', () => {
  const fromJson = parseAllowedChatIds('["12345", "U999"]');
  assert.deepEqual([...fromJson], ['12345', 'U999']);

  const fromCsv = parseAllowedChatIds('12345, U999');
  assert.deepEqual([...fromCsv], ['12345', 'U999']);
});

test('loadConfig paginates SSM parameters and caches across calls', async () => {
  clearConfigCache();
  let calls = 0;
  const mockSsm = {
    async send(cmd) {
      calls += 1;
      if (!cmd.input.NextToken) {
        return {
          Parameters: [
            { Name: '/reminder-bot/ALLOWED_CHAT_IDS', Value: '["111"]' },
            { Name: '/reminder-bot/TIMEZONE', Value: 'Asia/Kolkata' },
          ],
          NextToken: 'page-2',
        };
      }
      return {
        Parameters: [{ Name: '/reminder-bot/MAILTRAP_API_KEY', Value: 'mailtrap-secret' }],
      };
    },
  };

  const first = await loadConfig({ ssmClient: mockSsm });
  const second = await loadConfig({ ssmClient: mockSsm });

  assert.equal(calls, 2); // 2 paginated calls on first load, 0 on cached second load
  assert.equal(first.mailtrapApiKey, 'mailtrap-secret');
  assert.equal(second.timezone, 'Asia/Kolkata');
  assert.equal(second.allowedChatIds.has('111'), true);
});

test('tryFastParseCommand handles explicit key completion, delete, list, history, and help', () => {
  assert.deepEqual(tryFastParseCommand('help'), { action: 'help' });
  assert.deepEqual(tryFastParseCommand('/start'), { action: 'help' });
  assert.deepEqual(tryFastParseCommand('today'), { action: 'today' });
  assert.deepEqual(tryFastParseCommand('list tasks for the day'), { action: 'today' });
  assert.deepEqual(tryFastParseCommand('/week'), { action: 'upcoming', days: 7 });
  assert.deepEqual(tryFastParseCommand('/month'), { action: 'upcoming', days: 30 });
  assert.deepEqual(tryFastParseCommand('list'), { action: 'list' });
  assert.deepEqual(tryFastParseCommand('list all reminders'), { action: 'list' });
  assert.deepEqual(tryFastParseCommand('history'), { action: 'history' });
  assert.deepEqual(tryFastParseCommand('clear completed'), { action: 'clear_completed' });
  assert.deepEqual(tryFastParseCommand('delete all'), { action: 'delete_all' });
  assert.deepEqual(tryFastParseCommand('delete all confirm'), { action: 'delete_all_confirm' });
  assert.deepEqual(tryFastParseCommand('email'), { action: 'email', scope: 'today' });
  assert.deepEqual(tryFastParseCommand('/email all'), { action: 'email', scope: 'all' });
  assert.deepEqual(tryFastParseCommand('done 12'), {
    action: 'complete',
    keys: ['12'],
    keyword: '',
  });
  assert.deepEqual(tryFastParseCommand('complete #4, #5'), {
    action: 'complete',
    keys: ['4', '5'],
    keyword: '',
  });
  assert.deepEqual(tryFastParseCommand('delete 12'), {
    action: 'delete',
    keys: ['12'],
    keyword: '',
  });
  assert.deepEqual(tryFastParseCommand('rm #4 and #5'), {
    action: 'delete',
    keys: ['4', '5'],
    keyword: '',
  });
  assert.equal(tryFastParseCommand('done creta'), null);
  assert.equal(tryFastParseCommand('delete creta'), null);
});

test('parseModelList parses comma-separated LLM_MODELS and deduplicates', () => {
  assert.deepEqual(
    parseModelList('qwen/qwen3.8-27b, openai/gpt-oss-120b, qwen/qwen3.8-27b', ''),
    ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b']
  );
  assert.deepEqual(parseModelList('', 'openai/gpt-oss-20b'), ['openai/gpt-oss-20b']);
  assert.deepEqual(parseModelList('', ''), [
    'qwen/qwen3.8-27b',
    'openai/gpt-oss-120b',
    'openai/gpt-oss-20b',
  ]);
});

test('addDaysToIsoDate and getEffectiveRemindDays handle renewal vs routine tasks', () => {
  assert.equal(addDaysToIsoDate('2026-12-26', 15), '2027-01-10');
  assert.equal(addDaysToIsoDate('2027-01-03', 7), '2027-01-10');
  assert.equal(addMonthsToIsoDate('2026-01-31', 1), '2026-02-28');
  assert.equal(diffIsoDays('2026-12-02', '2026-11-30'), -2);
  assert.equal(isRenewalTask({ task: 'Renew Creta PUCC' }), true);
  assert.equal(isRenewalTask({ task: 'Buy milk' }), false);
  assert.deepEqual(getEffectiveRemindDays({ task: 'Renew Creta PUCC' }), [15, 7, 0]);
  assert.deepEqual(getEffectiveRemindDays({ task: 'Renew Creta insurance' }), [15, 7, 0]);
  assert.deepEqual(getEffectiveRemindDays({ task: 'Kutte ko doodh pilana hai' }), [0]);
  assert.deepEqual(
    getEffectiveRemindDays({ task: 'Custom', remind_days_before: [7, 0] }),
    [7, 0]
  );
});
