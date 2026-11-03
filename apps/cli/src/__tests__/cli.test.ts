/**
 * Automated Test Suite for Tandem CLI: Native Keyring & WebAuthn Loopback Flow
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { NativeKeyring, type StoredToken } from "../keyring.js";
import { runLoopbackAuth } from "../auth-loopback.js";

test("native keyring persists, retrieves, and deletes token", async () => {
  const sampleCreds: StoredToken = {
    token: "tandem_pat_test_0123456789abcdef",
    userId: "usr_lead_orchestrator",
    displayName: "Lead Runtime Lead",
    workspaceId: "ws_tandem_core",
    workspaceSlug: "tandem",
    deviceId: NativeKeyring.getDeviceId(),
    issuedAt: Date.now(),
  };

  await NativeKeyring.saveCredentials(sampleCreds);
  const loaded = await NativeKeyring.getCredentials();
  assert.ok(loaded);
  assert.equal(loaded.token, sampleCreds.token);
  assert.equal(loaded.userId, sampleCreds.userId);
  assert.equal(loaded.workspaceSlug, "tandem");

  await NativeKeyring.deleteCredentials();
  const deleted = await NativeKeyring.getCredentials();
  assert.equal(deleted, null);
});

test("loopback auth server verifies CSRF state and captures issued token", async () => {
  let boundPort = 0;
  let boundState = "";

  const authPromise = runLoopbackAuth({
    openBrowser: false,
    timeoutMs: 5000,
    onListening: (port, state) => {
      boundPort = port;
      boundState = state;
    },
  });

  // Wait for server to bind
  while (boundPort === 0) {
    await new Promise((r) => setTimeout(r, 20));
  }

  // 1. Attack simulation: mismatched state should be rejected with 403
  const [httpRes] = await Promise.all([
    new Promise<{ statusCode: number }>((resolve, reject) => {
      http.get(
        `http://127.0.0.1:${boundPort}/callback?token=badtoken&state=forged_state`,
        (res) => {
          resolve({ statusCode: res.statusCode ?? 0 });
        }
      ).on("error", reject);
    }),
    assert.rejects(authPromise, /CSRF state parameter verification failed/),
  ]);
  assert.equal(httpRes.statusCode, 403);

  // 2. Legitimate flow: correct state and token should succeed
  let legitPort = 0;
  let legitState = "";

  const legitAuthPromise = runLoopbackAuth({
    openBrowser: false,
    timeoutMs: 5000,
    onListening: (port, state) => {
      legitPort = port;
      legitState = state;
    },
  });

  while (legitPort === 0) {
    await new Promise((r) => setTimeout(r, 20));
  }

  // Send valid callback
  const responseHtml = await new Promise<string>((resolve, reject) => {
    http.get(
      `http://127.0.0.1:${legitPort}/callback?token=pat_valid_123&state=${legitState}&display_name=LeadDev&workspace_slug=tandem`,
      (res) => {
        assert.equal(res.statusCode, 200);
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => resolve(data));
      }
    ).on("error", reject);
  });

  assert.ok(responseHtml.includes("Authentication Successful"));
  assert.ok(responseHtml.includes("tandem-cli ready"));

  const creds = await legitAuthPromise;
  assert.equal(creds.token, "pat_valid_123");
  assert.equal(creds.displayName, "LeadDev");
  assert.equal(creds.workspaceSlug, "tandem");
});
