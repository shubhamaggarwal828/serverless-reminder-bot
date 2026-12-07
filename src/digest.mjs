import {
  ADVANCE_REMIND_DAYS,
  addDaysToIsoDate,
  diffIsoDays,
  getEffectiveRemindDays,
} from './date.mjs';

/**
 * Collects overdue tasks (due_date < today) plus tasks matching today, +7d, or +15d
 * according to each task's remind_days_before schedule.
 */
export async function collectDigestReminders({
  store,
  today,
  offsets = ADVANCE_REMIND_DAYS,
}) {
  const uniqueOffsets = [...new Set([0, ...offsets])].sort((a, b) => a - b);

  const [overdueItems, ...offsetBuckets] = await Promise.all([
    store.getOverdueReminders ? store.getOverdueReminders(today) : Promise.resolve([]),
    ...uniqueOffsets.map(async (offset) => {
      const targetDate = addDaysToIsoDate(today, offset);
      const items = await store.getDueReminders(targetDate);
      return items
        .filter((item) => getEffectiveRemindDays(item).includes(offset))
        .map((item) => ({ ...item, daysRemaining: offset }));
    }),
  ]);

  const overdueWithDays = overdueItems.map((item) => ({
    ...item,
    daysRemaining: diffIsoDays(today, item.due_date),
  }));

  const byKey = new Map();
  for (const item of [...overdueWithDays, ...offsetBuckets.flat()]) {
    const existing = byKey.get(item.taskKey);
    if (!existing || item.daysRemaining < existing.daysRemaining) {
      byKey.set(item.taskKey, item);
    }
  }

  return [...byKey.values()].sort(
    (a, b) => a.daysRemaining - b.daysRemaining || Number(a.taskKey) - Number(b.taskKey)
  );
}
