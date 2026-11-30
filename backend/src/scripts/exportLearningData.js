const path = require("node:path");
const fs = require("node:fs");
const { parseArgs } = require("node:util");
require("dotenv").config({ path: path.resolve(__dirname, "../../../.env"), quiet: true });
require("dotenv").config({ path: path.resolve(__dirname, "../../.env"), quiet: true });
if (!process.env.DATABASE_URL && process.env.POSTGRES_PASSWORD) {
  const url = new URL("postgresql://127.0.0.1:5433");
  url.username = process.env.POSTGRES_USER || "within_limits_app";
  url.password = process.env.POSTGRES_PASSWORD;
  url.pathname = process.env.POSTGRES_DB || "within_limits";
  process.env.DATABASE_URL = url.toString();
}
const { exportDataset } = require("../services/learningService");
const { closeDatabase } = require("../config/database");

async function main() {
  const { values } = parseArgs({ options: { kind: { type: "string" }, output: { type: "string" } } });
  const dataset = await exportDataset(values.kind);
  const output = path.resolve(values.output || path.join(__dirname, "../../.private/ml-data", `${values.kind}.json`));
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(dataset), { encoding: "utf8", mode: 0o600 });
  console.log(JSON.stringify({ kind: dataset.kind, samples: dataset.samples.length, recordings: new Set(dataset.samples.map(row => row.recordingId)).size, output }));
}
main().catch(error => { console.error(`Could not export recordings: ${error.message.replace(/postgres(?:ql)?:\/\/[^\s]+/g, "[database]")}`); process.exitCode = 1; }).finally(closeDatabase);
