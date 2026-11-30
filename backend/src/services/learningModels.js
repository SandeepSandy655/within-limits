const fs = require("node:fs");
const path = require("node:path");
const { FEATURE_NAMES } = require("./learningFeatures");
const cache = new Map();
const finiteArray = (value, length) => Array.isArray(value) && value.length === length && value.every(Number.isFinite);

function validateForest(model, featureCount, classifier) {
  if (!Array.isArray(model.trees) || !model.trees.length || model.trees.length > 128) throw new Error("Invalid forest.");
  for (const tree of model.trees) {
    if (!Array.isArray(tree) || !tree.length || tree.length > 8191) throw new Error("Invalid tree.");
    tree.forEach((node, index) => {
      if (node.feature === -1) {
        if (classifier ? !finiteArray(node.value, 2) || node.value.some(value => value < 0) || node.value.reduce((a, b) => a + b, 0) <= 0 : !Number.isFinite(node.value)) throw new Error("Invalid leaf.");
      } else if (!Number.isInteger(node.feature) || node.feature < 0 || node.feature >= featureCount || !Number.isFinite(node.threshold)
        || !Number.isInteger(node.left) || !Number.isInteger(node.right) || node.left <= index || node.right <= index || node.left >= tree.length || node.right >= tree.length) throw new Error("Invalid split.");
    });
  }
}

function validateModel(artifact, kind, simulationOnly = false) {
  const names = FEATURE_NAMES[kind];
  if (!names || !artifact || typeof artifact !== "object" || artifact.schemaVersion !== 1 || artifact.kind !== kind || artifact.validated !== true
    || JSON.stringify(artifact.featureNames) !== JSON.stringify(names) || !Number.isFinite(Date.parse(artifact.trainedAt))
    || typeof artifact.version !== "string" || !artifact.version.length
    || artifact.dataOrigin !== (simulationOnly ? "simulated-scenarios" : "device-recordings")
    || (simulationOnly && (artifact.simulation !== true || artifact.validationScope !== "simulated-holdout"))) throw new Error("Invalid model metadata.");
  if (kind === "early-separation") {
    const model = artifact.model;
    if (model?.type !== "logistic" || !finiteArray(model.coefficients, names.length) || !finiteArray(model.mean, names.length)
      || !finiteArray(model.scale, names.length) || model.scale.some(value => value <= 0) || !Number.isFinite(model.intercept)) throw new Error("Invalid logistic model.");
  } else if (kind === "ble-proximity") {
    if (artifact.model?.type !== "forest-classifier" || JSON.stringify(artifact.classes) !== '["near","far"]') throw new Error("Invalid BLE model.");
    validateForest(artifact.model, names.length, true);
  } else {
    if (!artifact.modelsByScope || typeof artifact.modelsByScope !== "object" || !Object.keys(artifact.modelsByScope).length) throw new Error("No route models.");
    for (const model of Object.values(artifact.modelsByScope)) {
      if (!model || model.type !== "forest-regressor" || !Number.isFinite(model.errorSeconds) || model.errorSeconds < 0
        || !Array.isArray(model.segments) || !model.segments.length || model.segments.some(segment => typeof segment !== "string" || !segment.includes(">"))) throw new Error("Invalid arrival model.");
      validateForest(model, names.length, false);
    }
  }
  return artifact;
}

function readModel(kind) {
  const directory = process.env.ML_MODEL_DIRECTORY || path.resolve(__dirname, "../../models");
  const key = `${directory}:${kind}`, previous = cache.get(key), now = Date.now();
  if (previous && now - previous.checkedAt < 5000) return previous;
  let entry;
  try {
    const file = path.join(directory, `${kind}.json`);
    const stat = fs.statSync(file);
    if (stat.size > 20 * 1024 * 1024) throw new Error("Model is too large.");
    const signature = [stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join(":");
    if (previous?.signature === signature) {
      previous.checkedAt = now;
      return previous;
    }
    const artifact = validateModel(JSON.parse(fs.readFileSync(file, "utf8")), kind);
    entry = { state: "ready", artifact, signature, checkedAt: now };
  } catch (error) {
    entry = { state: error.code === "ENOENT" ? "needs-training" : "invalid-model", checkedAt: now };
  }
  cache.set(key, entry);
  return entry;
}

function scoreForest(model, vector, classifier) {
  // scikit-learn casts forest inputs to float32 before comparing split thresholds.
  const inputs = vector.map(Math.fround);
  const predictions = model.trees.map(tree => {
    let index = 0;
    while (tree[index].feature !== -1) {
      const node = tree[index];
      index = inputs[node.feature] <= node.threshold ? node.left : node.right;
    }
    const value = tree[index].value;
    return classifier ? value[1] / (value[0] + value[1]) : value;
  });
  return predictions.reduce((sum, value) => sum + value, 0) / predictions.length;
}

function predict(kind, features, scope, segment) {
  const loaded = readModel(kind);
  if (loaded.state !== "ready") return null;
  return predictArtifact(loaded.artifact, features, scope, segment);
}

function predictArtifact(artifact, features, scope, segment) {
  const kind = artifact.kind, vector = artifact.featureNames.map(name => features?.[name]);
  if (!vector.every(Number.isFinite)) return null;
  let value, errorSeconds;
  if (kind === "early-separation") {
    const model = artifact.model;
    const logit = model.intercept + vector.reduce((sum, value, index) => sum + model.coefficients[index] * (value - model.mean[index]) / model.scale[index], 0);
    value = 1 / (1 + Math.exp(-Math.max(-700, Math.min(700, logit))));
  } else {
    const model = kind === "ble-proximity" ? artifact.model : artifact.modelsByScope[scope];
    if (!model || (kind === "checkpoint-arrival" && !model.segments.includes(segment))) return null;
    value = scoreForest(model, vector, kind === "ble-proximity");
    errorSeconds = model.errorSeconds;
  }
  return { value, errorSeconds, version: artifact.version, trainedAt: artifact.trainedAt,
    source: artifact.dataOrigin === "simulated-scenarios" ? "simulation" : "model" };
}

// Explicit offline inference for demo fixtures. The live loader always requires device recordings.
function predictSimulation(kind, artifact, features, scope, segment) {
  return predictArtifact(validateModel(artifact, kind, true), features, scope, segment);
}

function modelStatus() {
  return Object.keys(FEATURE_NAMES).map(kind => {
    const loaded = readModel(kind), artifact = loaded.artifact;
    return { kind, state: loaded.state, trainedAt: artifact?.trainedAt || null, version: artifact?.version || null,
      sampleCount: artifact?.sampleCount || 0, metrics: artifact?.metrics || null,
      scopes: kind === "checkpoint-arrival" && artifact ? Object.keys(artifact.modelsByScope) : [] };
  });
}

module.exports = { predict, predictSimulation, modelStatus, validateModel, scoreForest,
  modelReady: kind => readModel(kind).state === "ready", clearModelCache: () => cache.clear() };
