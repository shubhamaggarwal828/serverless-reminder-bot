const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export const ADVANCE_REMIND_DAYS = [15, 7, 0];
export const DEFAULT_REMIND_DAYS = [0];

const RENEWAL_TASK_RE =
  /\b(insurance|pucc|pollution|renew|renewal|expir(?:e|es|ed|ing|y)|dl|licen[cs]e|passport|visa|policy|tax|emi|rc|fitness|permit|registration|warranty|amc|subscription)\b/i;

/**
 * Formats a Date in YYYY-MM-DD for the configured IANA timezone (default Asia/Kolkata).
 */
export function getTodayInTimezone(timezone = 'Asia/Kolkata', now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/**
 * Returns the full weekday name in the configured timezone to help LLM relative-date parsing.
 */
export function getWeekdayInTimezone(timezone = 'Asia/Kolkata', now = new Date()) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'long',
  }).format(now);
}

function parseIsoDateUtc(isoDate) {
  const match = String(isoDate || '').match(ISO_DATE_RE);
  if (!match) {
    throw new Error(`Invalid ISO date: ${isoDate}`);
  }
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
}

/**
 * Adds a whole number of calendar days to a YYYY-MM-DD date string using UTC calendar math.
 */
export function addDaysToIsoDate(isoDate, days) {
  const dt = parseIsoDateUtc(isoDate);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

/**
 * Adds a whole number of calendar months to a YYYY-MM-DD date string, clamping month-end days.
 */
export function addMonthsToIsoDate(isoDate, months) {
  const match = String(isoDate || '').match(ISO_DATE_RE);
  if (!match) {
    throw new Error(`Invalid ISO date: ${isoDate}`);
  }
  const year = Number(match[1]);
  const targetMonthIndex = Number(match[2]) - 1 + months;
  const day = Number(match[3]);
  const lastDayOfTargetMonth = new Date(Date.UTC(year, targetMonthIndex + 1, 0)).getUTCDate();
  const dt = new Date(Date.UTC(year, targetMonthIndex, Math.min(day, lastDayOfTargetMonth)));
  return dt.toISOString().slice(0, 10);
}

/**
 * Returns whole calendar day difference (toIso - fromIso); negative if toIso is before fromIso.
 */
export function diffIsoDays(fromIso, toIso) {
  const fromMs = parseIsoDateUtc(fromIso).getTime();
  const toMs = parseIsoDateUtc(toIso).getTime();
  return Math.round((toMs - fromMs) / 86_400_000);
}

/**
 * Returns true if the task has advance reminders or matches renewal/milestone keywords.
 */
export function isRenewalTask(item) {
  if (Array.isArray(item?.remind_days_before) && item.remind_days_before.some((d) => Number(d) > 0)) {
    return true;
  }
  return RENEWAL_TASK_RE.test(item?.task || '');
}

/**
 * Determines which day offsets (e.g. [15, 7, 0] vs [0]) should trigger email alerts for a task.
 */
export function getEffectiveRemindDays(item) {
  if (Array.isArray(item?.remind_days_before) && item.remind_days_before.length > 0) {
    const valid = item.remind_days_before
      .map((n) => Number(n))
      .filter((n) => Number.isInteger(n) && n >= 0 && n <= 365);
    if (valid.length > 0) {
      return [...new Set([0, ...valid])].sort((a, b) => b - a);
    }
  }

  return RENEWAL_TASK_RE.test(item?.task || '')
    ? [...ADVANCE_REMIND_DAYS]
    : [...DEFAULT_REMIND_DAYS];
}
