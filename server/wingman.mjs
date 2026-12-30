// Wingman proxy — surfaces Wingman's Signal-insight pipeline inside Vellum.
// Wingman serves a REST API on the same host as Vellum (WINGMAN_API, default
// http://127.0.0.1:3033); we proxy it so the browser avoids CORS and the host
// and credential are configured in one place. Filtering remains client-side,
// while acknowledge/dismiss writes are passed through to the source system.
// Snoozes are Vellum-local review state.
//
// Wingman refuses requests without a credential. WINGMAN_VELLUM_TOKEN is the
// shared secret it accepts from Vellum, for these five requests only: list
// insights, status, latest digest, acknowledge, dismiss.
//
//   GET /api/wingman/status    -> { scheduler, ollama }
//   GET /api/wingman/insights  -> [ {id, type, content, sourceSender, snippet,
//                                    confidence, priority, status, detectedAt} ]
//   GET /api/wingman/digest     -> { generatedAt, content(markdown), ... }

import fs from "node:fs/promises";
import path from "node:path";
import { VAULT } from "./vault.mjs";

const BASE = (process.env.WINGMAN_API || "http://127.0.0.1:3033").replace(/\/$/, "");
const TOKEN = (process.env.WINGMAN_VELLUM_TOKEN || "").trim();
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

// The token is a bearer secret, so it is sent only where the network cannot
// read it: a loopback address or https. Any other address gets no header.
export function wingmanAuthHeaders(base, token) {
  const secret = (token || "").trim();
  if (!secret) return {};
  let url;
  try {
    url = new URL(base);
  } catch {
    return {};
  }
  const safe = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  return safe ? { Authorization: `Bearer ${secret}` } : {};
}

if (TOKEN && !wingmanAuthHeaders(BASE, TOKEN).Authorization) {
  console.error(`wingman: WINGMAN_VELLUM_TOKEN is not sent to ${BASE}; use a loopback or https WINGMAN_API`);
}
const REVIEW_STATE = path.join(VAULT, ".vellum", "wingman-review.json");

const ROUTES = {
  "/api/wingman/status": "/api/advisor/status",
  "/api/wingman/insights": "/api/advisor/insights",
  "/api/wingman/digest": "/api/advisor/digests/latest",
};

// The upstream path for one insight. encodeURIComponent leaves "." and ".."
// alone and fetch would then resolve them as path segments, so those ids are
// refused.
export function insightPath(id, suffix = "") {
  const value = String(id ?? "");
  if (!value || value === "." || value === "..") {
    throw Object.assign(new Error("invalid insight id"), { statusCode: 400 });
  }
  return `/api/advisor/insights/${encodeURIComponent(value)}${suffix}`;
}

export async function listReviewableInsights() {
  const result = await upstreamRequest("/api/advisor/insights", "GET");
  if (!result.ok) throw new Error(`wingman ${result.status}: ${result.text.slice(0, 200)}`);
  const items = JSON.parse(result.text);
  const snoozed = await readReviewState();
  return items.filter((item) => !snoozed[item.id]);
}

export function selectNextInsight(items, cursor = "") {
  const ranked = [...items].sort((a, b) => {
    const priority = { high: 3, medium: 2, low: 1 };
    return (priority[b.priority] || 0) - (priority[a.priority] || 0)
      || Number(b.confidence || 0) - Number(a.confidence || 0)
      || String(a.detectedAt || "").localeCompare(String(b.detectedAt || ""));
  });
  if (!ranked.length) return null;
  const current = ranked.findIndex((item) => String(item.id) === String(cursor));
  return ranked[current >= 0 ? (current + 1) % ranked.length : 0];
}

export async function decideInsight(id, decision, until) {
  if (decision === "snooze") {
    const snoozeUntil = new Date(until);
    if (!Number.isFinite(snoozeUntil.getTime()) || snoozeUntil <= new Date()) {
      throw Object.assign(new Error("future snooze time required"), { statusCode: 400 });
    }
    const state = await readReviewState();
    state[id] = snoozeUntil.toISOString();
    await writeReviewState(state);
    return { ok: true, decision, until: state[id] };
  }
  if (!["acknowledge", "dismiss", "promote"].includes(decision)) {
    throw Object.assign(new Error("decision must be acknowledge, dismiss, snooze, or promote"), { statusCode: 400 });
  }
  const method = decision === "dismiss" ? "DELETE" : "POST";
  const suffix = decision === "dismiss" ? "" : "/acknowledge";
  const result = await upstreamRequest(insightPath(id, suffix), method);
  if (!result.ok) throw new Error(`wingman ${result.status}: ${result.text.slice(0, 200)}`);
  await clearSnooze(id);
  return { ok: true, decision };
}

