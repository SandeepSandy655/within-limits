const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { datasets, examples, seed } = require("../../ml/scenarios");
const { predictSimulation } = require("../services/learningModels");

const root = path.resolve(__dirname, "../..");
const directory = path.join(root, ".private/ml-simulation");

function saveJson(file, value) {
  const temporary = file + "." + process.pid + ".tmp";
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n");
  fs.renameSync(temporary, file);
}

function main() {
  fs.mkdirSync(directory, { recursive: true });
  const illustrative = examples();
  const summary = { dataOrigin: "simulated-scenarios", seed, models: [] };
  for (const dataset of datasets()) {
    const { kind } = dataset;
    const source = path.join(directory, kind + ".json");
    const modelPath = path.join(directory, "models", kind + ".json");
    const examplePath = path.join(directory, kind + "-examples.json");
    fs.writeFileSync(source, JSON.stringify(dataset));
    fs.writeFileSync(examplePath, JSON.stringify({ ...dataset, samples: illustrative[kind].map(item => item.row) }));
    const run = spawnSync(process.execPath, [path.join(__dirname, "trainLearningModels.js"),
      "--data", source, "--output", modelPath, "--simulation", "--examples", examplePath], { encoding: "utf8" });
    if (run.error) throw run.error;
    if (run.stderr) process.stderr.write(run.stderr);
    const result = run.stdout.trim() && JSON.parse(run.stdout);
    if (result?.state !== "baseline-selected" && (run.status !== 0 || result?.state !== "simulation-ready")) {
      throw new Error(`Training did not finish for ${kind}.`);
    }
    const artifact = run.status === 0 ? JSON.parse(fs.readFileSync(modelPath, "utf8")) : null;
    const metrics = kind === "checkpoint-arrival" ? Object.values(result.metrics)[0] : result.metrics;
    const scenarios = illustrative[kind].map(({ title, row }, index) => {
      const prediction = artifact ? predictSimulation(kind, artifact, row.features, row.scope, row.segment)?.value : result.exampleScores[index];
      if (!Number.isFinite(prediction)) throw new Error(`Missing example prediction for ${title}.`);
      return { title, features: row.features, expected: row.label, prediction, baseline: row.baseline };
    });
    summary.models.push({ kind, state: result.state, samples: dataset.samples.length, metrics, scenarios });
    console.log(kind, result.state, JSON.stringify(metrics));
  }
  saveJson(path.join(root, "ml/simulation-report.json"), summary);
  console.log("Evaluation saved to ml/simulation-report.json.");
}

try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
