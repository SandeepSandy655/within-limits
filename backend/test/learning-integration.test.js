const test = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Pool } = require("pg");

test("device recordings isolate owners, preserve independent BLE labels and learn arrivals from completed journeys", { skip: !process.env.TEST_DATABASE_URL }, async t => {
  const schema = `learning_test_${randomBytes(8).toString("hex")}`, setup = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const url = new URL(process.env.TEST_DATABASE_URL); url.searchParams.set("options", `-c search_path=${schema}`); process.env.DATABASE_URL = url.toString();
  const prefix = path.join(os.tmpdir(), "within-limits-learning-test-"), directory = fs.mkdtempSync(prefix);
  process.env.ML_MODEL_DIRECTORY = directory;
  const db = require("../src/config/database"), learning = require("../src/services/learningService"), tracking = require("../src/services/trackingService");
  const models = require("../src/services/learningModels"), proximity = require("../src/services/proximityService"), { FEATURE_NAMES } = require("../src/services/learningFeatures");
  const admin = { uid: "recording-owner", role: "group_admin" }, other = { uid: "other-owner", role: "group_admin" };
  const routeBody = { name: "Recorded walk", region: "Test", path: [[12.97,77.59],[12.971,77.591],[12.972,77.592]],
    checkpoints: [0,1,2].map(position => ({ id: randomUUID(), name: ["Entrance","Middle","Exit"][position], latitude: 12.97 + position * 0.001, longitude: 77.59 + position * 0.001 })) };
  let server;
  try {
    await setup.query(`CREATE SCHEMA ${schema}`); await db.connectDatabase();
    const routeId = await tracking.saveRoute(routeBody, null, admin);
    await db.pool.query("INSERT INTO proximity_monitors(id,route_id,name,token_hash) VALUES ('board',$1,'Test BLE monitor',$2)", [routeId, randomBytes(32).toString("hex")]);
    const liveGroup = await tracking.createGroup({ routeId, name: "Current trip", leaderName: "Leader", members: [{ name: "Current member", tagId: "live-tag" }] }, admin);
    const liveMember = (await db.pool.query("SELECT id FROM tracking_members WHERE group_id=$1", [liveGroup])).rows[0].id;
    for (let index = 0; index < 3; index++) await db.pool.query("INSERT INTO checkpoint_reporters(id,checkpoint_id,token_hash) VALUES ($1,$2,$3)", [`reader-${index}`, routeBody.checkpoints[index].id, randomBytes(32).toString("hex")]);
    const input = { kind: "ble-proximity", routeId, monitorId: "board", label: "near", realData: true };
    let recording;
    await t.test("recordings require a real-data confirmation and an owned enabled monitor", async () => {
      await assert.rejects(learning.startRecording({ ...input, realData: false }, admin), { status: 400 });
      await assert.rejects(learning.startRecording(input, other), { status: 404 });
      await assert.rejects(learning.startRecording({ ...input, monitorId: "unknown" }, admin), { status: 404 });
      recording = (await learning.startRecording(input, admin)).recording;
      await assert.rejects(learning.startRecording({ ...input, label: "far" }, admin), { status: 409 });
      await assert.rejects(tracking.saveRoute({ ...routeBody, revision: 1 }, routeId, admin), { status: 409 });
      assert.equal((await learning.learningStatus(other)).recordings.length, 0);
      assert.deepEqual((await learning.recordingStatus(other, routeId, input.kind)).recordings, []);
      assert.equal((await learning.recordingStatus(admin, routeId, input.kind)).recordings[0].id, recording.id);
      await assert.rejects(learning.stopRecording(recording.id, other), { status: 404 });
      const first = await learning.stopRecording(recording.id, admin), second = await learning.stopRecording(recording.id, admin);
      assert.equal(new Date(first.recording.endedAt).getTime(), new Date(second.recording.endedAt).getTime());
      const express = require("express"), app = express(); app.use("/api/admin/learning", require("../src/routes/learningRoutes"));
      server = app.listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
      assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/api/admin/learning`)).status, 401);
    });
    await t.test("BLE windows keep the physical label and exclude reports outside the recording", async () => {
      const start = new Date(Date.now() - 30000), end = new Date(start.getTime() + 26000);
      await db.pool.query("UPDATE learning_recordings SET started_at=$2,ended_at=$3 WHERE id=$1", [recording.id, start, end]);
      await db.pool.query("UPDATE proximity_monitors SET member_id=$1,assigned_at=$2::timestamptz,created_at=$2::timestamptz-INTERVAL '1 second' WHERE id='board'", [liveMember, start]);
      for (let index = 0; index < 6; index++) {
        const observedAt = new Date(start.getTime() + index * 5000);
        // Firmware says far while the independently recorded physical label is near.
        await db.pool.query(`INSERT INTO proximity_reports(monitor_id,event_id,tag_id,state,rssi,buzzer_enabled,observed_at,received_at)
          VALUES ('board',$1,'WL-112233445566','far',-85,FALSE,$2,$2)`, [`window-${index}`, observedAt]);
      }
      for (const [event, observed] of [["before",new Date(start.getTime()-1)],["after",new Date(end.getTime()+1)]]) await db.pool.query(`INSERT INTO proximity_reports(monitor_id,event_id,tag_id,state,rssi,buzzer_enabled,observed_at,received_at)
        VALUES ('board',$1,'WL-112233445566','near',-45,FALSE,$2,$2)`, [event, observed]);
      const dataset = await learning.exportDataset("ble-proximity");
      assert.equal(dataset.samples.length, 3); assert.ok(dataset.samples.every(sample => sample.label === "near" && sample.baseline === "far"));
      assert.equal((await learning.exportDataset("checkpoint-arrival")).samples.length, 0);
      const artifact = { schemaVersion: 1, kind: "ble-proximity", featureNames: FEATURE_NAMES["ble-proximity"], dataOrigin: "device-recordings", validated: true,
        version: "synthetic-test-only", trainedAt: new Date().toISOString(), classes: ["near","far"], model: { type: "forest-classifier", trees: [[{ feature: -1, value: [0.05,0.95] }]] } };
      fs.writeFileSync(path.join(directory,"ble-proximity.json"), JSON.stringify(artifact)); models.clearModelCache();
      assert.equal((await proximity.getProximityOverview([routeId]))[0].blePrediction.state, "far");
      await db.pool.query(`INSERT INTO proximity_reports(monitor_id,event_id,tag_id,state,rssi,buzzer_enabled,observed_at)
        VALUES ('board','lost','WL-112233445566','lost',NULL,FALSE,clock_timestamp())`);
      assert.equal((await proximity.getProximityOverview([routeId]))[0].blePrediction.state, "unavailable");
    });
    await tracking.saveRoute({ ...routeBody, revision: 1 }, routeId, admin);
    async function seedJourney(index, durations) {
      const saved = (await learning.startRecording({ kind: "checkpoint-arrival", routeId, realData: true }, admin)).recording;
      const start = new Date(Date.now() - 1800000 + index * 500000), tripStart = new Date(start.getTime() + 1000);
      const ended = new Date(tripStart.getTime() + durations.reduce((sum,value) => sum+value,0)*1000);
      const group = await tracking.createGroup({ routeId, name: `Fixture trip ${index}`, leaderName: "Leader", members: [{ name: `Walker ${index}`, tagId: `walk-${index}` }] }, admin);
      const member = (await db.pool.query("SELECT id FROM tracking_members WHERE group_id=$1", [group])).rows[0].id;
      await db.pool.query("UPDATE tracking_members SET active=FALSE,trip_started_at=$2,exited_at=$3 WHERE id=$1", [member, tripStart, ended]);
      await db.pool.query("UPDATE tracked_groups SET completed_at=$2,created_at=$3 WHERE id=$1", [group, ended, start]);
      await db.pool.query("UPDATE learning_recordings SET started_at=$2,ended_at=$3 WHERE id=$1", [saved.id, start, new Date(ended.getTime()+1000)]);
      let elapsed = 0;
      for (let cp = 0; cp < 3; cp++) {
        if (cp) elapsed += durations[cp-1];
        await db.pool.query(`INSERT INTO checkpoint_reports(reporter_id,event_id,route_id,checkpoint_id,group_id,member_id,observed_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7)`, [`reader-${cp}`, `fixture-${index}-${cp}`, routeId, routeBody.checkpoints[cp].id, group, member, new Date(tripStart.getTime()+elapsed*1000)]);
      }
    }
    await t.test("arrival learning uses completed recorded trips and rejects rapid bench scans", async () => {
      for (let index = 0; index < 3; index++) await seedJourney(index, [180,240]);
      await seedJourney(3, [2,2]);
      const dataset = await learning.exportDataset("checkpoint-arrival");
      assert.equal(dataset.samples.length, 6); assert.ok(dataset.samples.every(sample => sample.scope === `${routeId}:2`));
      assert.deepEqual([...new Set(dataset.samples.map(sample => sample.label))].sort((a,b) => a-b), [180,240]);
      const departure = new Date(Date.now()-20000);
      await db.pool.query("UPDATE tracking_members SET trip_started_at=$2 WHERE id=$1", [liveMember, departure]);
      await db.pool.query(`INSERT INTO checkpoint_reports(reporter_id,event_id,route_id,checkpoint_id,group_id,member_id,observed_at)
        VALUES ('reader-0','live-entrance',$1,$2,$3,$4,$5)`, [routeId, routeBody.checkpoints[0].id, liveGroup, liveMember, departure]);
      const member = (await tracking.getOverview(admin)).groups.find(group => group.id === liveGroup).members[0];
      assert.equal(member.arrivalPrediction.source, "recorded-trips"); assert.equal(member.arrivalPrediction.nextCheckpoint, "Middle");
      assert.equal(Date.parse(member.arrivalPrediction.estimatedAt), departure.getTime()+180000);
      await tracking.saveRoute({ ...routeBody, revision: 2 }, routeId, admin);
      const updated = (await tracking.getOverview(admin)).groups.find(group => group.id === liveGroup).members[0];
      assert.equal(updated.arrivalPrediction.state, "needs-data", "Route revision changes cannot reuse old journey timing");
    });
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await db.closeDatabase(); await setup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await setup.end();
    assert.ok(path.resolve(directory).startsWith(path.resolve(prefix)));
    fs.rmSync(path.join(directory,"ble-proximity.json"), { force: true }); fs.rmdirSync(directory);
  }
});
