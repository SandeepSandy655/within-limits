import test from "node:test";
import assert from "node:assert/strict";
import { bleForecast, arrivalForecast } from "../src/predictionSummary.js";
const now = Date.parse("2026-11-17T12:00:00Z"), iso = offset => new Date(now + offset).toISOString();

test("BLE estimates expire with their evidence and cannot carry across board assignments", () => {
  const monitor = { online: true, assignmentFresh: true, status: "near", observedAt: iso(0), receivedAt: iso(0),
    blePrediction: { state: "near", confidence: 0.93, predictedAt: iso(0), expiresAt: iso(15000) } };
  assert.equal(bleForecast(monitor, now), "BLE estimate: near");
  for (const extra of [{ online: false }, { assignmentFresh: false }, { revokedAt: iso(0) }, { status: "lost" }, { observedAt: iso(-16000) }, { observedAt: iso(1) }]) assert.equal(bleForecast({ ...monitor, ...extra }, now), null);
  assert.equal(bleForecast(monitor, now + 16000), null);
  assert.equal(bleForecast({ ...monitor, blePrediction: { ...monitor.blePrediction, confidence: NaN } }, now), null);
});

test("arrival countdowns use elapsed time, never claim an overdue scan, and hide stale predictions", () => {
  const prediction = { state: "ready", source: "recorded-trips", nextCheckpoint: "Library", predictedAt: iso(0), expiresAt: iso(60000), lowerSeconds: 120, upperSeconds: 180 };
  assert.match(arrivalForecast(prediction, now), /2–3 min.*recorded trips/);
  assert.match(arrivalForecast(prediction, now + 30000), /1–3 min/);
  assert.match(arrivalForecast({ ...prediction, overdue: true }, now), /awaiting a scan/);
  assert.equal(arrivalForecast(prediction, now + 61000), null);
  assert.match(arrivalForecast({ state: "needs-data", nextCheckpoint: "Library" }, now), /needs recorded trips/);
});
