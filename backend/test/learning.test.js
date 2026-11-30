const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const features = require("../src/services/learningFeatures");
const models = require("../src/services/learningModels");
const { datasets, examples } = require("../ml/scenarios");
const at = Date.parse("2026-11-17T12:00:00Z");
const iso = seconds => new Date(at + seconds * 1000).toISOString();
const ble = (seconds, rssi = -55, state = "near") => ({ observedAt: iso(seconds), receivedAt: iso(seconds), rssi, state });
const gps = (seconds, distance = 900, extra = {}) => ({ observedAt: iso(seconds), distanceMeters: distance, rangeMeters: 1000, combinedAccuracy: 20, ...extra });

test("simulation uses labelled sessions, fresh examples and a separate inference path", () => {
  const fixtures = datasets();
  assert.deepEqual(datasets(), fixtures);
  const illustrative = examples();
  for (const dataset of fixtures) {
    assert.equal(dataset.dataOrigin, "simulated-scenarios");
    const groups = new Set(dataset.samples.map(row => row.recordingId));
    for (const { row } of illustrative[dataset.kind]) {
      assert.ok(!groups.has(row.recordingId));
      assert.ok(dataset.featureNames.every(key => Number.isFinite(row.features[key])));
    }
  }
  const artifact = { kind: "early-separation", schemaVersion: 1, validated: true, version: "simulation-test",
    trainedAt: new Date(0).toISOString(), featureNames: features.SEPARATION_FEATURES,
    dataOrigin: "simulated-scenarios", simulation: true, validationScope: "simulated-holdout",
    model: { type: "logistic", mean: Array(6).fill(0), scale: Array(6).fill(1), coefficients: Array(6).fill(0), intercept: 0 } };
  assert.throws(() => models.validateModel(artifact, artifact.kind));
  assert.equal(models.predictSimulation(artifact.kind, artifact, illustrative[artifact.kind][0].row.features).source, "simulation");
});

test("BLE classification needs a continuous fresh window and never revives a lost or delayed signal", () => {
  const rows = [0, 5, 10, 15, 20, 25].map((seconds, index) => ble(seconds, -50 - index * 2));
  const measured = features.bleFeatures(rows, at + 25000);
  assert.equal(measured.meanRssi, -55); assert.equal(measured.sampleCount, 6); assert.equal(measured.windowSeconds, 25);
  assert.ok(Math.abs(measured.rssiSlope + 0.4) < 1e-10);
  assert.equal(features.bleFeatures(rows.slice(0, 3), at + 10000), null);
  assert.equal(features.bleFeatures(rows, at + 41000), null);
  for (const state of ["waiting", "lost"]) assert.equal(features.bleFeatures([...rows, ble(26, null, state)], at + 26000), null);
  assert.equal(features.bleFeatures(rows.map(row => ({ ...row, receivedAt: iso(60) })), at + 25000), null);
  assert.equal(features.bleFeatures([0, 1, 24, 25].map(seconds => ble(seconds)), at + 25000), null);
  assert.equal(features.bleFeatures([...rows.slice(0, -1), ble(25, NaN)], at + 25000), null);
});

test("separation forecasts use relative movement, uncertainty and a complete GPS window", () => {
  const rows = [0, 10, 20, 30].map(seconds => gps(seconds, 880 + seconds * 2));
  const measured = features.separationFeatures(rows, at + 30000);
  assert.equal(measured.outwardSpeed, 2); assert.equal(measured.marginMeters, 60);
  const prediction = features.trendPrediction(measured, at + 30000);
  assert.equal(prediction.state, "risk"); assert.equal(prediction.secondsToBoundary, 30);
  assert.equal(Date.parse(prediction.expiresAt), at + 60000);
  assert.equal(features.trendPrediction({ ...measured, outwardSpeed: -2 }).state, "stable");
  assert.equal(features.trendPrediction({ ...measured, combinedAccuracy: 100 }).state, "stable");
  assert.equal(features.separationFeatures(rows.slice(0, 3), at + 30000), null);
  assert.equal(features.separationFeatures(rows, at + 46000), null);
  assert.equal(features.separationFeatures(rows.map(row => ({ ...row, combinedAccuracy: 101 })), at + 30000), null);
  assert.equal(features.separationFeatures(rows.map((row, index) => index === 3 ? { ...row, rangeMeters: 2000 } : row), at + 30000), null);
  assert.equal(features.separationFeatures([0, 10, 20, 30].map(seconds => gps(seconds, seconds * 25)), at + 30000), null);
});

test("training outcomes exclude missing horizons, ambiguous boundaries and implausible jumps", () => {
  const sample = gps(0);
  const future = [10, 20, 30, 40, 50, 60].map(seconds => gps(seconds, 900 + seconds * 3));
  assert.equal(features.separationOutcome(sample, future), 1);
  assert.equal(features.separationOutcome(sample, future.map(row => ({ ...row, distanceMeters: 900 }))), 0);
  assert.equal(features.separationOutcome(sample, future.map(row => ({ ...row, distanceMeters: 995 }))), null);
  assert.equal(features.separationOutcome(sample, future.slice(0, 3)), null, "A short horizon must not supply a negative label");
  assert.equal(features.separationOutcome(sample, future.filter((_, index) => index !== 1 && index !== 2)), null);
  assert.equal(features.separationOutcome(sample, future.map(row => ({ ...row, combinedAccuracy: null }))), null);
  assert.equal(features.separationOutcome(sample, future.map(row => ({ ...row, distanceMeters: 2000 }))), null);
  assert.equal(features.separationOutcome(sample, future.map(row => ({ ...row, rangeMeters: 2000 }))), null);
});

