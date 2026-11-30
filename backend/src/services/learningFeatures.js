const BLE_FEATURES = ["meanRssi", "stdRssi", "minRssi", "maxRssi", "rssiSlope", "sampleCount", "windowSeconds"];
const SEPARATION_FEATURES = ["distanceRatio", "marginMeters", "outwardSpeed", "distanceStd", "combinedAccuracy", "windowSeconds"];
const ARRIVAL_FEATURES = ["segmentPosition", "checkpointCount", "previousSegmentSeconds", "hourSin", "hourCos"];
const FEATURE_NAMES = { "ble-proximity": BLE_FEATURES, "early-separation": SEPARATION_FEATURES, "checkpoint-arrival": ARRIVAL_FEATURES };
const time = value => value instanceof Date ? value.getTime() : Date.parse(value);
const average = values => values.reduce((sum, value) => sum + value, 0) / values.length;
const deviation = values => Math.sqrt(average(values.map(value => (value - average(values)) ** 2)));

function slope(points) {
  const xs = points.map(point => (point.at - points[0].at) / 1000), ys = points.map(point => point.value);
  const xMean = average(xs), yMean = average(ys);
  const denominator = xs.reduce((sum, x) => sum + (x - xMean) ** 2, 0);
  return denominator ? xs.reduce((sum, x, index) => sum + (x - xMean) * (ys[index] - yMean), 0) / denominator : 0;
}

function continuous(points, minimumSpan, maximumGap) {
  return points.length >= 4 && points.at(-1).at - points[0].at >= minimumSpan
    && points.every((point, index) => !index || point.at - points[index - 1].at <= maximumGap);
}

function bleFeatures(readings, at = Date.now()) {
  const points = readings.map(row => ({ at: time(row.observedAt), received: time(row.receivedAt), value: row.rssi, state: row.state }))
    .filter(point => Number.isFinite(point.at) && point.at <= at && point.at >= at - 30_000).sort((a, b) => a.at - b.at);
  const last = points.at(-1);
  // Missing signal is explicit; dropping a lost report would resurrect an old near prediction.
  if (!last || !["near", "far"].includes(last.state) || at - last.at > 15_000
    || !points.every(point => ["near", "far"].includes(point.state) && Number.isFinite(point.value)
      && point.value >= -127 && point.value <= 20 && Number.isFinite(point.received) && Math.abs(point.received - point.at) <= 30_000)
    || !continuous(points, 10_000, 15_000)) return null;
  const values = points.map(point => point.value);
  return { meanRssi: average(values), stdRssi: deviation(values), minRssi: Math.min(...values), maxRssi: Math.max(...values),
    rssiSlope: slope(points), sampleCount: points.length, windowSeconds: (last.at - points[0].at) / 1000 };
}

function separationFeatures(observations, at = Date.now()) {
  const points = observations.map(row => ({ ...row, at: time(row.observedAt), value: row.distanceMeters }))
    .filter(point => point.at <= at && point.at >= at - 45_000).sort((a, b) => a.at - b.at);
  const last = points.at(-1);
  if (!last || at - last.at > 15_000 || !continuous(points, 20_000, 20_000)
    || !Number.isFinite(last.rangeMeters) || last.rangeMeters <= 0
    || !points.every(point => point.rangeMeters === last.rangeMeters && Number.isFinite(point.value) && point.value >= 0
      && Number.isFinite(point.combinedAccuracy) && point.combinedAccuracy >= 0 && point.combinedAccuracy <= 100)) return null;
  const outwardSpeed = slope(points);
  // Implausible GPS jumps do not produce predictions or become training examples.
  if (Math.abs(outwardSpeed) > 20) return null;
  return { distanceRatio: last.value / last.rangeMeters, marginMeters: last.rangeMeters - last.value,
    outwardSpeed, distanceStd: deviation(points.map(point => point.value)), combinedAccuracy: last.combinedAccuracy,
    windowSeconds: (last.at - points[0].at) / 1000 };
}

function arrivalFeatures(segmentPosition, checkpointCount, previousSegmentSeconds, departure) {
  const date = new Date(departure);
  if (!Number.isFinite(date.getTime()) || !Number.isFinite(previousSegmentSeconds) || previousSegmentSeconds < 0
    || !Number.isInteger(segmentPosition) || !Number.isInteger(checkpointCount) || segmentPosition < 1 || segmentPosition >= checkpointCount) return null;
  const hour = date.getUTCHours() + date.getUTCMinutes() / 60;
  return { segmentPosition, checkpointCount, previousSegmentSeconds, hourSin: Math.sin(2 * Math.PI * hour / 24), hourCos: Math.cos(2 * Math.PI * hour / 24) };
}

