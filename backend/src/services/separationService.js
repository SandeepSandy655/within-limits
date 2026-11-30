const { randomUUID } = require("node:crypto");
const { separationFeatures, trendPrediction } = require("./learningFeatures");
const { predict } = require("./learningModels");
const { insertNotification } = require("./notificationService");

async function recordSeparation(client, link, range, now) {
  const hostAt = new Date(link.host.locationUpdatedAt).getTime(), memberAt = new Date(link.member.locationUpdatedAt).getTime();
  const combinedAccuracy = link.host.accuracy + link.member.accuracy;
  if (range.rangeState === "unavailable" || !Number.isFinite(hostAt) || !Number.isFinite(memberAt)
    || now - Math.min(hostAt, memberAt) > 15_000 || Math.abs(hostAt - memberAt) > 15_000 || combinedAccuracy > 100) {
    await client.query("UPDATE connections SET separation_prediction=NULL,early_risk_streak=0,early_warning_active=FALSE WHERE id=$1", [link.id]);
    return null;
  }
  const observedAt = new Date(Math.max(hostAt, memberAt));
  const previous = (await client.query(`SELECT recording_id,observed_at,range_meters FROM separation_observations
    WHERE connection_id=$1 ORDER BY observed_at DESC LIMIT 1`, [link.id])).rows[0];
  // One sample per new GPS window, including when both phones report the same fix again.
  if (previous && observedAt - previous.observed_at < 5000) return null;
  const recordingId = previous && observedAt - previous.observed_at <= 30_000 && previous.range_meters === range.rangeMeters
    ? previous.recording_id : randomUUID();
  const saved = (await client.query(`INSERT INTO separation_observations
    (connection_id,recording_id,observed_at,host_fix_at,member_fix_at,range_meters,distance_meters,combined_accuracy,owner_uid)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id`,
  [link.id, recordingId, observedAt, new Date(hostAt), new Date(memberAt), range.rangeMeters, range.distanceMeters, combinedAccuracy, link.ownerUid])).rows[0];
  if (!saved) return null;
  const readings = (await client.query(`SELECT observed_at AS "observedAt",range_meters AS "rangeMeters",
    distance_meters AS "distanceMeters",combined_accuracy AS "combinedAccuracy" FROM separation_observations
    WHERE connection_id=$1 AND recording_id=$2 AND observed_at >= $3 ORDER BY observed_at`, [link.id, recordingId, new Date(observedAt - 45_000)])).rows;
  const features = separationFeatures(readings, observedAt.getTime());
  if (features) await client.query("UPDATE separation_observations SET features=$2::jsonb WHERE id=$1", [saved.id, JSON.stringify(features)]);
  const model = features && features.marginMeters > 0 && range.rangeState === "within-range" ? predict("early-separation", features) : null;
  const prediction = model ? { ...trendPrediction(features, now), source: "model", probability: model.value,
    state: model.value >= 0.75 ? "risk" : model.value <= 0.4 ? "stable" : "uncertain", modelVersion: model.version }
    : range.rangeState === "within-range" ? trendPrediction(features, now)
      : { state: "unavailable", source: "movement-trend", reason: "Member is already outside the radius." };
  const streak = prediction.state === "risk" ? link.earlyRiskStreak + 1 : 0;
  const active = prediction.state === "risk" && link.earlyWarningActive;
  const notify = streak >= 2 && !active && (!link.earlyWarningSentAt || now - new Date(link.earlyWarningSentAt).getTime() >= 300_000);
  await client.query(`UPDATE connections SET separation_prediction=$2::jsonb,early_risk_streak=$3,
    early_warning_active=$4,early_warning_sent_at=CASE WHEN $5 THEN clock_timestamp() ELSE early_warning_sent_at END WHERE id=$1`,
  [link.id, JSON.stringify(prediction), streak, active || notify, notify]);
  const notification = notify ? await insertNotification(client, { deviceId: link.hostId, relatedDeviceId: link.memberId,
    connectionId: link.id, kind: "early-separation", title: `${link.memberName} may leave the group radius`,
    body: `${link.memberName} is moving away and may cross the ${range.rangeMeters / 1000} km radius within the next minute. Check on them. This is an early ${model ? "model prediction" : "movement forecast"}.`,
    eventKey: `${link.id}:early-separation:${observedAt.toISOString()}` }) : null;
  return { notification, hostId: link.hostId, memberId: link.memberId, connectionId: link.id, prediction };
}

function currentPrediction(value, now = Date.now()) {
  return value && Number.isFinite(Date.parse(value.expiresAt)) && Date.parse(value.expiresAt) >= now ? value : null;
}

module.exports = { recordSeparation, currentPrediction };
