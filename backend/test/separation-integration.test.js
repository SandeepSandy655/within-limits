const test = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const { Pool } = require("pg");

test("early warnings confirm movement twice, rate-limit notifications and preserve completed training walks", { skip: !process.env.TEST_DATABASE_URL }, async t => {
  const schema = `separation_test_${randomBytes(8).toString("hex")}`, setup = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const url = new URL(process.env.TEST_DATABASE_URL); url.searchParams.set("options", `-c search_path=${schema}`); process.env.DATABASE_URL = url.toString();
  process.env.ML_MODEL_DIRECTORY = path.join(os.tmpdir(), `within-limits-no-model-${randomBytes(8).toString("hex")}`);
  const db = require("../src/config/database"), separation = require("../src/services/separationService"), learning = require("../src/services/learningService");
  const { configureGroupRange } = require("../src/services/connectionService"), { registerPushToken } = require("../src/services/pushService");
  const base = Date.now()-120000;
  const notes = async () => (await db.pool.query("SELECT * FROM mobile_notifications WHERE kind='early-separation'")).rows;
  async function record(connectionId, seconds, distance, extra = {}) {
    const row = (await db.pool.query("SELECT * FROM connections WHERE id=$1",[connectionId])).rows[0];
    const observedAt = new Date(base+seconds*1000);
    const link = { id: row.id, hostId: row.receiver_id, memberId: row.requester_id, memberName: row.requester_id, ownerUid: "host-owner",
      earlyRiskStreak: row.early_risk_streak, earlyWarningActive: row.early_warning_active, earlyWarningSentAt: row.early_warning_sent_at,
      host: { locationUpdatedAt: observedAt, accuracy: 5 }, member: { locationUpdatedAt: observedAt, accuracy: 5 }, ...extra };
    return db.withTransaction(client => separation.recordSeparation(client,link,
      { rangeMeters: row.range_meters, distanceMeters: distance, rangeState: distance > row.range_meters ? "out-of-range" : "within-range" },observedAt.getTime()));
  }
  try {
    await setup.query(`CREATE SCHEMA ${schema}`); await db.connectDatabase();
    for (const device of ["host","moving","stable"]) await db.pool.query("INSERT INTO devices(id,device_id,owner_id,device_name) VALUES ($1,$1,$2,$1)",[device,`${device}-owner`]);
    await db.pool.query("INSERT INTO connections(id,requester_id,receiver_id,status,accepted_at) VALUES ('risk','moving','host','accepted',NOW()),('stable','stable','host','accepted',NOW())");
    await registerPushToken("host","ExpoPushToken[synthetic_walk_test_123456]");
    await t.test("a continuous outward trend gives a short-lived advisory before the actual crossing", async () => {
      for (const seconds of [0,10,20]) await record("risk",seconds,900+seconds*2);
      const first = await record("risk",30,960); assert.equal(first.prediction.state,"risk"); assert.equal((await notes()).length,0);
      const second = await record("risk",40,980); assert.equal(second.prediction.state,"risk"); assert.equal((await notes()).length,1);
      assert.equal(separation.currentPrediction(second.prediction,base+40000).state,"risk");
      assert.equal(separation.currentPrediction(second.prediction,base+71000),null);
      await record("risk",40,980); assert.equal((await notes()).length,1,"Repeating a GPS window cannot send another warning");
      assert.equal((await db.pool.query("SELECT 1 FROM mobile_push_jobs WHERE state='pending'")).rowCount,1);
      for (const seconds of [50,60,70,80,90,100]) await record("risk",seconds,900+seconds*2);
      assert.equal((await notes()).length,1);
      for (const seconds of [0,10,20,30,40,50,60,70,80,90,100]) await record("stable",seconds,100);
      const dataset = await learning.exportDataset("early-separation");
      assert.ok(dataset.samples.some(sample => sample.label === 1)); assert.ok(dataset.samples.some(sample => sample.label === 0));
      assert.ok(dataset.samples.every(sample => sample.features.marginMeters > 0));
    });
    await t.test("radius changes and uncertain GPS reset the prediction rather than reuse an old risk", async () => {
      await db.pool.query("UPDATE connections SET early_risk_streak=5,early_warning_active=TRUE,separation_prediction='{\"state\":\"risk\"}' WHERE id='risk'");
      await configureGroupRange("host",2000);
      const reset = (await db.pool.query("SELECT separation_prediction,early_risk_streak,early_warning_active FROM connections WHERE id='risk'")).rows[0];
      assert.equal(reset.separation_prediction,null); assert.equal(reset.early_risk_streak,0); assert.equal(reset.early_warning_active,false);
      const newWindow = await record("risk",110,1100); assert.equal(newWindow.prediction.state,"unavailable");
      await record("risk",120,1120,{ member: { locationUpdatedAt: new Date(base+120000), accuracy: 200 } });
      assert.equal((await db.pool.query("SELECT separation_prediction FROM connections WHERE id='risk'")).rows[0].separation_prediction,null);
      assert.equal((await notes()).length,1);
    });
    await t.test("completed relative-distance windows survive leaving the group and remain owner scoped", async () => {
      const owner = { uid: "host-owner", role: "group_admin" };
      const before = (await learning.learningStatus(owner)).gps;
      assert.ok(before.samples > 0); assert.equal(before.walks,2);
      await db.pool.query("DELETE FROM connections");
      const after = (await learning.learningStatus(owner)).gps; assert.deepEqual(after,before);
      assert.ok((await learning.exportDataset("early-separation")).samples.length > 0);
      assert.equal((await learning.learningStatus({ uid: "unrelated-owner", role: "group_admin" })).gps.samples,0);
      assert.equal((await db.pool.query("SELECT 1 FROM separation_observations WHERE connection_id IS NOT NULL")).rowCount,0);
    });
  } finally { await db.closeDatabase(); await setup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await setup.end(); }
});
