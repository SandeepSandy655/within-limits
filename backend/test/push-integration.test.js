const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { Pool } = require('pg');

test('push notifications persist, retry, check receipts and isolate device sessions', { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  const schema = `push_test_${randomBytes(8).toString('hex')}`;
  const setup = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const url = new URL(process.env.TEST_DATABASE_URL); url.searchParams.set('options', `-c search_path=${schema}`);
  process.env.DATABASE_URL = url.toString();
  const db = require('../src/config/database');
  const push = require('../src/services/pushService');
  const notes = require('../src/services/notificationService');
  const chat = require('../src/services/chatService');
  const token = (id) => `ExpoPushToken[fixture_${id}_1234567890]`;
  const response = (data) => ({ ok: true, json: async () => ({ data }) });
  const due = () => db.pool.query("UPDATE mobile_push_jobs SET next_attempt_at=NOW() WHERE state IN ('pending','receipt')");
  const jobs = async () => (await db.pool.query('SELECT * FROM mobile_push_jobs ORDER BY id')).rows;
  try {
    await setup.query(`CREATE SCHEMA ${schema}`); await db.connectDatabase();
    for (const id of ['host','a','b','outsider']) {
      await db.pool.query('INSERT INTO devices (id,device_id,owner_id,device_name) VALUES ($1,$1,$1,$1)', [id]);
      await push.registerPushToken(id, token(id));
    }
    await t.test('chat queues exactly one push per other group member, including offline phones', async () => {
      await db.pool.query("INSERT INTO connections (id,requester_id,receiver_id,status,accepted_at) VALUES ('a','a','host','accepted',NOW()),('b','b','host','accepted',NOW())");
      const { group } = await chat.getChatSummary('a');
      const input = { clientMessageId: randomUUID(), membershipKey: group.membershipKey, body: 'Meet at the entrance.' };
      const first = await chat.sendMessage('a', input);
      const retry = await chat.sendMessage('a', input);
      assert.equal(first.created, true); assert.equal(retry.created, false);
      const queued = await jobs();
      assert.deepEqual(queued.map((job) => job.device_id).sort(), ['b','host']);
      assert.ok(queued.every((job) => job.payload.data.kind === 'chat-message' && job.payload.data.deviceId === job.device_id));
      assert.equal(queued[0].payload.body, input.body);
    });
    await t.test('persisted alert retries do not create duplicate pushes', async () => {
      await notes.createNotification({ deviceId: 'host', kind: 'out-of-range', title: 'Member outside radius', body: 'Open the map.', eventKey: 'range:one' });
      await notes.createNotification({ deviceId: 'host', kind: 'out-of-range', title: 'Member outside radius', body: 'Open the map.', eventKey: 'range:one' });
      assert.equal((await jobs()).length, 3);
      await assert.rejects(db.withTransaction(async (client) => {
        await push.enqueuePush(client, 'host', 'rolled-back', { title: 'Never send this' });
        throw new Error('rollback');
      }), /rollback/);
      assert.equal((await jobs()).length, 3);
    });
    await t.test('tickets are followed by receipts and never treated as delivery confirmation', async () => {
      const sent = [];
      await push.processPushJobs(async (url, options) => {
        assert.ok(url.endsWith('/send')); const [payload] = JSON.parse(options.body); sent.push(payload);
        return response([{ status: 'ok', id: `receipt-${sent.length}` }]);
      });
      assert.equal(sent.length, 3); assert.ok((await jobs()).every((job) => job.state === 'receipt'));
      await due();
      await push.processPushJobs(async (url, options) => {
        assert.ok(url.endsWith('/getReceipts')); const { ids } = JSON.parse(options.body);
        return response({ [ids[0]]: { status: 'ok' } });
      });
      assert.ok((await jobs()).every((job) => job.state === 'delivered'));
    });
    await t.test('temporary failures retry; invalid tokens are removed on receipt errors', async () => {
      await db.withTransaction((client) => push.enqueuePush(client, 'b', 'retry', { title: 'Alert' }));
      await push.processPushJobs(async () => { throw new Error('Network unavailable'); });
      let job = (await jobs()).at(-1); assert.equal(job.state, 'pending'); assert.equal(job.attempts, 1);
      await due(); await push.processPushJobs(async () => response([{ status: 'ok', id: 'invalid-device' }]));
      await due(); await push.processPushJobs(async () => { throw new Error('Receipt timeout'); });
      job = (await jobs()).at(-1); assert.equal(job.state, 'receipt', 'Receipt lookup failures must not resend accepted pushes');
      await due(); await push.processPushJobs(async () => response({ 'invalid-device': { status: 'error', details: { error: 'DeviceNotRegistered' } } }));
      assert.equal((await jobs()).at(-1).state, 'failed');
      assert.equal((await db.pool.query("SELECT 1 FROM mobile_push_tokens WHERE device_id='b'")).rowCount, 0);
    });
    await t.test('logout and account switching prevent pending messages following a token', async () => {
      await assert.rejects(push.registerPushToken('a', 'not-a-token'), /valid Expo push token/);
      await db.withTransaction((client) => push.enqueuePush(client, 'a', 'before-switch', { title: 'Private message' }));
      await push.registerPushToken('outsider', token('a'));
      let sends = 0;
      await push.processPushJobs(async () => { sends++; return response([{ status: 'ok', id: 'should-not-send' }]); });
      assert.equal(sends, 0); assert.equal((await jobs()).at(-1).last_error, 'Unregistered');
      await db.withTransaction((client) => push.enqueuePush(client, 'outsider', 'before-logout', { title: 'Alert' }));
      await push.unregisterPushToken('outsider');
      assert.equal((await db.pool.query("SELECT 1 FROM mobile_push_jobs WHERE device_id='outsider' AND state='pending'")).rowCount, 0);
    });
  } finally {
    await db.closeDatabase(); await setup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await setup.end();
  }
});
