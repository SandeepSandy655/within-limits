const { randomUUID } = require("node:crypto");
const { pool, withTransaction } = require("../config/database");
const { InputError, id, text } = require("./trackingValidation");
const { FEATURE_NAMES, bleFeatures, arrivalFeatures, checkpointTimes, separationOutcome, arrivalEstimate } = require("./learningFeatures");
const { modelStatus, predict } = require("./learningModels");

async function ownedRoutes(admin) {
  return (await pool.query("SELECT id FROM monitoring_routes WHERE $1='super_admin' OR owner_uid=$2", [admin.role, admin.uid])).rows.map(row => row.id);
}

async function startRecording(body, admin) {
  if (!body || body.realData !== true || !["ble-proximity", "checkpoint-arrival"].includes(body.kind)) throw new InputError("Confirm that this recording uses real device measurements or a real journey.");
  const routeId = id(body.routeId, "Route ID"), notes = !body.notes ? "" : text(body.notes, "Recording notes", 160);
  if (body.kind === "ble-proximity" && !["near", "far"].includes(body.label)) throw new InputError("Choose the independently observed near/far label.");
  try {
    return await withTransaction(async client => {
      const route = (await client.query(`SELECT * FROM monitoring_routes WHERE id=$1 AND archived_at IS NULL
        AND ($2='super_admin' OR owner_uid=$3) FOR UPDATE`, [routeId, admin.role, admin.uid])).rows[0];
      if (!route) throw new InputError("Route not found.", 404);
      const checkpoints = (await client.query("SELECT id,name,position,latitude,longitude FROM checkpoints WHERE route_id=$1 ORDER BY position,id", [routeId])).rows;
      let monitorId = null;
      if (body.kind === "ble-proximity") {
        monitorId = text(body.monitorId, "Monitor ID");
        const monitor = await client.query("SELECT id FROM proximity_monitors WHERE id=$1 AND route_id=$2 AND revoked_at IS NULL FOR UPDATE", [monitorId, routeId]);
        if (!monitor.rowCount) throw new InputError("Choose an enabled BLE monitor on this route.", 404);
      }
      const recording = (await client.query(`INSERT INTO learning_recordings
        (id,kind,route_id,route_revision,checkpoints,monitor_id,label,notes,created_by_uid)
        VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9) RETURNING id,started_at AS "startedAt"`,
      [randomUUID(), body.kind, routeId, route.revision, JSON.stringify(checkpoints), monitorId, body.kind === "ble-proximity" ? body.label : null, notes, admin.uid])).rows[0];
      return { success: true, recording };
    });
  } catch (error) {
    if (error.code === "23505") throw new InputError("Stop the current recording before starting another one.", 409);
    throw error;
  }
}

async function stopRecording(recordingId, admin) {
  recordingId = id(recordingId, "Recording ID");
  const result = await pool.query(`UPDATE learning_recordings s SET ended_at=COALESCE(ended_at,clock_timestamp())
    FROM monitoring_routes r WHERE s.id=$1 AND r.id=s.route_id AND ($2='super_admin' OR r.owner_uid=$3)
    RETURNING s.id,s.ended_at AS "endedAt"`, [recordingId, admin.role, admin.uid]);
  if (!result.rowCount) throw new InputError("Recording not found.", 404);
  return { success: true, recording: result.rows[0] };
}

async function learningStatus(admin) {
  const routeIds = await ownedRoutes(admin);
  const recordings = (await pool.query(`SELECT s.id,s.kind,s.route_id AS "routeId",s.monitor_id AS "monitorId",s.label,s.notes,
    s.started_at AS "startedAt",s.ended_at AS "endedAt",
    (SELECT COUNT(*)::int FROM proximity_reports p WHERE p.monitor_id=s.monitor_id
      AND p.observed_at>=s.started_at AND p.received_at>=s.started_at
      AND p.observed_at<=COALESCE(s.ended_at,clock_timestamp()) AND p.received_at<=COALESCE(s.ended_at,clock_timestamp())) AS "reportCount",
    (SELECT COUNT(*)::int FROM tracking_members m JOIN tracked_groups g ON g.id=m.group_id
      WHERE g.route_id=s.route_id AND m.trip_started_at>=s.started_at AND m.exited_at<=COALESCE(s.ended_at,clock_timestamp())) AS "tripCount"
    FROM learning_recordings s WHERE s.route_id=ANY($1::uuid[]) ORDER BY (s.ended_at IS NULL) DESC,s.started_at DESC LIMIT 100`, [routeIds])).rows;
  const gps = (await pool.query(`SELECT COUNT(*)::int AS samples,COUNT(DISTINCT o.recording_id)::int AS walks
    FROM separation_observations o WHERE ($1='super_admin' OR o.owner_uid=$2) AND o.features IS NOT NULL`, [admin.role, admin.uid])).rows[0];
  return { success: true, models: modelStatus(), recordings, gps };
}

