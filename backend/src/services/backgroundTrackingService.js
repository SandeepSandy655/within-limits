const { createHash, randomBytes } = require("node:crypto");
const { pool, withTransaction } = require("../config/database");
const { InputError } = require("./trackingValidation");
const { updateDeviceLocation, getConnectedDevices } = require("./deviceService");
const { emitToDevice } = require("../sockets/connectedDevices");
const hash = token => createHash("sha256").update(token).digest("hex");

async function startBackgroundSession(deviceId, uid) {
  return withTransaction(async client => {
    const device = (await client.query("SELECT device_id,sharing_enabled FROM devices WHERE device_id=$1 AND owner_id=$2 FOR UPDATE", [deviceId, uid])).rows[0];
    if (!device) throw new InputError("This device does not belong to your account.", 403);
    if (!device.sharing_enabled) throw new InputError("Enable location sharing first.", 409);
    const group = await client.query("SELECT 1 FROM connections WHERE status='accepted' AND (requester_id=$1 OR receiver_id=$1) LIMIT 1", [deviceId]);
    if (!group.rowCount) throw new InputError("Join a group before enabling background GPS.", 409);
    const token = `WLBG.${randomBytes(32).toString("base64url")}`, expiresAt = new Date(Date.now() + 24 * 3600_000);
    await client.query(`INSERT INTO background_location_sessions(device_id,owner_id,token_hash,expires_at)
      VALUES ($1,$2,$3,$4) ON CONFLICT(device_id) DO UPDATE SET owner_id=EXCLUDED.owner_id,token_hash=EXCLUDED.token_hash,
      expires_at=EXCLUDED.expires_at,last_uploaded_at=NULL,created_at=NOW()`, [deviceId, uid, hash(token), expiresAt]);
    await client.query("UPDATE devices SET background_tracking=TRUE WHERE device_id=$1", [deviceId]);
    return { success: true, token, expiresAt: expiresAt.toISOString() };
  });
}

async function stopBackgroundSession(deviceId, uid) {
  await withTransaction(async client => {
    const changed = await client.query("UPDATE devices SET background_tracking=FALSE WHERE device_id=$1 AND owner_id=$2 RETURNING device_id", [deviceId, uid]);
    if (!changed.rowCount) throw new InputError("This device does not belong to your account.", 403);
    await client.query("DELETE FROM background_location_sessions WHERE device_id=$1", [deviceId]);
  });
  return { success: true };
}

async function uploadBackgroundLocation(token, body) {
  if (typeof token !== "string" || !/^WLBG\.[A-Za-z0-9_-]{43}$/.test(token)) throw new InputError("Background sharing needs to be renewed in the app.", 401);
  const tokenHash = hash(token);
  const session = (await pool.query(`SELECT s.device_id,d.background_tracking,d.sharing_enabled,
    EXISTS(SELECT 1 FROM connections c WHERE c.status='accepted' AND (c.requester_id=d.device_id OR c.receiver_id=d.device_id)) AS connected
    FROM background_location_sessions s JOIN devices d ON d.device_id=s.device_id AND d.owner_id=s.owner_id
    WHERE s.token_hash=$1 AND s.expires_at>clock_timestamp()`, [tokenHash])).rows[0];
  if (!session || body?.deviceId !== session.device_id) throw new InputError("Background sharing needs to be renewed in the app.", 401);
  if (!session.background_tracking || !session.sharing_enabled || !session.connected) throw new InputError("Background sharing has ended for this group.", 410);
  if (typeof body.timestamp !== "string") throw new InputError("A fresh GPS timestamp is required.");
  const rate = await pool.query(`UPDATE background_location_sessions SET last_uploaded_at=clock_timestamp()
    WHERE token_hash=$1 AND (last_uploaded_at IS NULL OR last_uploaded_at<clock_timestamp()-INTERVAL '5 seconds') RETURNING device_id`, [tokenHash]);
  if (!rate.rowCount) return { success: true, throttled: true };
  const updated = await updateDeviceLocation(session.device_id, body.latitude, body.longitude, body.accuracy, body.timestamp,
    body.speed, body.heading, tokenHash);
  const peers = await getConnectedDevices(session.device_id);
  const payload = { deviceId: session.device_id, latitude: updated.location.coordinates[1], longitude: updated.location.coordinates[0],
    accuracy: updated.accuracy, timestamp: updated.locationUpdatedAt, status: updated.status, backgroundTracking: updated.backgroundTracking };
  for (const peer of peers) emitToDevice(peer.deviceId, "device-location", { ...payload, rangeState: peer.rangeState,
    rangeMeters: peer.rangeMeters, distanceMeters: peer.distanceMeters, separationPrediction: peer.separationPrediction });
  return { success: true };
}

async function revokeBackgroundToken(token, deviceId) {
  if (typeof token !== "string" || !/^WLBG\.[A-Za-z0-9_-]{43}$/.test(token) || typeof deviceId !== "string") return { success: true };
  await withTransaction(async client => {
    await client.query("SELECT device_id FROM devices WHERE device_id=$1 FOR UPDATE", [deviceId]);
    const removed = await client.query("DELETE FROM background_location_sessions WHERE device_id=$1 AND token_hash=$2 RETURNING device_id", [deviceId, hash(token)]);
    if (removed.rowCount) await client.query("UPDATE devices SET background_tracking=FALSE WHERE device_id=$1", [deviceId]);
  });
  return { success: true };
}

module.exports = { startBackgroundSession, stopBackgroundSession, uploadBackgroundLocation, revokeBackgroundToken };
