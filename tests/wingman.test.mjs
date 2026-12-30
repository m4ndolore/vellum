import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { insightPath, selectNextInsight, upstreamRequest, wingmanAuthHeaders } from "../server/wingman.mjs";

const insights = [
  { id: "low", priority: "low", confidence: 0.99, detectedAt: "2026-08-01" },
  { id: "high-weak", priority: "high", confidence: 0.7, detectedAt: "2026-08-02" },
  { id: "high-strong", priority: "high", confidence: 0.95, detectedAt: "2026-08-03" },
];

test("Wingman next prioritizes priority before confidence", () => {
  assert.equal(selectNextInsight(insights).id, "high-strong");
  assert.equal(selectNextInsight(insights, "high-strong").id, "high-weak");
});

test("Wingman next wraps and handles an empty queue", () => {
  assert.equal(selectNextInsight(insights, "low").id, "high-strong");
  assert.equal(selectNextInsight([]), null);
});

const TOKEN = "t".repeat(64);

test("the Wingman token goes only to a loopback or https address", () => {
  const sent = { Authorization: `Bearer ${TOKEN}` };
  assert.deepEqual(wingmanAuthHeaders("http://127.0.0.1:3033", TOKEN), sent);
  assert.deepEqual(wingmanAuthHeaders("http://localhost:3033", TOKEN), sent);
  assert.deepEqual(wingmanAuthHeaders("http://[::1]:3033", TOKEN), sent);
  assert.deepEqual(wingmanAuthHeaders("https://wingman.example.com", TOKEN), sent);
  assert.deepEqual(wingmanAuthHeaders("http://wingman-host:3033", TOKEN), {});
  assert.deepEqual(wingmanAuthHeaders("http://10.0.0.5:3033", TOKEN), {});
  assert.deepEqual(wingmanAuthHeaders("http://127.0.0.1.example.com:3033", TOKEN), {});
  assert.deepEqual(wingmanAuthHeaders("not a url", TOKEN), {});
});

test("no Wingman token means no Authorization header", () => {
  assert.deepEqual(wingmanAuthHeaders("http://127.0.0.1:3033", ""), {});
  assert.deepEqual(wingmanAuthHeaders("http://127.0.0.1:3033", "   "), {});
  assert.deepEqual(wingmanAuthHeaders("http://127.0.0.1:3033", undefined), {});
});

test("a Wingman request carries the token as a bearer", async (t) => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    res.writeHead(req.headers.authorization === `Bearer ${TOKEN}` ? 200 : 401, { "Content-Type": "application/json" });
    res.end(req.headers.authorization ? "[]" : JSON.stringify({ error: "Missing Authorization header" }));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const base = `http://127.0.0.1:${upstream.address().port}`;

  const ok = await upstreamRequest("/api/advisor/insights", "GET", { base, token: TOKEN });
  assert.deepEqual({ ok: ok.ok, status: ok.status, text: ok.text }, { ok: true, status: 200, text: "[]" });
  const dismissed = await upstreamRequest("/api/advisor/insights/abc", "DELETE", { base, token: TOKEN });
  assert.equal(dismissed.status, 200);
  const bare = await upstreamRequest("/api/advisor/insights", "GET", { base, token: "" });
  assert.equal(bare.status, 401);

  assert.deepEqual(seen, [
    { method: "GET", url: "/api/advisor/insights", authorization: `Bearer ${TOKEN}` },
    { method: "DELETE", url: "/api/advisor/insights/abc", authorization: `Bearer ${TOKEN}` },
    { method: "GET", url: "/api/advisor/insights", authorization: undefined },
  ]);
});

test("a Wingman redirect is refused, so the token follows none", async (t) => {
  let hits = 0;
  const upstream = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(302, { Location: "http://127.0.0.1:9/elsewhere" }).end();
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const base = `http://127.0.0.1:${upstream.address().port}`;
  await assert.rejects(upstreamRequest("/api/advisor/insights", "GET", { base, token: TOKEN }));
  assert.equal(hits, 1);
});

test("an insight id cannot change the upstream path", () => {
  assert.equal(insightPath("abc-123"), "/api/advisor/insights/abc-123");
  assert.equal(insightPath("abc-123", "/acknowledge"), "/api/advisor/insights/abc-123/acknowledge");
  assert.equal(insightPath("a/b?c#d"), "/api/advisor/insights/a%2Fb%3Fc%23d");
  for (const id of [".", "..", ""]) {
    assert.throws(() => insightPath(id), { statusCode: 400 });
  }
});