export async function handleWingman(req, res, route, cors, readBody) {
  if (route === "/api/wingman/summary" && req.method === "GET") {
    try {
      const items = await listReviewableInsights();
      const snoozed = await readReviewState();
      return json(res, cors, 200, {
        pending: items.length,
        highSignal: items.filter((item) => item.priority === "high" && Number(item.confidence) >= 0.8).length,
        snoozed: Object.keys(snoozed).length,
      });
    } catch (error) {
      return unavailable(res, cors, error);
    }
  }
  if (route === "/api/wingman/snoozes" && req.method === "GET") {
    return json(res, cors, 200, await readReviewState());
  }

  const action = route.match(/^\/api\/wingman\/insights\/([^/]+)\/(acknowledge|snooze)$/);
  if (action && req.method === "POST") {
    const id = decodeURIComponent(action[1]);
    if (action[2] === "snooze") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const until = new Date(body.until);
      if (!Number.isFinite(until.getTime()) || until <= new Date()) {
        return json(res, cors, 400, { error: "future snooze time required" });
      }
      const state = await readReviewState();
      state[id] = until.toISOString();
      await writeReviewState(state);
      return json(res, cors, 200, { ok: true, until: state[id] });
    }
    try {
      const result = await upstreamRequest(insightPath(id, "/acknowledge"), "POST");
      if (result.ok) await clearSnooze(id);
      return proxyResult(res, cors, result);
    } catch (error) {
      return unavailable(res, cors, error);
    }
  }

  const dismiss = route.match(/^\/api\/wingman\/insights\/([^/]+)$/);
  if (dismiss && req.method === "DELETE") {
    const id = decodeURIComponent(dismiss[1]);
    try {
      const result = await upstreamRequest(insightPath(id), "DELETE");
      if (result.ok) await clearSnooze(id);
      return proxyResult(res, cors, result);
    } catch (error) {
      return unavailable(res, cors, error);
    }
  }

  const upstream = ROUTES[route];
  if (!upstream) return false;
  if (req.method !== "GET") return json(res, cors, 405, { error: "GET only" });
  try {
    return proxyResult(res, cors, await upstreamRequest(upstream, "GET"));
  } catch (e) {
    // Wingman unreachable / timeout — degrade gracefully so the UI can say so.
    return unavailable(res, cors, e);
  }
  return true;
}

export async function upstreamRequest(upstreamPath, method, { base = BASE, token = TOKEN } = {}) {
  const response = await fetch(`${base}${upstreamPath}`, {
    method,
    headers: wingmanAuthHeaders(base, token),
    // Wingman never redirects these requests. Refusing one keeps the bearer
    // from following it anywhere.
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  return { ok: response.ok, status: response.status, text: await response.text() };
}

function proxyResult(res, cors, result) {
  cors(res).writeHead(result.ok ? 200 : 502, { "Content-Type": "application/json" });
  res.end(
    result.ok
      ? result.text || JSON.stringify({ ok: true })
      : JSON.stringify({ error: `wingman ${result.status}`, detail: result.text.slice(0, 200) }),
  );
  return true;
}

function unavailable(res, cors, error) {
  if (error?.statusCode === 400) return json(res, cors, 400, { error: error.message });
  return json(res, cors, 502, {
    error: `wingman unreachable at ${BASE}: ${String(error?.message || error)}`,
  });
}

function json(res, cors, status, body) {
  cors(res).writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
  return true;
}

async function readReviewState() {
  try {
    const state = JSON.parse(await fs.readFile(REVIEW_STATE, "utf8"));
    const now = Date.now();
    return Object.fromEntries(
      Object.entries(state).filter(([, until]) => new Date(until).getTime() > now),
    );
  } catch {
    return {};
  }
}

async function writeReviewState(state) {
  await fs.mkdir(path.dirname(REVIEW_STATE), { recursive: true });
  const temp = `${REVIEW_STATE}.${process.pid}.tmp`;
  await fs.writeFile(temp, JSON.stringify(state, null, 2), "utf8");
  await fs.rename(temp, REVIEW_STATE);
}

async function clearSnooze(id) {
  const state = await readReviewState();
  if (!(id in state)) return;
  delete state[id];
  await writeReviewState(state);
}

export { BASE as WINGMAN_BASE };
