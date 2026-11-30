const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { Pool } = require("pg");

test("only the assigned leader can send SOS; the route admin receives and acknowledges one durable incident", { skip: !process.env.TEST_DATABASE_URL }, async t => {
  const setup = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const schema = "sos_test_" + randomBytes(8).toString("hex");
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.searchParams.set("options", `-c search_path=${schema}`);
  process.env.DATABASE_URL = url.toString();
  t.mock.method(require("../src/config/firebaseAdmin"), "getFirebaseAdminAuth", () => ({
    verifyIdToken: async token => ({ uid: token, email: token + "@example.test", email_verified: true,
      adminRole: ["owner", "other"].includes(token) ? "group_admin" : undefined }),
    getUserByEmail: async email => ({ uid: "leader", email }),
  }));
  const db = require("../src/config/database");
  const sos = require("../src/services/trailSos");
  const tracking = require("../src/services/trackingService");
  const owner = { uid: "owner", role: "group_admin" }, other = { uid: "other", role: "group_admin" };
  let server;
  try {
    await setup.query(`CREATE SCHEMA ${schema}`); await db.connectDatabase();
    const app = require("express")();
    app.use(require("express").json());
    app.use("/admin", require("../src/routes/adminRoutes"));
    app.use("/mobile", require("../src/routes/notificationRoutes"));
    server = app.listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
    const call = (path, uid, method = "GET", body) => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { "Content-Type": "application/json", ...(uid && { Authorization: "Bearer " + uid }) },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    assert.equal((await call("/admin/sos/inbox")).status, 401);
    assert.equal((await call("/admin/sos/inbox", "leader")).status, 403);
    const routeId = await tracking.saveRoute({ name: "Campus trail", region: "Campus", path: [[0, 0], [0, 1]],
      checkpoints: [{ name: "Gate", latitude: 0, longitude: 0 }, { name: "Library", latitude: 0, longitude: 1 }] }, null, owner);
    const groupId = await tracking.createGroup({ name: "Morning walk", routeId, leaderName: "Leader",
      members: [{ name: "Leader", tagId: "fixture-card" }] }, owner);
    const lookup = async email => ({ uid: "leader", email });
    await assert.rejects(sos.assignLeader(groupId, "lead@example.test", other, lookup), { status: 404 });
    assert.equal((await call(`/admin/groups/${groupId}/leader`, "owner", "PUT", { email: "lead@example.test" })).status, 200);
    await db.pool.query("INSERT INTO devices(id,device_id,owner_id) VALUES ('a','a','owner'),('b','b','other')");
    await db.pool.query("INSERT INTO mobile_push_tokens(device_id,token) VALUES ('a','fixture-push-a'),('b','fixture-push-b')");
    assert.equal((await sos.leaderGroups("leader"))[0].id, groupId);
    assert.deepEqual(await sos.leaderGroups("other"), []);
    await assert.rejects(sos.sendSos(groupId, randomUUID(), other.uid), { status: 403 });
    const snapshot = await (await call("/admin/sos/inbox", "owner")).json();
    const waiting = call("/admin/sos/inbox?cursor=" + snapshot.cursor, "owner").then(res => res.json());
    const key = randomUUID();
    const simultaneous = randomUUID();
    const sent = await Promise.all([key, key, simultaneous].map(async requestKey => {
      const response = await call(`/mobile/trail-groups/${groupId}/sos`, "leader", "POST", { requestKey });
      assert.equal(response.status, 200);
      return response.json();
    }));
    assert.equal(new Set(sent.map(item => item.alert.id)).size, 1);
    const delivered = await waiting;
    assert.equal(delivered.alerts[0].id, sent[0].alert.id);
    assert.notEqual(delivered.cursor, snapshot.cursor);
    assert.equal((await tracking.getOverview(owner)).sosAlerts.length, 1);
    assert.deepEqual((await tracking.getOverview(other)).sosAlerts, []);
    assert.deepEqual((await db.pool.query("SELECT device_id,kind FROM mobile_notifications")).rows, [{ device_id: "a", kind: "trail-sos" }]);
    assert.deepEqual((await db.pool.query("SELECT device_id FROM mobile_push_jobs")).rows, [{ device_id: "a" }]);
    const alertId = sent[0].alert.id;
    await assert.rejects(sos.acknowledge(alertId, other), { status: 404 });
    const awaitingAck = call("/admin/sos/inbox?cursor=" + delivered.cursor, "owner").then(res => res.json());
    assert.equal((await call(`/admin/sos/${alertId}/acknowledge`, "owner", "POST")).status, 200);
    assert.deepEqual((await awaitingAck).alerts, []);
    assert.ok((await sos.leaderGroups("leader"))[0].acknowledgedAt);
    assert.deepEqual(await sos.openAlerts(owner), []);
    assert.ok((await sos.sendSos(groupId, key, "leader")).alert.acknowledgedAt);
    const next = await sos.sendSos(groupId, randomUUID(), "leader");
    assert.notEqual(next.alert.id, alertId);
    assert.equal((await sos.sendSos(groupId, simultaneous, "leader")).alert.id, alertId);
    await sos.assignLeader(groupId, null, owner, lookup);
    await assert.rejects(sos.sendSos(groupId, randomUUID(), "leader"), { status: 403 });
    await db.pool.query("DELETE FROM tracking_members WHERE group_id=$1", [groupId]);
    await db.pool.query("DELETE FROM tracked_groups WHERE id=$1", [groupId]);
    assert.equal((await sos.openAlerts(owner))[0].id, next.alert.id);
  } finally {
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    await db.closeDatabase(); await setup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await setup.end();
  }
});