function checkpointTimes(checkpoints, reports) {
  const ordered = [...reports].sort((a, b) => time(a.observedAt) - time(b.observedAt));
  const result = [];
  let cursor = -Infinity;
  for (const checkpoint of checkpoints) {
    const report = ordered.find(row => row.checkpointId === checkpoint.id && time(row.observedAt) >= cursor);
    if (!report) break;
    cursor = time(report.observedAt);
    result.push({ checkpointId: checkpoint.id, observedAt: new Date(cursor).toISOString() });
  }
  return result;
}

function separationOutcome(sample, future) {
  const at = time(sample.observedAt), end = at + 60_000;
  const points = future.filter(row => time(row.observedAt) > at && time(row.observedAt) <= end).sort((a, b) => time(a.observedAt) - time(b.observedAt));
  // A complete, continuous horizon is required for both classes. Missing GPS is never a negative label.
  if (!Number.isFinite(at) || !Number.isFinite(sample.distanceMeters) || !Number.isFinite(sample.rangeMeters)
    || !points.length || time(points.at(-1).observedAt) < end - 5_000
    || points.some((row, index) => {
      const previous = index ? points[index - 1] : sample;
      const elapsed = (time(row.observedAt) - time(previous.observedAt)) / 1000;
      return row.rangeMeters !== sample.rangeMeters || !Number.isFinite(row.distanceMeters) || row.distanceMeters < 0
        || !Number.isFinite(row.combinedAccuracy) || row.combinedAccuracy < 0 || row.combinedAccuracy > 100
        || elapsed <= 0 || elapsed > 20 || Math.abs(row.distanceMeters - previous.distanceMeters) / elapsed > 20;
    })) return null;
  if (points.some(row => row.distanceMeters > row.rangeMeters + row.combinedAccuracy)) return 1;
  if (points.some(row => row.distanceMeters > row.rangeMeters - row.combinedAccuracy)) return null;
  return 0;
}

function trendPrediction(features, now = Date.now()) {
  if (!features || features.marginMeters <= 0) return { state: "unavailable", source: "movement-trend", reason: "Need a continuous, accurate GPS window." };
  const seconds = features.outwardSpeed > 0 ? features.marginMeters / features.outwardSpeed : null;
  const risk = features.outwardSpeed >= 0.3 && features.outwardSpeed * 60 > features.marginMeters + features.combinedAccuracy;
  return { state: risk ? "risk" : "stable", source: "movement-trend", probability: null,
    secondsToBoundary: seconds === null ? null : Math.round(seconds), horizonSeconds: 60,
    predictedAt: new Date(now).toISOString(), expiresAt: new Date(now + 30_000).toISOString() };
}

function arrivalEstimate(departure, model, history, now = Date.now()) {
  const departedAt = time(departure);
  const durations = history.filter(value => Number.isFinite(value) && value >= 10 && value <= 14400).sort((a, b) => a - b);
  const usableModel = model && Number.isFinite(model.value) && model.value >= 10 && model.value <= 14400
    && Number.isFinite(model.errorSeconds) && model.errorSeconds >= 0;
  if (!Number.isFinite(departedAt) || departedAt > now + 5000 || (!usableModel && durations.length < 3)) return null;
  const duration = usableModel ? model.value : durations[Math.floor(durations.length / 2)];
  const error = usableModel ? Math.max(30, model.errorSeconds) : Math.max(30, average(durations.map(value => Math.abs(value - duration))));
  const elapsed = Math.max(0, (now - departedAt) / 1000);
  return { state: "ready", source: usableModel ? "model" : "recorded-trips", estimatedAt: new Date(departedAt + duration * 1000).toISOString(),
    secondsRemaining: Math.max(0, Math.round(duration - elapsed)), lowerSeconds: Math.max(0, Math.round(duration - error - elapsed)),
    upperSeconds: Math.max(0, Math.round(duration + error - elapsed)), overdue: elapsed > duration + error,
    modelVersion: usableModel ? model.version : null, recordedTrips: durations.length,
    predictedAt: new Date(now).toISOString(), expiresAt: new Date(now + 60_000).toISOString() };
}

module.exports = { FEATURE_NAMES, BLE_FEATURES, SEPARATION_FEATURES, ARRIVAL_FEATURES, bleFeatures, separationFeatures,
  arrivalFeatures, checkpointTimes, separationOutcome, trendPrediction, arrivalEstimate, average };
