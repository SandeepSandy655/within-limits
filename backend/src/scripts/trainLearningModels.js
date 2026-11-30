const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { parseArgs } = require("node:util");

const root = path.resolve(__dirname, "../..");
let local = {};
try { local = JSON.parse(fs.readFileSync(path.join(root, ".private/ml-runtime.json"), "utf8")); }
catch { /* A standard Python installation or ML_PYTHON also works. */ }

try {
  const { values } = parseArgs({ options: { data: { type: "string" }, output: { type: "string" },
    examples: { type: "string" }, simulation: { type: "boolean", default: false } } });
  if (!values.data || !values.output) throw new Error("Use --data <exported JSON> --output models/<kind>.json.");
  const packages = path.join(root, ".ml-runtime");
  const destination = path.resolve(values.output), simulationRoot = path.join(root, ".private/ml-simulation/models");
  if (values.simulation && !destination.startsWith(simulationRoot + path.sep)) throw new Error("Write simulation models under .private/ml-simulation/models.");
  const python = process.env.ML_PYTHON || (local.python && fs.existsSync(local.python) ? local.python : "python");
  const result = spawnSync(python, [path.join(root, "ml/train.py"),
    "--data", path.resolve(values.data), "--output", destination, ...(values.simulation ? ["--simulation"] : []),
    ...(values.examples ? ["--examples", path.resolve(values.examples)] : [])], {
    stdio: "inherit", windowsHide: true,
    env: { ...process.env, ...(fs.existsSync(packages) ? { PYTHONPATH: [packages, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter) } : {}) },
  });
  if (result.error) throw new Error("Python could not start. Install Python and ml/requirements.txt, or set ML_PYTHON to your Python executable.");
  process.exitCode = result.status ?? 1;
} catch (error) { console.error(`Training not started: ${error.message}`); process.exitCode = 2; }
