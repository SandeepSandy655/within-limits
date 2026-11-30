// Copy existing hotspot declarations privately; never print passwords or tokens.
const fs = require("node:fs");
const path = require("node:path");
const { networkInterfaces } = require("node:os");
const target = path.join(__dirname, "config.h");

async function updateAddress(address) {
  const url = new URL(address);
  const local = Object.values(networkInterfaces()).flat().some(entry => entry && !entry.internal && entry.family === "IPv4" && entry.address === url.hostname);
  if (!local || url.protocol !== "http:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Use the laptop's Wi-Fi IPv4 origin from npm run backend:address, including its port.");
  }
  const response = await fetch(new URL("/health", url), { signal: AbortSignal.timeout(5000) });
  const health = await response.json();
  if (!response.ok || !health.success || health.database !== "connected" || !health.capabilities?.includes("ble-proximity-classification")) {
    throw new Error("The selected address did not return a healthy Within Limits BLE backend.");
  }
  const source = fs.readFileSync(target, "utf8");
  const declaration = /^(static constexpr const char\* REPORT_URL\s*=\s*)"[^"\r\n]*";/m;
  if (!declaration.test(source)) throw new Error("Cannot find REPORT_URL in the existing BLE config.h.");
  const endpoint = new URL("/api/proximity/reports", url).href;
  const updated = source.replace(declaration, (_, prefix) => prefix + JSON.stringify(endpoint) + ";");
  if (updated !== source) {
    const tmp = target + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, updated, { flag: "wx", mode: 0o600 });
    try { fs.renameSync(tmp, target); } finally { fs.rmSync(tmp, { force: true }); }
  }
  console.log("BLE firmware endpoint verified:", endpoint);
}

function createConfig() {
  if (fs.existsSync(target)) throw new Error("config.h already exists; edit it locally to preserve your changes.");
  const source = fs.readFileSync(path.resolve(__dirname, "../rfid_wifi_checkpoint/config.h"), "utf8");
  const credential = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../backend/.private/ble-tag-1.json"), "utf8"));
  if (credential.endpoint !== "/api/proximity/reports" || credential.monitorId !== "ble-tag-1" || !/^[A-Za-z0-9_-]{32,300}$/.test(credential.token)) throw new Error("Invalid BLE monitor credential.");
  const declaration = (name) => {
    const match = source.match(new RegExp('^static constexpr const char\\* '+name+'\\s*=\\s*"(?:[^"\\\\\\r\\n]|\\\\.)*";','m'));
    if(!match) throw new Error(`Cannot read ${name} from the RFID configuration.`);
    return match[0];
  };
  const url = declaration("REPORT_URL").replace("/api/tracking/reports", "/api/proximity/reports");
  if(!url.includes("/api/proximity/reports")) throw new Error("RFID backend URL needs configuration.");
  fs.writeFileSync(target, ['#pragma once', '// Private local settings. Do not share this file.', declaration("WIFI_SSID"), declaration("WIFI_PASSWORD"), url, `static constexpr const char* REPORTER_TOKEN = ${JSON.stringify(credential.token)};`, ''].join('\n'), { flag: "wx" });
  console.log("BLE config.h created with the same phone hotspot and a separate BLE monitor token. No secrets printed.");
}

async function main() {
  const args = process.argv.slice(2);
  if (!args.length) return createConfig();
  if (args.length === 2 && args[0] === "--backend") return updateAddress(args[1]);
  throw new Error("Run without arguments to create config.h, or pass --backend http://LAPTOP_IP:5000 to update its address.");
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