async function recordingStatus(admin, routeId, kind) {
  if (!["ble-proximity", "checkpoint-arrival"].includes(kind)) throw new InputError("Choose a recording type.");
  const { rows } = await pool.query(`SELECT DISTINCT ON (s.monitor_id, (s.ended_at IS NULL))
    s.id, s.route_id AS "routeId", s.kind, s.monitor_id AS "monitorId", s.label,
    s.started_at AS "startedAt", s.ended_at AS "endedAt"
    FROM learning_recordings s JOIN monitoring_routes r ON r.id=s.route_id
    WHERE s.route_id=$1 AND s.kind=$2 AND r.archived_at IS NULL AND (r.owner_uid=$3 OR $4='super_admin')
    ORDER BY s.monitor_id, (s.ended_at IS NULL), s.started_at DESC, s.id`, [id(routeId, "Route ID"), kind, admin.uid, admin.role]);
  return { success: true, recordings: rows };
}

async function bleSamples(routeIds) {
  const rows = (await pool.query(`SELECT s.id AS "recordingId",s.label,p.state,p.rssi,p.observed_at AS "observedAt",p.received_at AS "receivedAt"
    FROM learning_recordings s JOIN proximity_reports p ON p.monitor_id=s.monitor_id
    AND p.observed_at>=s.started_at AND p.received_at>=s.started_at AND p.observed_at<=s.ended_at AND p.received_at<=s.ended_at
    WHERE s.kind='ble-proximity' AND s.ended_at IS NOT NULL AND s.route_id=ANY($1::uuid[])
    ORDER BY s.id,p.observed_at,p.id LIMIT 100001`, [routeIds])).rows;
  if (rows.length > 100000) throw new InputError("Export fewer recordings at a time.", 422);
  const samples = [], windows = new Map();
  for (const row of rows) {
    const window = windows.get(row.recordingId) || [];
    window.push(row);
    while (window.length && row.observedAt - window[0].observedAt > 30_000) window.shift();
    windows.set(row.recordingId, window);
    const features = bleFeatures(window, row.observedAt.getTime());
    if (features) samples.push({ features, label: row.label, recordingId: row.recordingId, baseline: row.state });
  }
  return samples;
}

async function arrivalSamples(routeIds, limit = 100000, strict = true) {
  if (!routeIds.length) return [];
  const rows = (await pool.query(`SELECT s.id AS "recordingId",s.route_id AS "routeId",s.route_revision AS revision,s.checkpoints,
    m.id AS "memberId",p.checkpoint_id AS "checkpointId",p.observed_at AS "observedAt"
    FROM learning_recordings s JOIN tracked_groups g ON g.route_id=s.route_id
    JOIN tracking_members m ON m.group_id=g.id AND m.trip_started_at>=s.started_at
      AND m.exited_at<=COALESCE(s.ended_at,clock_timestamp())
    JOIN checkpoint_reports p ON p.member_id=m.id AND p.observed_at>=m.trip_started_at AND p.observed_at<=m.exited_at
    WHERE s.kind='checkpoint-arrival' AND s.ended_at IS NOT NULL AND s.route_id=ANY($1::uuid[])
    ORDER BY m.exited_at DESC,s.id,m.id,p.observed_at,p.id LIMIT $2`, [routeIds, limit + 1])).rows;
  if (strict && rows.length > limit) throw new InputError("Export fewer route recordings at a time.", 422);
  const trips = new Map();
  for (const row of rows.slice(0, limit)) {
    const key = `${row.recordingId}:${row.memberId}`;
    if (!trips.has(key)) trips.set(key, { ...row, reports: [] });
    trips.get(key).reports.push(row);
  }
  const samples = [];
  for (const trip of trips.values()) {
    const times = checkpointTimes(trip.checkpoints, trip.reports);
    if (times.length !== trip.checkpoints.length) continue;
    let previous = 0;
    for (let index = 1; index < times.length; index++) {
      const seconds = (Date.parse(times[index].observedAt) - Date.parse(times[index - 1].observedAt)) / 1000;
      // Bench switches and implausibly long gaps do not represent journey targets.
      if (seconds < 10 || seconds > 14400) break;
      samples.push({ features: arrivalFeatures(index, times.length, previous, times[index - 1].observedAt), label: seconds,
        recordingId: trip.recordingId, scope: `${trip.routeId}:${trip.revision}`,
        segment: `${times[index - 1].checkpointId}>${times[index].checkpointId}` });
      previous = seconds;
    }
  }
  return samples;
}

