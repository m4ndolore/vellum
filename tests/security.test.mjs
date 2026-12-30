import test from "node:test";
import assert from "node:assert/strict";
import { createSecurityConfig, originAllowed, authorized, authorizedDevice, rawPathSafe } from "../server/security.mjs";

function request(headers = {}) {
  return { headers };
}

test("local mode defaults to loopback without a token", () => {
  const config = createSecurityConfig({});
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.accessToken, "");
});

test("remote mode requires an access token", () => {
  assert.throws(
    () => createSecurityConfig({ VELLUM_HOST: "0.0.0.0" }),
    /VELLUM_ACCESS_TOKEN/,
  );
});

test("same-origin and configured origins are allowed", () => {
  const config = createSecurityConfig({
    VELLUM_ALLOWED_ORIGINS: "https://vellum.example.com",
  });
  assert.equal(originAllowed(request({ origin: "http://localhost:8787", host: "localhost:8787" }), config), true);
  assert.equal(originAllowed(request({ origin: "https://vellum.example.com", host: "internal:8787" }), config), true);
  assert.equal(originAllowed(request({ origin: "https://attacker.example", host: "localhost:8787" }), config), false);
});

test("remote token comparison rejects missing and incorrect values", () => {
  const config = createSecurityConfig({ VELLUM_HOST: "0.0.0.0", VELLUM_ACCESS_TOKEN: "correct" });
  assert.equal(authorized(request(), config), false);
  assert.equal(authorized(request({ "x-vellum-token": "wrong" }), config), false);
  assert.equal(authorized(request({ "x-vellum-token": "correct" }), config), true);
});

test("device authorization requires its own bearer token", () => {
  const config = createSecurityConfig({ VELLUM_DEVICE_TOKEN: "tablet-secret" });
  assert.equal(authorizedDevice(request(), config), false);
  assert.equal(authorizedDevice(request({ authorization: "Bearer wrong" }), config), false);
  assert.equal(authorizedDevice(request({ authorization: "Bearer tablet-secret" }), config), true);
  assert.equal(authorizedDevice(request({ "x-vellum-token": "tablet-secret" }), config), false);
});

test("raw paths that resolve out of a bypassed prefix are refused", () => {
  assert.equal(rawPathSafe("/v1/chat/completions"), true);
  assert.equal(rawPathSafe("/api/device/v1/note?path=raw/a/../b.md"), true);
  assert.equal(rawPathSafe("/assets/app..v1.js"), true);
  assert.equal(rawPathSafe("/v1/../api/files"), false);
  assert.equal(rawPathSafe("/v1/%2e%2e/api/files"), false);
  assert.equal(rawPathSafe("/v1/.%2E/api/files"), false);
  assert.equal(rawPathSafe("/api/device/v1/./status"), false);
  assert.equal(rawPathSafe("/api/device/v1/..%2f..%2fapi/files"), false);
  assert.equal(rawPathSafe("/v1/..\\api/files"), false);
});
