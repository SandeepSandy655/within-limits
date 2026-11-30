import test from "node:test";
import assert from "node:assert/strict";
import { adminErrorMessage } from "../src/adminFeedback.js";

test("invalid credentials show one useful message without disclosing whether the account exists", () => {
  const messages = ["auth/invalid-credential", "auth/wrong-password", "auth/user-not-found"]
    .map(code => adminErrorMessage({ code, message: `Firebase: internal detail (${code})` }));
  assert.equal(new Set(messages).size, 1);
  assert.match(messages[0], /reset your password/);
  assert.doesNotMatch(messages[0], /Firebase|auth\//);
});

test("unknown provider failures and malformed codes never render a provider trace or prototype value", () => {
  const fallback = "Try again later.";
  for (const error of [{ code: "auth/internal-error", message: "Provider trace" }, { code: "constructor" }, { code: "__proto__" }, { code: 42 }, null]) {
    assert.equal(adminErrorMessage(error, fallback), fallback);
  }
});

test("network and timeouts give recovery steps distinct from an incorrect password", () => {
  assert.match(adminErrorMessage(new TypeError("Failed to fetch")), /backend is running/);
  assert.match(adminErrorMessage({ name: "TimeoutError" }), /too long/);
  assert.match(adminErrorMessage({ code: "auth/network-request-failed" }), /internet connection/);
  assert.match(adminErrorMessage({ code: "auth/too-many-requests" }), /Wait/);
});

test("backend access and session messages remain useful to the administrator", () => {
  assert.equal(adminErrorMessage(new Error("This account does not have admin access.")), "This account does not have admin access.");
  assert.match(adminErrorMessage({ code: "auth/user-token-expired" }), /Log out and log in/);
});
