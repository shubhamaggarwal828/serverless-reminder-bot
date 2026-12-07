/**
 * Escapes HTML special characters to prevent markup injection in email digests.
 */
export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatReadableDate(isoDate) {
  const match = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return isoDate;
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'UTC',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(dt);
}

function getUrgencyBadge(item, today, isAll) {
  const days = typeof item.daysRemaining === 'number' ? item.daysRemaining : null;
  if (days !== null && days < 0) {
    const overdueDays = Math.abs(days);
    return {
      label: `Overdue by ${overdueDays}d • ${formatReadableDate(item.due_date)}`,
      bg: '#fee2e2',
      color: '#991b1b',
      show: true,
    };
  }
  if (days === 0 || item.due_date === today) {
    return { label: 'Due Today', bg: '#fef2f2', color: '#b91c1c', show: true };
  }
  if (days !== null && days > 0 && days <= 7) {
    return {
      label: `In ${days} day${days === 1 ? '' : 's'} • ${formatReadableDate(item.due_date)}`,
      bg: '#fffbeb',
      color: '#b45309',
      show: true,
    };
  }
  if (days !== null && days > 7) {
    return {
      label: `In ${days} days • ${formatReadableDate(item.due_date)}`,
      bg: '#eff6ff',
      color: '#1d4ed8',
      show: true,
    };
  }
  return {
    label: `Due ${formatReadableDate(item.due_date)}`,
    bg: '#f1f5f9',
    color: '#475569',
    show: isAll,
  };
}

function buildReminderRowHtml(item, today, isAll) {
  const badge = getUrgencyBadge(item, today, isAll);

  const metaParts = [];
  if (badge.show) {
    metaParts.push(
      `<span style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:${badge.bg};color:${badge.color};">${escapeHtml(badge.label)}</span>`
    );
  }
  if (item.platform) {
    metaParts.push(
      `<span style="font-size:11px;color:#94a3b8;">via ${escapeHtml(item.platform)}</span>`
    );
  }

  const metaHtml =
    metaParts.length > 0
      ? `<div style="margin-top:6px;">${metaParts.join(' &nbsp; ')}</div>`
      : '';

  return [
    '<tr>',
    '  <td style="padding:14px 16px;border-bottom:1px solid #e2e8f0;vertical-align:top;">',
    '    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">',
    '      <tr>',
    '        <td width="54" style="vertical-align:top;padding-right:12px;">',
    `          <span style="display:inline-block;min-width:36px;text-align:center;padding:4px 8px;border-radius:6px;background:#eef2ff;color:#4338ca;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:12px;font-weight:700;">[#${escapeHtml(item.taskKey)}]</span>`,
    '        </td>',
    '        <td style="vertical-align:top;">',
    `          <div style="font-size:15px;line-height:1.45;font-weight:600;color:#0f172a;">${escapeHtml(item.task)}</div>`,
    `          ${metaHtml}`,
    '        </td>',
    '      </tr>',
    '    </table>',
    '  </td>',
    '</tr>',
  ].join('\n');
}

/**
 * Sends a styled HTML + plain-text reminder digest ("today" or "all" pending) via Mailtrap.
 */