async function earlySamples() {
  const rows = (await pool.query(`SELECT recording_id AS "recordingId",observed_at AS "observedAt",range_meters AS "rangeMeters",
    distance_meters AS "distanceMeters",combined_accuracy AS "combinedAccuracy",features
    FROM separation_observations ORDER BY recording_id,observed_at LIMIT 100001`)).rows;
  if (rows.length > 100000) throw new InputError("Export fewer GPS walks at a time.", 422);
  const sessions = new Map();
  for (const row of rows) {
    if (!sessions.has(row.recordingId)) sessions.set(row.recordingId, []);
    sessions.get(row.recordingId).push(row);
  }
  const samples = [];
  for (const session of sessions.values()) {
    for (let index = 0; index < session.length; index++) {
      const row = session[index];
      if (!row.features || row.features.marginMeters <= 0) continue;
      const future = [];
      for (let next = index + 1; next < session.length && session[next].observedAt - row.observedAt <= 60_000; next++) future.push(session[next]);
      const label = separationOutcome(row, future);
      if (label !== null) samples.push({ features: row.features, label, recordingId: row.recordingId,
        baseline: row.features.outwardSpeed >= 0.3 && row.features.outwardSpeed * 60 > row.features.marginMeters + row.features.combinedAccuracy ? 1 : 0 });
    }
  }
  return samples;
}

async function exportDataset(kind) {
  if (!FEATURE_NAMES[kind]) throw new InputError("Choose ble-proximity, early-separation or checkpoint-arrival.");
  const routeIds = (await pool.query("SELECT id FROM monitoring_routes")).rows.map(row => row.id);
  const samples = kind === "ble-proximity" ? await bleSamples(routeIds) : kind === "checkpoint-arrival" ? await arrivalSamples(routeIds) : await earlySamples();
  return { schemaVersion: 1, dataOrigin: "device-recordings", kind, featureNames: FEATURE_NAMES[kind], exportedAt: new Date().toISOString(), samples };
}

async function arrivalPredictions(routes, groups, now = Date.now()) {
  if (!groups.length) return groups;
  const routesById = new Map(routes.map(route => [route.id, route]));
  const memberIds = groups.flatMap(group => group.members.map(member => member.id));
  const reports = (await pool.query(`SELECT p.member_id AS "memberId",p.checkpoint_id AS "checkpointId",p.observed_at AS "observedAt"
    FROM checkpoint_reports p JOIN tracking_members m ON m.id=p.member_id
    WHERE p.member_id=ANY($1::uuid[]) AND (m.trip_started_at IS NULL OR p.observed_at>=m.trip_started_at)
    ORDER BY p.observed_at,p.id`, [memberIds])).rows;
  const reportsByMember = Map.groupBy(reports, row => row.memberId);
  const activeRoutes = [...new Set(groups.filter(group => group.members.some(member => reportsByMember.has(member.id))).map(group => group.routeId))];
  const samples = await arrivalSamples(activeRoutes, 10000, false);
  const segments = Map.groupBy(samples, sample => `${sample.scope}/${sample.segment}`);
  return groups.map(group => {
    const route = routesById.get(group.routeId);
    if (!route) return group;
    return { ...group, members: group.members.map(member => {
      const times = checkpointTimes(route.checkpoints, reportsByMember.get(member.id) || []);
      const next = route.checkpoints[times.length];
      if (!times.length || !next) return { ...member, arrivalPrediction: null };
      const departure = times.at(-1).observedAt, scope = `${route.id}:${route.revision}`, segment = `${times.at(-1).checkpointId}>${next.id}`;
      const previous = times.length > 1 ? (Date.parse(departure) - Date.parse(times.at(-2).observedAt)) / 1000 : 0;
      const features = arrivalFeatures(times.length, route.checkpoints.length, previous, departure);
      const model = predict("checkpoint-arrival", features, scope, segment);
      const history = (segments.get(`${scope}/${segment}`) || []).map(sample => sample.label);
      const estimate = arrivalEstimate(departure, model, history, now);
      return { ...member, arrivalPrediction: estimate ? { ...estimate, nextCheckpoint: next.name, nextCheckpointId: next.id }
        : { state: "needs-data", nextCheckpoint: next.name, reason: "Record real trips on this route to estimate arrivals." } };
    }) };
  });
}

module.exports = { startRecording, stopRecording, recordingStatus, learningStatus, exportDataset, arrivalPredictions };
