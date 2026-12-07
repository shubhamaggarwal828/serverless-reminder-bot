import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  BatchWriteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';

const COUNTER_PK = 'META#COUNTER';
const COUNTER_SK = 'REMINDER_KEY';
const REMINDER_PK = 'REMINDER';
const STATUS_DATE_GSI = 'gsi_status_date';

/**
 * Creates a DynamoDB-backed reminder repository optimized for Always Free tier
 * (O(1) key lookups + GSI queries for pending/completed/due reminders, zero table scans).
 */
export function createReminderStore({ tableName = 'reminders', docClient } = {}) {
  const client =
    docClient ||
    DynamoDBDocumentClient.from(new DynamoDBClient({}), {
      marshallOptions: { removeUndefinedValues: true },
    });

  async function allocateKeys(count) {
    if (count <= 0) return [];
    const res = await client.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { pk: COUNTER_PK, sk: COUNTER_SK },
        UpdateExpression: 'ADD #seq :inc',
        ExpressionAttributeNames: { '#seq': 'seq' },
        ExpressionAttributeValues: { ':inc': count },
        ReturnValues: 'UPDATED_NEW',
      })
    );
    const endSeq = Number(res.Attributes.seq);
    const startSeq = endSeq - count + 1;
    return Array.from({ length: count }, (_, idx) => String(startSeq + idx));
  }

  async function batchWriteRequests(requests) {
    for (let i = 0; i < requests.length; i += 25) {
      let requestItems = { [tableName]: requests.slice(i, i + 25) };
      for (let attempt = 0; attempt < 3; attempt++) {
        const res = await client.send(new BatchWriteCommand({ RequestItems: requestItems }));
        const unprocessed = res.UnprocessedItems?.[tableName];
        if (!unprocessed || unprocessed.length === 0) break;
        requestItems = { [tableName]: unprocessed };
      }
    }
  }

  async function queryByStatus(status, extraCondition = '', extraValues = {}) {
    const items = [];
    let exclusiveStartKey;

    do {
      const res = await client.send(
        new QueryCommand({
          TableName: tableName,
          IndexName: STATUS_DATE_GSI,
          KeyConditionExpression: `#status = :status${extraCondition ? ` AND ${extraCondition}` : ''}`,
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':status': status, ...extraValues },
          ExclusiveStartKey: exclusiveStartKey,
        })
      );
      items.push(...(res.Items || []));
      exclusiveStartKey = res.LastEvaluatedKey;
    } while (exclusiveStartKey);

    return items;
  }

  async function addReminders(tasks, { platform, senderId, now = new Date() }) {
    if (!tasks || tasks.length === 0) return [];
    const keys = await allocateKeys(tasks.length);
    const createdAt = now.toISOString();

    const items = tasks.map((entry, idx) => {
      const taskKey = keys[idx];
      const item = {
        pk: REMINDER_PK,
        sk: `KEY#${taskKey}`,
        taskKey,
        task: entry.task,
        taskLower: entry.task.toLowerCase(),
        due_date: entry.due_date,
        status: 'pending',
        platform,
        sender_id: String(senderId),
        created_at: createdAt,
      };
      if (Array.isArray(entry.remind_days_before) && entry.remind_days_before.length > 0) {
        item.remind_days_before = entry.remind_days_before;
      }
      return item;
    });

    await batchWriteRequests(items.map((Item) => ({ PutRequest: { Item } })));
    return items;
  }

  async function getDueReminders(dueDate) {
    const items = await queryByStatus('pending', 'due_date = :dueDate', { ':dueDate': dueDate });
    return items.sort((a, b) => Number(a.taskKey) - Number(b.taskKey));
  }

  async function getOverdueReminders(today) {
    const items = await queryByStatus('pending', 'due_date < :today', { ':today': today });
    return items.sort(
      (a, b) => a.due_date.localeCompare(b.due_date) || Number(a.taskKey) - Number(b.taskKey)
    );
  }

  async function getRemindersInRange(startDate, endDate) {
    const items = await queryByStatus('pending', 'due_date BETWEEN :start AND :end', {
      ':start': startDate,
      ':end': endDate,
    });
    return items.sort(
      (a, b) => a.due_date.localeCompare(b.due_date) || Number(a.taskKey) - Number(b.taskKey)
    );
  }

  async function listPendingReminders() {
    const items = await queryByStatus('pending');
    return items.sort(
      (a, b) => a.due_date.localeCompare(b.due_date) || Number(a.taskKey) - Number(b.taskKey)
    );
  }

  async function listCompletedReminders() {
    const items = await queryByStatus('completed');
    return items.sort((a, b) =>
      (b.completed_at || b.created_at || '').localeCompare(a.completed_at || a.created_at || '')
    );
  }

  async function getReminderByKey(taskKey) {
    const res = await client.send(
      new GetCommand({
        TableName: tableName,
        Key: { pk: REMINDER_PK, sk: `KEY#${taskKey}` },
      })
    );
    return res.Item || null;
  }

  async function findByKeys(taskKeys) {
    const found = [];
    const missing = [];

    for (const key of taskKeys) {
      const item = await getReminderByKey(key);
      if (item) found.push(item);
      else missing.push(key);
    }

    return { found, missing };
  }

  async function findPendingByKeys(taskKeys) {
    const found = [];
    const missingOrClosed = [];

    for (const key of taskKeys) {
      const item = await getReminderByKey(key);
      if (item && item.status === 'pending') {
        found.push(item);
      } else {
        missingOrClosed.push(key);
      }
    }

    return { found, missingOrClosed };
  }

  async function findPendingByKeyword(keyword) {
    const needle = (keyword || '').trim().toLowerCase();
    if (!needle) return [];
    const pending = await listPendingReminders();
    return pending.filter((item) => (item.taskLower || item.task.toLowerCase()).includes(needle));
  }

  async function findAnyByKeyword(keyword) {
    const needle = (keyword || '').trim().toLowerCase();
    if (!needle) return [];
    const [pending, completed] = await Promise.all([
      listPendingReminders(),
      listCompletedReminders(),
    ]);
    return [...pending, ...completed].filter((item) =>
      (item.taskLower || item.task.toLowerCase()).includes(needle)
    );
  }

  async function markCompleted(taskKeys, now = new Date()) {
    const completedAt = now.toISOString();
    const updated = [];

    for (const key of taskKeys) {
      const res = await client.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { pk: REMINDER_PK, sk: `KEY#${key}` },
          UpdateExpression: 'SET #status = :completed, completed_at = :completedAt',
          ConditionExpression: 'attribute_exists(pk) AND #status = :pending',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':completed': 'completed',
            ':pending': 'pending',
            ':completedAt': completedAt,
          },
          ReturnValues: 'ALL_NEW',
        })
      );
      if (res.Attributes) {
        updated.push(res.Attributes);
      }
    }

    return updated;
  }

  async function updateReminder(taskKey, { task, due_date }) {
    const sets = [];
    const names = {};
    const values = {};

    if (typeof task === 'string' && task.trim()) {
      sets.push('#task = :task', 'taskLower = :taskLower');
      names['#task'] = 'task';
      values[':task'] = task.trim();
      values[':taskLower'] = task.trim().toLowerCase();
    }
    if (typeof due_date === 'string' && due_date.trim()) {
      sets.push('due_date = :dueDate');
      values[':dueDate'] = due_date.trim();
    }
    if (sets.length === 0) return null;

    try {
      const res = await client.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { pk: REMINDER_PK, sk: `KEY#${taskKey}` },
          UpdateExpression: `SET ${sets.join(', ')}`,
          ConditionExpression: 'attribute_exists(pk)',
          ExpressionAttributeNames: Object.keys(names).length ? names : undefined,
          ExpressionAttributeValues: values,
          ReturnValues: 'ALL_NEW',
        })
      );
      return res.Attributes || null;
    } catch (err) {
      if (err?.name === 'ConditionalCheckFailedException') {
        return null;
      }
      throw err;
    }
  }

  async function deleteReminders(taskKeys) {
    const { found } = await findByKeys(taskKeys);
    if (found.length === 0) return [];

    await batchWriteRequests(
      found.map((item) => ({
        DeleteRequest: { Key: { pk: REMINDER_PK, sk: `KEY#${item.taskKey}` } },
      }))
    );
    return found;
  }

  async function clearCompletedReminders() {
    const completed = await listCompletedReminders();
    if (completed.length === 0) return [];

    await batchWriteRequests(
      completed.map((item) => ({
        DeleteRequest: { Key: { pk: REMINDER_PK, sk: `KEY#${item.taskKey}` } },
      }))
    );
    return completed;
  }

  async function deleteAllReminders() {
    const [pending, completed] = await Promise.all([
      listPendingReminders(),
      listCompletedReminders(),
    ]);
    const all = [...pending, ...completed];

    if (all.length > 0) {
      await batchWriteRequests(
        all.map((item) => ({
          DeleteRequest: { Key: { pk: REMINDER_PK, sk: `KEY#${item.taskKey}` } },
        }))
      );
    }

    // Reset sequential counter so newly created reminders start cleanly at #1.
    await client.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { pk: COUNTER_PK, sk: COUNTER_SK },
        UpdateExpression: 'SET #seq = :zero',
        ExpressionAttributeNames: { '#seq': 'seq' },
        ExpressionAttributeValues: { ':zero': 0 },
      })
    );

    return all;
  }

  return {
    addReminders,
    getDueReminders,
    getOverdueReminders,
    getRemindersInRange,
    listPendingReminders,
    listCompletedReminders,
    getReminderByKey,
    findByKeys,
    findPendingByKeys,
    findPendingByKeyword,
    findAnyByKeyword,
    markCompleted,
    updateReminder,
    deleteReminders,
    clearCompletedReminders,
    deleteAllReminders,
  };
}
