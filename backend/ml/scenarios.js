// All distances, radio readings and journeys in this module are synthetic.
const { FEATURE_NAMES, bleFeatures, separationFeatures, separationOutcome, trendPrediction,
  arrivalFeatures } = require("../src/services/learningFeatures");

const seed = 26112026;
const kinds = Object.keys(FEATURE_NAMES);
const route = ["College entrance", "Main block", "Library junction", "College exit"];
const scope = "simulated-campus:1";
const start = Date.UTC(2026, 0, 5, 3, 30); // 09:00 India time
const stamp = ms => new Date(ms).toISOString();

function randomSource(initial) {
  let state = initial >>> 0;
  const unit = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state + 0.5) / 4294967296;
  };
  return {
    unit, between: (min, max) => min + (max - min) * unit(),
    normal: () => Math.sqrt(-2 * Math.log(unit())) * Math.cos(2 * Math.PI * unit()),
  };
}

function beaconSession(rng, index) {
  const label = index % 2 ? "far" : "near";
  const distance = label === "near" ? rng.between(0.3, 0.9) : rng.between(1.6, 6);
  const blocked = rng.unit() < 0.32;
  const oneMeter = -59 + 2.5 * rng.normal();
  const exponent = rng.between(2, 3.3);
  const dropout = index % 7 === 0;
  const reports = [], samples = [];
  let filtered, fade = 0, near = 0, far = 0, state = "waiting", armed = false, lastSeen = 0;
  for (let seconds = 0; seconds <= 200; seconds++) {
    // Arm next to the receiver, then move to an independently labelled position.
    if (seconds % 2 === 0 && !(dropout && seconds >= 95 && seconds <= 135) && rng.unit() > 0.09) {
      const meters = seconds < 32 ? 0.35 : distance;
      fade = 0.7 * fade + 2.2 * rng.normal();
      const raw = oneMeter - 10 * exponent * Math.log10(meters) + fade - (blocked && seconds >= 32 ? 8 : 0);
      filtered = filtered == null ? raw : 0.75 * filtered + 0.25 * raw;
      lastSeen = seconds;
      near = filtered >= -64 ? near + 1 : 0;
      far = filtered <= -70 ? far + 1 : 0;
      if (near >= 3) { armed = true; state = "near"; }
      if (armed && far >= 4) state = "far";
    }
    if (armed && seconds - lastSeen >= 30) { state = "lost"; filtered = undefined; near = far = 0; }
    if (seconds % 5 !== 0) continue;
    const at = start + seconds * 1000;
    reports.push({ observedAt: stamp(at), receivedAt: stamp(at + rng.between(30, 500)),
      state, rssi: ["near", "far"].includes(state) ? Math.round(filtered) : null });
    const features = bleFeatures(reports, at);
    if (seconds >= 65 && features) samples.push({ recordingId: `sim-beacon-${index}`, features, label, baseline: state });
  }
  return samples;
}

function walkSession(rng, index) {
  const rangeMeters = (1 + index % 5) * 1000;
  const profile = index % 4; // steady outward, stay together, turn back, outward after a pause
  const speed = rng.between(0.8, 1.9);
  const accuracy = rng.between(6, 21);
  let distance = rangeMeters - rng.between(95, 175), noise = 0;
  const readings = [], samples = [];
  for (let seconds = 0; seconds <= 280; seconds += 5) {
    const velocity = [speed, 0.12 * Math.sin(seconds / 24),
      seconds < 70 ? speed : -speed * 0.65, seconds < 45 ? 0 : speed][profile];
    distance += velocity * 5;
    noise = 0.72 * noise + rng.normal() * accuracy * 0.12;
    if ((index % 9 === 0 && seconds >= 140 && seconds <= 170) || rng.unit() < 0.035) continue;
    readings.push({ observedAt: stamp(start + seconds * 1000), distanceMeters: distance + noise, rangeMeters,
      combinedAccuracy: accuracy + rng.between(0, 4) });
  }
  readings.forEach((row, i) => {
    const features = separationFeatures(readings.slice(0, i + 1), Date.parse(row.observedAt));
    if (!features || features.marginMeters <= 0) return;
    const label = separationOutcome(row, readings.slice(i + 1));
    if (label != null) samples.push({ recordingId: `sim-walk-${index}`, features, label,
      baseline: Number(trendPrediction(features, start).state === "risk") });
  });
  return samples;
}

function checkpointJourney(rng, index) {
  const lengths = [170, 255, 140]; // assumed walking distances in metres
  const pace = rng.between(0.82, 1.65);
  let at = start + index * 86400000 + (index % 3) * 2 * 3600000 + rng.between(0, 1200000);
  let previous = 0;
  return lengths.map((length, i) => {
    const features = arrivalFeatures(i + 1, route.length, previous, at);
    const queue = rng.between(2, 12) + (index % 3 === 1 ? 22 : 0) + (rng.unit() < 0.12 ? 18 : 0);
    const label = Math.round(length / pace + queue + rng.between(-5, 5));
    at += label * 1000;
    previous = label;
    return { recordingId: `sim-journey-${index}`, scope, segment: `${route[i]}>${route[i + 1]}`, features, label };
  });
}

function datasets(initial = seed) {
  const rng = randomSource(initial);
  const generators = [beaconSession, walkSession, checkpointJourney];
  const counts = [48, 72, 60];
  return kinds.map((kind, i) => ({
    schemaVersion: 1, dataOrigin: "simulated-scenarios", seed: initial, kind, featureNames: FEATURE_NAMES[kind],
    samples: Array.from({ length: counts[i] }, (_, session) => generators[i](rng, session)).flat(),
  }));
}

// Fresh illustrative inputs, separate from both fitting and holdout walks.
function examples() {
  const rng = randomSource(seed + 1);
  const near = beaconSession(rng, 200).at(-1), far = beaconSession(rng, 201).at(-1);
  const outward = walkSession(rng, 200).findLast(row => row.label === 1);
  const stable = walkSession(rng, 201).at(-1);
  const journey = checkpointJourney(rng, 200)[1];
  return {
    "ble-proximity": [{ title: "Tag beside the receiver", row: near }, { title: "Tag carried away", row: far }],
    "early-separation": [{ title: "Walking toward the boundary", row: outward }, { title: "Walking with the group", row: stable }],
    "checkpoint-arrival": [{ title: "Main block to Library junction", row: journey }],
  };
}

module.exports = { datasets, examples, seed };