test("arrival estimates require recorded durations, preserve scan order and remain forecasts when overdue", () => {
  const checkpoints = ["entrance", "middle", "exit"].map(id => ({ id }));
  const report = (checkpointId, seconds) => ({ checkpointId, observedAt: iso(seconds) });
  assert.equal(features.checkpointTimes(checkpoints, [report("entrance", 0), report("exit", 20), report("middle", 30)]).length, 2);
  assert.equal(features.checkpointTimes(checkpoints, [report("exit", 40), report("entrance", 0), report("middle", 30)]).length, 3);
  assert.equal(features.arrivalFeatures(0, 3, 0, iso(0)), null);
  assert.equal(features.arrivalEstimate(iso(0), null, [120, 180], at), null);
  const recorded = features.arrivalEstimate(iso(0), null, [120, 180, 240], at + 30000);
  assert.equal(recorded.secondsRemaining, 150); assert.equal(recorded.lowerSeconds, 110); assert.equal(recorded.upperSeconds, 190);
  assert.equal(recorded.source, "recorded-trips");
  const model = { value: 180, errorSeconds: 30, version: "fixture" };
  assert.equal(features.arrivalEstimate(iso(0), model, [], at).source, "model");
  const overdue = features.arrivalEstimate(iso(0), model, [], at + 240000);
  assert.equal(overdue.overdue, true); assert.equal(overdue.secondsRemaining, 0); assert.equal(overdue.state, "ready");
  assert.equal(features.arrivalEstimate(iso(10), model, [], at), null);
});

test("portable forest inference matches float32 split semantics and rejects cyclic trees", () => {
  const tree = [{ feature: 0, threshold: 1.00000001, left: 1, right: 2 }, { feature: -1, value: [1, 0] }, { feature: -1, value: [0, 1] }];
  assert.equal(models.scoreForest({ trees: [tree] }, [1.00000002], true), 0);
  const artifact = { schemaVersion: 1, kind: "ble-proximity", dataOrigin: "device-recordings", validated: true,
    version: "fixture", trainedAt: iso(0), featureNames: features.BLE_FEATURES, classes: ["near", "far"], model: { type: "forest-classifier", trees: [tree] } };
  assert.equal(models.validateModel(artifact, "ble-proximity"), artifact);
  assert.throws(() => models.validateModel({ ...artifact, validated: false }, "ble-proximity"), /metadata/);
  assert.throws(() => models.validateModel({ ...artifact, featureNames: ["other"] }, "ble-proximity"), /metadata/);
  assert.throws(() => models.validateModel({ ...artifact, model: { type: "forest-classifier", trees: [[{ ...tree[0], left: 0 }, ...tree.slice(1)]] } }, "ble-proximity"), /split/);
});

test("missing or invalid model files fall back safely; route models never apply to a different revision or segment", () => {
  const prefix = path.join(os.tmpdir(), "within-limits-model-test-");
  const directory = fs.mkdtempSync(prefix), original = process.env.ML_MODEL_DIRECTORY;
  process.env.ML_MODEL_DIRECTORY = directory; models.clearModelCache();
  const file = path.join(directory, "checkpoint-arrival.json");
  try {
    assert.ok(models.modelStatus().every(model => model.state === "needs-training"));
    const artifact = { schemaVersion: 1, kind: "checkpoint-arrival", dataOrigin: "device-recordings", validated: true,
      version: "fixture", trainedAt: iso(0), featureNames: features.ARRIVAL_FEATURES,
      modelsByScope: { "route:1": { type: "forest-regressor", trees: [[{ feature: -1, value: 180 }]], errorSeconds: 30, segments: ["entrance>middle"] } } };
    fs.writeFileSync(file, JSON.stringify(artifact)); models.clearModelCache();
    const vector = features.arrivalFeatures(1, 3, 0, iso(0));
    assert.equal(models.predict("checkpoint-arrival", vector, "route:1", "entrance>middle").value, 180);
    assert.equal(models.predict("checkpoint-arrival", vector, "route:2", "entrance>middle"), null);
    assert.equal(models.predict("checkpoint-arrival", vector, "route:1", "middle>exit"), null);
    fs.writeFileSync(file, "{}"); models.clearModelCache();
    assert.equal(models.predict("checkpoint-arrival", vector, "route:1", "entrance>middle"), null);
    assert.equal(models.modelStatus().find(model => model.kind === "checkpoint-arrival").state, "invalid-model");
  } finally {
    if (original === undefined) delete process.env.ML_MODEL_DIRECTORY; else process.env.ML_MODEL_DIRECTORY = original;
    models.clearModelCache(); assert.ok(path.resolve(directory).startsWith(path.resolve(prefix)));
    fs.rmSync(file, { force: true }); fs.rmdirSync(directory);
  }
});
