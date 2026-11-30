const { pool, withTransaction } = require('../config/database');

const EXPO_ENDPOINT = 'https://exp.host/--/api/v2/push';
const tokenPattern = /^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]{10,200}\]$/;

async function registerPushToken(deviceId, token) {
  if (typeof token !== 'string' || !tokenPattern.test(token)) throw new Error('A valid Expo push token is required.');
  await withTransaction(async (client) => {
    // One installation token may move between accounts, never receive for both.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 2))', [token]);
    await client.query('DELETE FROM mobile_push_tokens WHERE token=$1 AND device_id<>$2', [token, deviceId]);
    await client.query(`INSERT INTO mobile_push_tokens (device_id, token) VALUES ($1,$2)
      ON CONFLICT (device_id) DO UPDATE SET token=EXCLUDED.token, updated_at=NOW()`, [deviceId, token]);
  });
}

async function unregisterPushToken(deviceId) {
  await withTransaction(async (client) => {
    await client.query('DELETE FROM mobile_push_tokens WHERE device_id=$1', [deviceId]);
    await client.query("DELETE FROM mobile_push_jobs WHERE device_id=$1 AND state IN ('pending','receipt')", [deviceId]);
  });
}

async function enqueuePush(client, deviceId, eventKey, payload) {
  // Capture the current token; a queued message must not follow a later login.
  await client.query(`INSERT INTO mobile_push_jobs (device_id, token, event_key, payload)
    SELECT device_id, token, $2, $3::jsonb FROM mobile_push_tokens WHERE device_id=$1
    ON CONFLICT (event_key) DO NOTHING`, [deviceId, eventKey, JSON.stringify({ ...payload,
    data: { ...payload.data, deviceId }, sound: 'default', channelId: 'group-updates', priority: 'high' })]);
}

async function expoRequest(path, body, fetcher) {
  const response = await fetcher(`${EXPO_ENDPOINT}/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json',
      ...(process.env.EXPO_ACCESS_TOKEN ? { Authorization: `Bearer ${process.env.EXPO_ACCESS_TOKEN}` } : {}) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Expo push HTTP ${response.status}`);
  const result = await response.json();
  if (result.errors || !result.data) throw new Error('Expo push response was not accepted.');
  return result.data;
}

async function finishError(client, job, code) {
  if (code === 'DeviceNotRegistered') {
    await client.query('DELETE FROM mobile_push_tokens WHERE device_id=$1 AND token=$2', [job.device_id, job.token]);
  }
  const retry = !['DeviceNotRegistered', 'MessageTooBig', 'MismatchSenderId'].includes(code) && job.attempts < 6;
  await client.query(`UPDATE mobile_push_jobs SET state=$2, last_error=$3,
    receipt_id=NULL, next_attempt_at=NOW()+($4 * INTERVAL '1 second') WHERE id=$1`,
  [job.id, retry ? 'pending' : 'failed', code, Math.min(3600, 30 * 2 ** job.attempts)]);
}

let lastCleanup = 0;
async function processPushJobs(fetcher = fetch) {
  // Claim with a lease. A crash is retried; network delivery is at least once.
  if (Date.now() - lastCleanup >= 3600_000) {
    await pool.query("DELETE FROM mobile_push_jobs WHERE created_at < NOW()-INTERVAL '7 days'");
    await pool.query(`UPDATE mobile_push_jobs SET state='failed', last_error='Expired'
      WHERE state IN ('pending','receipt') AND created_at < NOW()-INTERVAL '1 day'`);
    lastCleanup = Date.now();
  }
  const jobs = (await pool.query(`UPDATE mobile_push_jobs SET next_attempt_at=NOW()+INTERVAL '2 minutes', attempts=attempts+1
      WHERE id IN (SELECT id FROM mobile_push_jobs WHERE state IN ('pending','receipt') AND next_attempt_at<=NOW()
        AND created_at>=NOW()-INTERVAL '1 day' ORDER BY id LIMIT 20 FOR UPDATE SKIP LOCKED) RETURNING *`)).rows;
  for (const job of jobs) {
    const current = await pool.query('SELECT 1 FROM mobile_push_tokens WHERE device_id=$1 AND token=$2', [job.device_id, job.token]);
    if (!current.rowCount) {
      await pool.query("UPDATE mobile_push_jobs SET state='failed',last_error='Unregistered' WHERE id=$1", [job.id]);
      continue;
    }
    try {
      if (job.state === 'receipt') {
        const receipts = await expoRequest('getReceipts', { ids: [job.receipt_id] }, fetcher);
        const receipt = receipts[job.receipt_id];
        if (!receipt) {
          await pool.query("UPDATE mobile_push_jobs SET next_attempt_at=NOW()+INTERVAL '15 minutes' WHERE id=$1", [job.id]);
        } else if (receipt.status === 'ok') {
          await pool.query("UPDATE mobile_push_jobs SET state='delivered',last_error=NULL WHERE id=$1", [job.id]);
        } else await finishError(pool, job, receipt.details?.error || 'ReceiptError');
      } else {
        const data = await expoRequest('send', [{ to: job.token, ...job.payload }], fetcher);
        const ticket = data[0];
        if (ticket?.status === 'ok' && ticket.id) {
          await pool.query(`UPDATE mobile_push_jobs SET state='receipt',receipt_id=$2,last_error=NULL,
            next_attempt_at=NOW()+INTERVAL '15 minutes' WHERE id=$1`, [job.id, ticket.id]);
        } else await finishError(pool, job, ticket?.details?.error || 'TicketError');
      }
    } catch {
      // A failed receipt lookup must not resend a notification already accepted.
      if (job.state === 'receipt') await pool.query("UPDATE mobile_push_jobs SET next_attempt_at=NOW()+INTERVAL '15 minutes',last_error='ReceiptUnavailable' WHERE id=$1", [job.id]);
      else await finishError(pool, job, 'ServiceUnavailable');
    }
  }
  return jobs.length;
}

let timer, running, started = false, wakePending = false;
function schedule(delay) {
  clearTimeout(timer);
  if (started) timer = setTimeout(tick, delay).unref();
}

function tick() {
  wakePending = false;
  running = processPushJobs().catch(() => {
    console.error('[push] Could not process notification queue.');
    return 0;
  }).then(count => {
    running = null;
    schedule(wakePending || count === 20 ? 0 : 60_000);
  });
}
function wakePushWorker() {
  if (!started) return;
  if (running) wakePending = true;
  else schedule(0);
}
function startPushWorker() {
  if (started) return;
  started = true;
  wakePushWorker();
}
async function stopPushWorker() {
  started = false;
  clearTimeout(timer);
  await running;
}

module.exports = { registerPushToken, unregisterPushToken, enqueuePush, processPushJobs, startPushWorker, stopPushWorker, wakePushWorker };
