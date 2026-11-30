import test from "node:test";
import assert from "node:assert/strict";
import { monitoringGroups } from "../src/groupOverview.js";

const now = Date.parse("2026-11-22T06:30:00Z");
const makeGroup = (id, status = "active") => ({ id, routeId: "route", name: id, status, members: [{ id: `${id}-member` }] });
const makeMonitor = (group, extra = {}) => ({
  id: `${group.id}-board`, routeId: group.routeId, groupId: group.id, memberId: group.members[0].id,
  status: "near", online: true, assignmentFresh: true,
  observedAt: new Date(now).toISOString(), receivedAt: new Date(now).toISOString(), ...extra,
});

test("confirmed alerts and checkpoint updates are shown first without changing source groups", () => {
  const normal = makeGroup("normal"), urgent = makeGroup("urgent"), checkpoint = makeGroup("checkpoint", "attention");
  const groups = Object.freeze([normal, checkpoint, urgent]);
  const overview = monitoringGroups(groups, [makeMonitor(normal), makeMonitor(urgent, { status: "lost", proximityAlert: true })], now);
  assert.deepEqual(overview.map(item => item.group.id), ["urgent", "checkpoint", "normal"]);
  assert.equal(overview[0].label, "1 member needs a check");
  assert.equal(overview[1].label, "Checkpoint update needed");
  assert.equal(overview.filter(item => item.needsAttention).length, 2);
  assert.deepEqual(groups.map(group => group.id), ["normal", "checkpoint", "urgent"]);
});

test("a brief separation is visible but does not enter the attention filter", () => {
  const group = makeGroup("brief");
  const [overview] = monitoringGroups([group], [makeMonitor(group, { status: "far", proximityAlert: false })], now);
  assert.equal(overview.label, "Monitoring separation");
  assert.equal(overview.needsAttention, false);
  assert.equal(overview.tone, "watching");
});

test("offline, old and future reports cannot display a confirmed alert or everyone-in-range badge", () => {
  const group = makeGroup("uncertain");
  for (const extra of [
    { online: false },
    { observedAt: new Date(now - 31000).toISOString() },
    { receivedAt: new Date(now - 31000).toISOString() },
    { observedAt: new Date(now + 1000).toISOString() },
    { receivedAt: new Date(now + 1000).toISOString() },
    { assignmentFresh: false },
    { revokedAt: new Date(now).toISOString() },
  ]) {
    for (const status of ["near", "far"]) {
      const [overview] = monitoringGroups([group], [makeMonitor(group, { status, proximityAlert: true, ...extra })], now);
      assert.equal(overview.needsAttention, false);
      assert.equal(overview.tone, "neutral");
      assert.equal(overview.label, "Proximity unconfirmed");
    }
  }
});

test("foreign assignments do not confirm a group and waiting groups keep an actionable status", () => {
  const group = makeGroup("waiting", "waiting");
  const [overview] = monitoringGroups([group], [makeMonitor(group, { groupId: "other" })], now);
  assert.equal(overview.label, "Awaiting first scan");
  assert.equal(overview.needsAttention, false);
  assert.deepEqual(monitoringGroups([], [], now), []);
});