export async function sendMailtrapReminderEmail({
  apiKey,
  apiUrl = 'https://send.api.mailtrap.io/api/send',
  fromEmail,
  fromName = 'Reminder Bot',
  toEmail,
  today,
  reminders,
  scope = 'today',
  fetchImpl = fetch,
}) {
  if (!apiKey || !fromEmail || !toEmail) {
    throw new Error(
      'Mailtrap email configuration (MAILTRAP_API_KEY, EMAIL_FROM, EMAIL_TO) is incomplete'
    );
  }

  const isAll = scope === 'all';
  const readableToday = formatReadableDate(today);
  const countLabel = `${reminders.length} ${reminders.length === 1 ? 'task' : 'tasks'}`;
  const subject = isAll
    ? `📅 All Pending Reminders (${reminders.length})`
    : `📅 Reminders Due Today — ${readableToday} (${reminders.length})`;

  const eyebrow = isAll ? 'PENDING BACKLOG' : 'DAILY REMINDER DIGEST';
  const heading = isAll ? 'All Pending Reminders' : 'Due Today';
  const subheading = isAll
    ? `Snapshot as of ${readableToday} • ${countLabel}`
    : `${readableToday} • ${countLabel} waiting for action`;

  const rowsHtml = reminders.map((item) => buildReminderRowHtml(item, today, isAll)).join('\n');

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f8fafc;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;background-color:#ffffff;border:1px solid #e2e8f0;border-radius:14px;overflow:hidden;">
          <tr>
            <td style="background-color:#0f172a;padding:24px 24px 22px 24px;">
              <div style="font-size:11px;letter-spacing:1.2px;font-weight:700;color:#818cf8;text-transform:uppercase;margin-bottom:6px;">${escapeHtml(eyebrow)}</div>
              <div style="font-size:22px;line-height:1.25;font-weight:700;color:#ffffff;">${escapeHtml(heading)}</div>
              <div style="font-size:13px;line-height:1.5;color:#cbd5e1;margin-top:6px;">${escapeHtml(subheading)}</div>
            </td>
          </tr>
          <tr>
            <td style="padding:8px 8px 4px 8px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                ${rowsHtml}
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 24px 22px 24px;">
              <div style="background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px;font-size:12px;line-height:1.6;color:#475569;">
                <strong style="color:#0f172a;">Quick actions in Telegram:</strong><br>
                Complete: <code style="background:#e2e8f0;padding:1px 5px;border-radius:4px;color:#0f172a;">done ${escapeHtml(reminders[0]?.taskKey || '1')}</code> &nbsp;•&nbsp;
                Reschedule: <code style="background:#e2e8f0;padding:1px 5px;border-radius:4px;color:#0f172a;">move #${escapeHtml(reminders[0]?.taskKey || '1')} to tomorrow</code> &nbsp;•&nbsp;
                Delete: <code style="background:#e2e8f0;padding:1px 5px;border-radius:4px;color:#0f172a;">delete ${escapeHtml(reminders[0]?.taskKey || '1')}</code>
              </div>
              <div style="margin-top:14px;font-size:11px;color:#94a3b8;text-align:center;">
                Reminder Bot • Asia/Kolkata (IST)
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const textLines = reminders.map((item) => {
    if (typeof item.daysRemaining === 'number' && item.daysRemaining < 0) {
      return `- [#${item.taskKey}] ${item.task} (OVERDUE ${Math.abs(item.daysRemaining)}d, due ${item.due_date})`;
    }
    if (typeof item.daysRemaining === 'number' && item.daysRemaining > 0) {
      return `- [#${item.taskKey}] ${item.task} (in ${item.daysRemaining}d, due ${item.due_date})`;
    }
    if (isAll) {
      return `- [#${item.taskKey}] ${item.task} (due ${item.due_date})`;
    }
    return `- [#${item.taskKey}] ${item.task}`;
  });
  const text = [
    isAll ? `All Pending Reminders (${reminders.length}):` : `Reminders Due Today (${today}):`,
    ...textLines,
    '',
    `Quick actions in Telegram: "done ${reminders[0]?.taskKey || '1'}", "move #${reminders[0]?.taskKey || '1'} to tomorrow", "delete ${reminders[0]?.taskKey || '1'}"`,
  ].join('\n');

  const response = await fetchImpl(apiUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: { email: fromEmail, name: fromName },
      to: [{ email: toEmail }],
      subject,
      text,
      html,
      category: 'Daily Reminders',
    }),
  });

  if (!response.ok) {
    const errBody = await response.text();
    throw new Error(`Mailtrap API failed (${response.status}): ${errBody}`);
  }

  return response.json();
}
