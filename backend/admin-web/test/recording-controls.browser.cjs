const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdir } = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const base = process.env.TEST_ADMIN_URL || "http://127.0.0.1:5173/admin/test/preview.html";

test("predictions and real-device recordings stay inside existing group and route controls", async () => {
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = []; page.on("pageerror", error => errors.push(error.message));
  async function capture(name) {
    if (!process.env.TEST_SCREENSHOTS) return;
    await mkdir(process.env.TEST_SCREENSHOTS, { recursive: true });
    await page.screenshot({ path: path.join(process.env.TEST_SCREENSHOTS, `${name}.png`), fullPage: true });
  }
  async function chooseView(name) {
    await page.getByRole("button", { name: "Open dashboard menu", exact: true }).click();
    const menu = page.getByRole("dialog", { name: "Dashboard menu", exact: true });
    await menu.waitFor();
    assert.equal(await menu.getByRole("link").count(), 4);
    assert.equal(await menu.getByRole("link", { name: "Data & predictions", exact: true }).count(), 0);
    await menu.getByRole("link", { name, exact: true }).click();
  }
  try {
    await page.goto(`${base}?recordings#tracked-groups`);
    await page.getByRole("button", { name: /Morning explorers/ }).click();
    await page.getByText("BLE estimate: near", { exact: true }).waitFor();
    await page.getByText(/Next: Library walk · about/).waitFor();
    assert.equal(await page.getByRole("heading", { name: "Data & predictions", exact: true }).count(), 0);
    await capture("inline-predictions-desktop");
    await page.getByRole("button", { name: "Link devices", exact: true }).click();
    await page.getByText("Record a BLE signal test", { exact: true }).click();
    const start = page.getByRole("button", { name: "Start recording", exact: true });
    await start.waitFor();
    assert.equal(await start.isDisabled(), true);
    await page.getByRole("combobox", { name: "Observed position", exact: true }).selectOption("far");
    await page.getByLabel("Test notes (optional)", { exact: true }).fill("Synthetic UI fixture only");
    await page.getByLabel("This is a real device test or journey.", { exact: true }).check();
    await start.click();
    await page.getByText("Recording started. Stop when this test or journey is finished.", { exact: true }).waitFor();
    const calls = await page.evaluate(() => window.__recordingCalls);
    assert.equal(calls[0].body.kind, "ble-proximity"); assert.equal(calls[0].body.label, "far");
    assert.equal(calls[0].body.monitorId, "fixture-board"); assert.equal(calls[0].body.realData, true);
    const stop = page.getByRole("button", { name: "Stop recording", exact: true });
    await stop.scrollIntoViewIfNeeded();
    await capture("ble-recording-desktop");
    await page.setViewportSize({ width: 390, height: 844 });
    await stop.scrollIntoViewIfNeeded();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.equal(await page.locator(".group-dialog-body").evaluate(element => element.scrollWidth > element.clientWidth), false);
    await capture("ble-recording-mobile");
    await stop.click();
    await page.getByText("Recording finished. Its usable measurements can now be exported for training.", { exact: true }).waitFor();
    assert.equal(await start.isDisabled(), true);
    await page.getByRole("button", { name: "Close details", exact: true }).click();
    await chooseView("Routes & checkpoints");
    await page.getByText("Record a checkpoint journey", { exact: true }).click();
    await page.getByLabel("This is a real device test or journey.", { exact: true }).check();
    await start.click();
    await page.getByText("Recording started. Stop when this test or journey is finished.", { exact: true }).waitFor();
    const last = (await page.evaluate(() => window.__recordingCalls)).at(-1).body;
    assert.equal(last.kind, "checkpoint-arrival"); assert.equal("monitorId" in last, false); assert.equal("label" in last, false);
    await stop.click();
    await page.getByText("Recording finished. Its usable measurements can now be exported for training.", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await capture("journey-recording-mobile");
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
