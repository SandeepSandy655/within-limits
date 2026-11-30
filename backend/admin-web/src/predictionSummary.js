export function bleForecast(monitor, now = Date.now()) {
  const prediction = monitor?.blePrediction;
  const observed = Date.parse(monitor?.observedAt || ""), received = Date.parse(monitor?.receivedAt || "");
  if (!monitor?.online || !monitor.assignmentFresh || monitor.revokedAt || !["near", "far"].includes(monitor.status)
    || !Number.isFinite(observed) || !Number.isFinite(received) || now - observed < 0 || now - observed > 15000
    || now - received < 0 || now - received > 30000 || !Number.isFinite(Date.parse(prediction?.expiresAt || ""))
    || Date.parse(prediction.expiresAt) < now) return null;
  if (prediction.state === "uncertain") return "BLE estimate: uncertain";
  if (!["near", "far"].includes(prediction.state) || !Number.isFinite(prediction.confidence) || prediction.confidence < 0.75 || prediction.confidence > 1) return null;
  return `BLE estimate: ${prediction.state}`;
}

export function arrivalForecast(prediction, now = Date.now()) {
  if (!prediction?.nextCheckpoint) return null;
  if (prediction.state === "needs-data") return `Next: ${prediction.nextCheckpoint} · arrival estimate needs recorded trips`;
  if (prediction.state !== "ready" || !Number.isFinite(Date.parse(prediction.expiresAt || "")) || Date.parse(prediction.expiresAt) < now) return null;
  if (prediction.overdue) return `Next: ${prediction.nextCheckpoint} · taking longer than estimated; awaiting a scan`;
  if (![prediction.lowerSeconds, prediction.upperSeconds].every(value => Number.isFinite(value) && value >= 0)) return null;
  const elapsed = Math.max(0, (now - Date.parse(prediction.predictedAt)) / 1000);
  if (!Number.isFinite(elapsed)) return null;
  const lower = Math.max(0, Math.floor((prediction.lowerSeconds - elapsed) / 60));
  const upper = Math.max(1, Math.ceil((prediction.upperSeconds - elapsed) / 60));
  return `Next: ${prediction.nextCheckpoint} · about ${lower === upper ? upper : `${lower}–${upper}`} min (${prediction.source === "model" ? "model estimate" : "recorded trips"})`;
}
