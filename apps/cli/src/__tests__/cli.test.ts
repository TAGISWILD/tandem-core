/**
 * Automated Test Suite for Tandem CLI: Native Keyring & WebAuthn PKCE Loopback Flow
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { NativeKeyring, type StoredToken } from "../keyring.ts";
import { runLoopbackAuth } from "../auth-loopback.ts";

test("native keyring persists, retrieves, and deletes token", async () => {
  const sampleCreds: StoredToken = {
    token: "tdm_cli_test_0123456789abcdef",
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

test("loopback auth server verifies CSRF state and redeems PKCE code", async () => {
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
        `http://127.0.0.1:${boundPort}/callback?code=badcode&state=forged_state`,
        (res) => {
          resolve({ statusCode: res.statusCode ?? 0 });
        }
      ).on("error", reject);
    }),
    assert.rejects(authPromise, /CSRF state parameter verification failed/),
  ]);
  assert.equal(httpRes.statusCode, 403);

  // 2. Legitimate PKCE flow: correct state and code redeemed for opaque bearer token
  let legitPort = 0;
  let legitState = "";
  let legitChallenge = "";
  let capturedCode = "";
  let capturedVerifier = "";

  const legitAuthPromise = runLoopbackAuth({
    openBrowser: false,
    timeoutMs: 5000,
    onListening: (port, state, challenge) => {
      legitPort = port;
      legitState = state;
      legitChallenge = challenge;
    },
    redeemToken: async (code, codeVerifier) => {
      capturedCode = code;
      capturedVerifier = codeVerifier;
      return {
        token: "tdm_cli_999888777666555",
        userId: "usr_lead_01",
        displayName: "Lead Orchestrator",
        workspaceId: "ws_tandem_main",
        workspaceSlug: "tandem",
        deviceId: NativeKeyring.getDeviceId(),
        issuedAt: Date.now(),
      };
    },
  });

  while (legitPort === 0) {
    await new Promise((r) => setTimeout(r, 20));
  }

  // Send valid browser redirect callback with code & state
  const responseHtml = await new Promise<string>((resolve, reject) => {
    http.get(
      `http://127.0.0.1:${legitPort}/callback?code=tdm_code_abc123&state=${legitState}`,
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
  assert.equal(capturedCode, "tdm_code_abc123");
  assert.ok(capturedVerifier.length >= 43);
  assert.equal(creds.token, "tdm_cli_999888777666555");
  assert.equal(creds.workspaceSlug, "tandem");
});
