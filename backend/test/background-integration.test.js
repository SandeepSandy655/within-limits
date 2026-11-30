const test = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { Pool } = require("pg");

test("background GPS uses scoped revocable credentials, keeps offline phones visible and rejects stale uploads", { skip: !process.env.TEST_DATABASE_URL }, async t => {
  const schema = `background_test_${randomBytes(8).toString("hex")}`, setup = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const url = new URL(process.env.TEST_DATABASE_URL); url.searchParams.set("options", `-c search_path=${schema}`); process.env.DATABASE_URL = url.toString();
  const db = require("../src/config/database"), background = require("../src/services/backgroundTrackingService"), devices = require("../src/services/deviceService"), push = require("../src/services/pushService");
  const firebase = require("../src/config/firebaseAdmin");
  firebase.getFirebaseAdminAuth = () => ({ verifyIdToken: async token => {
    if (token !== "foreground-member") throw Object.assign(new Error("Invalid identity token"), { code: "auth/invalid-id-token" });
    return { uid: "member-owner", email: "fixture@example.test", email_verified: true, exp: Math.floor(Date.now()/1000)+3600 };
  } });
  let server, token;
  const due = () => db.pool.query("UPDATE background_location_sessions SET last_uploaded_at=NOW()-INTERVAL '6 seconds'");
  const historyCount = async () => Number((await db.pool.query("SELECT COUNT(*) FROM locations WHERE device_id='member'")).rows[0].count);
  try {
    await setup.query(`CREATE SCHEMA ${schema}`); await db.connectDatabase();
    for (const device of ["host","member","stranger"]) await db.pool.query(`INSERT INTO devices(id,device_id,owner_id,device_name,status,sharing_enabled)
      VALUES ($1,$1,$2,$1,$3,TRUE)`, [device, `${device}-owner`, device === "host" ? "online" : "offline"]);
    await db.pool.query("INSERT INTO connections(id,requester_id,receiver_id,status,accepted_at) VALUES ('pair','member','host','accepted',NOW())");
    await db.pool.query("UPDATE devices SET location=$1::jsonb,location_accuracy=5,location_updated_at=clock_timestamp() WHERE device_id='host'", [JSON.stringify({ type: "Point", coordinates: [0,0] })]);
    await push.registerPushToken("host", "ExpoPushToken[synthetic_test_1234567890]");
    const express = require("express"), app = express(); app.use(express.json()); app.use("/api/devices", require("../src/routes/deviceRoutes"));
    app.use("/api/connections", require("../src/routes/connectionRoutes"));
    app.use((error,req,res,next) => res.status(error.status || 500).json({ success: false, message: error.message }));
    server = app.listen(0,"127.0.0.1"); await new Promise(resolve => server.once("listening",resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const send = (path, body, credential=token) => fetch(`${base}/api/devices${path}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${credential}` }, body: JSON.stringify(body) });
    const body = () => ({ deviceId: "member", latitude: 0.02, longitude: 0, accuracy: 5, speed: 1, heading: 0, timestamp: new Date(Date.now()-1000).toISOString() });
    await t.test("only an owning foreground identity can start a grouped sharing session", async () => {
      await assert.rejects(background.startBackgroundSession("member","host-owner"), { status: 403 });
      await assert.rejects(background.startBackgroundSession("stranger","stranger-owner"), { status: 409 });
      const started = await send("/background/start", { deviceId: "member" }, "foreground-member"); assert.equal(started.status,200);
      const data = await started.json(); token = data.token; assert.match(token,/^WLBG\.[A-Za-z0-9_-]{43}$/);
      const saved = (await db.pool.query("SELECT token_hash FROM background_location_sessions WHERE device_id='member'")).rows[0];
      assert.notEqual(saved.token_hash,token); assert.equal(saved.token_hash.length,64);
      assert.equal((await fetch(`${base}/api/connections/device/member`, { headers: { Authorization: `Bearer ${token}` } })).status,401);
    });
    await t.test("screen-lock GPS stays available outside the radius without claiming a socket is online", async () => {
      const uploaded = body(); assert.equal((await send("/background-location",uploaded)).status,200);
      const member = (await devices.getConnectedDevices("host"))[0];
      assert.equal(member.status,"offline"); assert.equal(member.backgroundTracking,true); assert.equal(member.rangeState,"out-of-range"); assert.ok(member.location);
      assert.equal(await historyCount(),1);
      const jobs = (await db.pool.query("SELECT payload FROM mobile_push_jobs")).rows;
      assert.equal(jobs.length,1); assert.equal(jobs[0].payload.data.kind,"out-of-range");
      const throttled = await send("/background-location",body()); assert.equal((await throttled.json()).throttled,true);
      await due(); await send("/background-location",uploaded); assert.equal(await historyCount(),1,"The same fix cannot be appended twice");
      await due(); assert.equal((await send("/background-location",{ ...body(), timestamp: new Date(Date.now()-31000).toISOString() })).status,400);
      assert.equal(await historyCount(),1); assert.equal((await send("/background-location",{ ...body(), deviceId: "host" })).status,401);
    });
    await t.test("renewal invalidates the old token and an old stop cannot revoke the new owner session", async () => {
      const old = token; token = (await background.startBackgroundSession("member","member-owner")).token;
      assert.equal((await send("/background-location",body(),old)).status,401);
      await background.revokeBackgroundToken(old,"member");
      assert.equal((await db.pool.query("SELECT background_tracking FROM devices WHERE device_id='member'")).rows[0].background_tracking,true);
      assert.equal((await send("/background-location",body())).status,200);
      await assert.rejects(background.stopBackgroundSession("member","host-owner"), { status: 403 });
    });
    await t.test("leaving a group, disabling sharing and expiring a session prevent further GPS persistence", async () => {
      await db.pool.query("DELETE FROM connections WHERE id='pair'");
      const before = await historyCount(); assert.equal((await send("/background-location",body())).status,410); assert.equal(await historyCount(),before);
      await db.pool.query("INSERT INTO connections(id,requester_id,receiver_id,status,accepted_at) VALUES ('new-pair','member','host','accepted',NOW())");
      await devices.setLocationSharing("member",false); assert.equal((await send("/background-location",body())).status,401);
      await devices.setLocationSharing("member",true); token = (await background.startBackgroundSession("member","member-owner")).token;
      await db.pool.query("UPDATE background_location_sessions SET expires_at=NOW()-INTERVAL '1 second' WHERE device_id='member'");
      assert.equal((await send("/background-location",body())).status,401); assert.equal(await historyCount(),before);
      await background.stopBackgroundSession("member","member-owner"); assert.equal((await db.pool.query("SELECT 1 FROM background_location_sessions")).rowCount,0);
    });
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await db.closeDatabase(); await setup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await setup.end();
  }
});
