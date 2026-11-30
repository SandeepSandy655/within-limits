const { createHash, randomUUID } = require("node:crypto");
const { pool, withTransaction } = require("../config/database");
const { getFirebaseAdminAuth } = require("../config/firebaseAdmin");
const { InputError, id } = require("./trackingValidation");
const { insertNotification, publishNotification } = require("./notificationService");

const receiptFields = 'id, created_at AS "createdAt", acknowledged_at AS "acknowledgedAt"';
const groupScope = `g.id=$1 AND g.completed_at IS NULL AND r.archived_at IS NULL
  AND (r.owner_uid=$2 OR $3='super_admin')`;
const inboxWaiters = new Set();

function notifyInbox(recipient) {
  for (const waiter of inboxWaiters) {
    if (waiter.admin.uid === recipient || waiter.admin.role === "super_admin") waiter.wake(true);
  }
}

async function assignLeader(groupId, email, admin, lookup = value => getFirebaseAdminAuth().getUserByEmail(value)) {
  const args = [id(groupId, "Group"), admin.uid, admin.role];
  if (email !== null && (typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw new InputError("Enter the leader's account email.");
  }
  const group = await pool.query(`SELECT 1 FROM tracked_groups g JOIN monitoring_routes r ON r.id=g.route_id WHERE ${groupScope}`, args);
  if (!group.rowCount) throw new InputError("Active group not found.", 404);
  let user;
  if (email) {
    try { user = await lookup(email); }
    catch (error) {
      if (error.code === "auth/user-not-found") throw new InputError("Ask the leader to create their app account first.", 422);
      throw error;
    }
    if (user.disabled) throw new InputError("This leader account is disabled.", 422);
  }
  const saved = await pool.query(`UPDATE tracked_groups g SET leader_uid=$4,leader_email=$5
    FROM monitoring_routes r WHERE r.id=g.route_id AND ${groupScope}`, [...args, user?.uid || null, user?.email || null]);
  if (!saved.rowCount) throw new InputError("Active group not found.", 404);
  return { success: true, leaderEmail: user?.email || null };
}

async function leaderGroups(uid) {
  return (await pool.query(`SELECT g.id, g.name, r.name AS "routeName", s.created_at AS "sentAt", s.acknowledged_at AS "acknowledgedAt"
    FROM tracked_groups g JOIN monitoring_routes r ON r.id=g.route_id
    LEFT JOIN LATERAL (SELECT created_at, acknowledged_at FROM trail_sos_alerts
      WHERE group_id=g.id AND leader_uid=$1 ORDER BY created_at DESC LIMIT 1) s ON TRUE
    WHERE g.leader_uid=$1 AND g.completed_at IS NULL AND r.archived_at IS NULL ORDER BY g.name,g.id`, [uid])).rows;
}

async function sendSos(groupId, requestKey, uid) {
  const key = id(requestKey, "Request ID");
  const { alert, notifications, recipient } = await withTransaction(async client => {
    const { rows: [group] } = await client.query(`SELECT g.name, g.leader_name, r.name AS route_name, r.owner_uid
      FROM tracked_groups g JOIN monitoring_routes r ON r.id=g.route_id WHERE g.id=$1 AND g.leader_uid=$2
      AND g.completed_at IS NULL AND r.archived_at IS NULL FOR UPDATE OF g`, [id(groupId, "Group"), uid]);
    if (!group) throw new InputError("Your account is not the leader of this active trail group.", 403);
    const existing = await client.query(`SELECT * FROM (
      SELECT ${receiptFields}, (request_key=$3 OR EXISTS (SELECT 1 FROM trail_sos_request_aliases
        WHERE alert_id=s.id AND request_key=$3)) AS replay
      FROM trail_sos_alerts s WHERE group_id=$1 AND leader_uid=$2
    ) receipts WHERE replay OR "acknowledgedAt" IS NULL ORDER BY replay DESC LIMIT 1`, [groupId, uid, key]);
    if (existing.rowCount) {
      const { replay, ...alert } = existing.rows[0];
      if (!replay) await client.query("INSERT INTO trail_sos_request_aliases (alert_id,request_key) VALUES ($1,$2)", [alert.id, key]);
      return { alert, notifications: [] };
    }
    const { rows: [alert] } = await client.query(`INSERT INTO trail_sos_alerts
      (id,group_id,leader_uid,recipient_uid,group_name,route_name,leader_name,request_key)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${receiptFields}`,
    [randomUUID(), groupId, uid, group.owner_uid, group.name, group.route_name, group.leader_name, key]);
    const devices = await client.query("SELECT device_id FROM devices WHERE owner_id=$1", [group.owner_uid]);
    const notifications = [];
    for (const device of devices.rows) {
      notifications.push(await insertNotification(client, { deviceId: device.device_id, kind: "trail-sos",
        title: "Trail leader SOS", body: `${group.leader_name} requested help for ${group.name} on ${group.route_name}. Open the admin dashboard to acknowledge.`,
        eventKey: `sos:${alert.id}:${device.device_id}` }));
    }
    return { alert, notifications, recipient: group.owner_uid };
  });
  if (recipient) notifyInbox(recipient);
  notifications.forEach(publishNotification);
  return { success: true, alert };
}

async function openAlerts(admin) {
  return (await pool.query(`SELECT id, group_name AS "groupName", route_name AS "routeName",
    leader_name AS "leaderName", created_at AS "createdAt" FROM trail_sos_alerts WHERE acknowledged_at IS NULL
    AND (recipient_uid=$1 OR $2='super_admin') ORDER BY created_at,id`, [admin.uid, admin.role])).rows;
}

async function acknowledge(alertId, admin) {
  const result = await pool.query(`UPDATE trail_sos_alerts SET acknowledged_at=COALESCE(acknowledged_at,NOW()),
    acknowledged_by=COALESCE(acknowledged_by,$2) WHERE id=$1 AND (recipient_uid=$2 OR $3='super_admin') RETURNING recipient_uid, ${receiptFields}`,
  [id(alertId, "SOS alert"), admin.uid, admin.role]);
  if (!result.rowCount) throw new InputError("SOS alert not found.", 404);
  const { recipient_uid, ...alert } = result.rows[0];
  notifyInbox(recipient_uid);
  return { success: true, alert };
}

async function inboxSnapshot(admin) {
  const alerts = await openAlerts(admin);
  const cursor = createHash("sha256").update(alerts.map(alert => alert.id).join(",")).digest("base64url");
  return { success: true, cursor, alerts };
}

async function waitForInbox(admin, cursor, signal) {
  if (!cursor) return inboxSnapshot(admin);
  // Subscribe before reading so a commit during the first query cannot be missed.
  const { promise, resolve: wake } = Promise.withResolvers();
  const waiter = { admin, wake };
  const cancel = () => wake(false);
  inboxWaiters.add(waiter);
  signal.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(cancel, 25_000);
  try {
    const current = await inboxSnapshot(admin);
    if (current.cursor !== cursor) return current;
    if (!signal.aborted && await promise) return inboxSnapshot(admin);
    return { success: true, cursor };
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", cancel);
    inboxWaiters.delete(waiter);
  }
}

module.exports = { assignLeader, leaderGroups, sendSos, openAlerts, acknowledge, waitForInbox };
