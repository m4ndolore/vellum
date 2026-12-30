// Local AI proxy for the vellum prototype.
//
// Fronts a pluggable backend so the key stays server-side and the front end
// never changes when we swap providers. Pick with VELLUM_PROVIDER:
//   openrouter  (default) — cheap, OpenAI-compatible; OPENROUTER_API_KEY
//   anthropic             — Claude direct; ANTHROPIC_API_KEY
//   anymouse              — route through Anymouse's context/answer gateway
//                           (broader than defense: a general capture+answer
//                           tool); ANYMOUSE_BASE_URL [+ ANYMOUSE_API_KEY]
//
//   POST /api/suggest  { doc, selection, instruction }  -> streams an inline,
//        on-the-sheet edit/continuation (co-author writing into the document)
//   POST /api/chat     { doc, messages }                -> streams a drawer
//        reply that talks ABOUT the sheet without editing it
//
// Run: node server/ai.mjs   (config in .env)

import "./env.mjs"; // load .env(.local) FIRST — before vault.mjs reads its path
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureVault, handleVault, POLICY, RENAMER, VAULT } from "./vault.mjs";
import { WriteRefused } from "./write-policy.mjs";
import {
  decideInsight,
  handleWingman,
  listReviewableInsights,
  selectNextInsight,
  WINGMAN_BASE,
} from "./wingman.mjs";
import { aiExcludes, aiIncludes, createRetriever } from "./retrieval.mjs";
import { parseHandwriting, storeHandwriting } from "./handwriting.mjs";
import { DeviceError, handleDeviceRequest } from "./device.mjs";
import {
  createSecurityConfig,
  originAllowed,
  authorized,
  authorizedDevice,
  rawPathSafe,
  applyCors,
  readBody as readRequestBody,
} from "./security.mjs";

const PROVIDER = (process.env.VELLUM_PROVIDER || "openrouter").toLowerCase();
const PORT = Number(process.env.VELLUM_AI_PORT || 8787);
const SECURITY = createSecurityConfig();
const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
const readBody = (req) => readRequestBody(req, SECURITY.maxBodyBytes);
const retriever = createRetriever();

const SUGGEST_SYSTEM = `You are a writing collaborator working directly on the user's markdown document — a co-author on the same sheet, not a chatbot.

You are given the full document and the passage the user is focused on (their selection, or the line their cursor is on). Follow their instruction to produce the text that should appear ON THE SHEET at that spot: a continuation, a rewrite of the selection, an expansion, an answer written in-line — whatever the instruction asks.

Rules:
- Output ONLY the markdown text to insert or the replacement text. No preamble, no "Here is", no code fences, no explanation.
- Match the document's voice, tense, and markdown style.
- Keep it tight and useful — you're adding to someone's working notes, not writing an essay.
- If the instruction is a question, answer it in prose that fits naturally into the notes.`;

const CHAT_SYSTEM = `You are a thinking partner reading the user's markdown document. You discuss it, answer questions about it, surface connections and gaps, and suggest directions — but you do NOT rewrite the document; your replies appear in a side panel next to it. Be concise and concrete. Reference specific parts of the document when useful.`;

// Inline autocomplete (ghost text). Short, cursor-aware, no chatter.
const COMPLETE_SYSTEM = `You are an inline autocomplete for a markdown note — like a code editor's ghost text. You are given the text BEFORE the cursor and AFTER it. Output ONLY the text that should be inserted at the cursor to naturally continue what the writer is saying.

Rules:
- Output the raw continuation text only — no preamble, no quotes, no explanation, no markdown code fences.
- Continue the current thought; match voice, tense, and style. Do not repeat text already before the cursor.
- Keep it SHORT: finish the current clause or sentence (roughly up to one line). Stop at a natural point.
- If the writer just finished a complete thought or nothing natural follows, output nothing at all.`;

// Ambient observation for the drawer. One short question/note, never edits.
const AMBIENT_SYSTEM = `You are a quiet thinking partner watching someone write a markdown note. Offer ONE short, incisive question or observation that would most help them think — surface a gap, a tension, a next question, or a connection. One or two sentences, no preamble, no restating their text. If nothing worth saying, output only: (nothing)`;

const HANDWRITING_SYSTEM = `Transcribe this handwritten page into faithful, clean markdown for a personal knowledge base.

Rules:
- Preserve headings, lists, checkboxes, names, dates, and the writer's wording.
- Do not summarize, answer, embellish, or silently correct the ideas.
- Mark unreadable text as [unclear] rather than inventing it.
- Output markdown only, with no preamble or code fence.`;

const HANDWRITING_REVIEW_SYSTEM = `Read this printed review page and extract only the writer's handwritten review marks and annotations.

Rules:
- Report checked, crossed-out, circled, starred, or otherwise marked items with enough printed context to identify them.
- Transcribe handwritten margin notes and connect them to the nearest printed item when clear.
- Use sections: Decisions, Follow-ups, and Notes. Omit empty sections.
- Do not reproduce unmarked printed text or invent intent from ambiguous marks.
- Mark unreadable handwriting as [unclear].
- Output markdown only, with no preamble or code fence.`;

const backend = await makeBackend(PROVIDER);
await ensureVault();
console.error(`ai: vault ${VAULT}`);
console.error(`ai: wingman ${WINGMAN_BASE}`);
console.error(`ai: writable ${POLICY.writable.join(", ")}; wiki edits become corrections in ${POLICY.correctionsDir}`);
console.error(`ai: retrieval indexes ${aiIncludes()?.join(", ") || "the whole vault"}; excludes ${aiExcludes().join(", ") || "(nothing)"}`);
if (POLICY.ingestTrigger) console.error(`ai: ingest trigger set for direct corrections`);
if (RENAMER.command) console.error(`ai: wiki rename command set`);

const server = http.createServer(async (req, res) => {
  if (!rawPathSafe(req.url)) return send(res, 400, { error: "bad path" });
  if (!originAllowed(req, SECURITY)) return send(res, 403, { error: "origin not allowed" });
  applyCors(req, res, SECURITY);
  if (req.method === "OPTIONS") return res.writeHead(204).end();

  const u = new URL(req.url ?? "/", "http://localhost");
  const route = u.pathname;

  const deviceRoute = route.startsWith("/api/device/v1/") || route === "/v1/chat/completions";
  if (deviceRoute) {
    if (!authorizedDevice(req, SECURITY)) return send(res, 401, { error: "device token required" });
    let body = {};
    if (req.method !== "GET") {
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch (error) {
        return send(res, error?.statusCode || 400, { error: error?.message || "invalid JSON" });
      }
    }
    try {
      const handled = await handleDeviceRequest(req, res, route, body, {
        backend,
        vault: VAULT,
        retriever,
        captureDir: process.env.VELLUM_DEVICE_CAPTURE_DIR || "raw/remarkable",
        listWingman: listReviewableInsights,
        selectWingman: selectNextInsight,
        decideWingman: decideInsight,
        status: async () => ({
          ok: !backend.error,
          provider: PROVIDER,
          capture: true,
          ask: true,
          wingman: true,
          notes: true,
        }),
      });
      if (handled) return;
      return send(res, 404, { error: "unknown device route" });
    } catch (error) {
      console.error("device: error", error);
      if (error instanceof DeviceError) return send(res, error.statusCode, { error: error.message });
      // Anything else is logged above but not echoed: raw fs/provider messages
      // carry absolute paths the token holder has no business seeing.
      return send(res, 500, { error: "internal error" });
    }
  }

  if (!route.startsWith("/api/")) {
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "method not allowed" });
    return serveStatic(req, res, route);
  }
  if (!authorized(req, SECURITY)) return send(res, 401, { error: "access token required" });
  if (route === "/api/health" && req.method === "GET") {
    return send(res, 200, { ok: true, provider: PROVIDER });
  }
  if (route === "/api/context" && req.method === "GET") {
    const query = (u.searchParams.get("q") || "").slice(0, 500);
    const excludePath = (u.searchParams.get("exclude") || "").slice(0, 500);
    return send(res, 200, { results: await retriever.search(query, { excludePath }) });
  }

  // Vault file API (GET/PUT/POST) — documents as real .md files.
  if (route === "/api/files" || route === "/api/file" || route === "/api/wiki/rename") {
    const handled = await handleVault(req, res, route, u.searchParams, readBody, cors);
    if (handled) return;
    return send(res, 405, { error: "method not allowed" });
  }

  // Wingman proxy (GET) — Signal-insight review surface.
  if (route.startsWith("/api/wingman/")) {
    if (await handleWingman(req, res, route, cors, readBody)) return;
    return send(res, 404, { error: "unknown route" });
  }

  // AI endpoints are POST-only.
  if (req.method !== "POST") return send(res, 405, { error: "POST only" });
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (e) {
    return send(res, e?.statusCode || 400, { error: e?.message || "invalid JSON" });
  }
  if (backend.error) return send(res, 500, { error: backend.error });

  try {
    if (route === "/api/suggest") return await suggest(body, res);
    if (route === "/api/chat") return await chat(body, res);
    if (route === "/api/complete") return await complete(body, res);
    if (route === "/api/ambient") return await ambient(body, res);
    if (route === "/api/handwriting") return await ingestHandwriting(body, res);
    return send(res, 404, { error: "unknown route" });
  } catch (e) {
    console.error("ai: error", e);
    // A write-policy refusal (handwriting into a read-only or escaping folder)
    // carries its own status, 403 in that case.
    if (!res.headersSent) send(res, e instanceof WriteRefused ? e.statusCode : 500, { error: String(e?.message || e) });
    else res.end();
  }
});

async function suggest({ doc, selection, instruction, context }, res) {
  const focused = selection && selection.trim() ? selection : "(cursor position — continue from here)";
  const user = `DOCUMENT:\n"""\n${doc || ""}\n"""\n\nFOCUSED PASSAGE:\n"""\n${focused}\n"""${formatContext(context)}\n\nINSTRUCTION: ${instruction || "Continue writing from here."}`;
  await streamOut(res, SUGGEST_SYSTEM, [{ role: "user", content: user }], 1024);
}

async function chat({ doc, messages, context }, res) {
  const history = Array.isArray(messages) ? messages : [];
  const withDoc = [
    { role: "user", content: `Here is the document we're working on:\n"""\n${doc || ""}\n"""${formatContext(context)}\n\nAcknowledge and wait for my question.` },
    { role: "assistant", content: "Got it — I've read the document. What would you like to explore?" },
    ...history,
  ];
  await streamOut(res, CHAT_SYSTEM, withDoc, 1024);
}

function formatContext(context) {
  if (!Array.isArray(context) || !context.length) return "";
  const sources = context.slice(0, 8).map((item) =>
    `SOURCE: ${String(item.path || "").replace(/\.md$/i, "")}${item.heading ? ` > ${item.heading}` : ""}\n"""\n${item.excerpt || ""}\n"""`,
  );
  return `\n\nRELATED VAULT SOURCES:\n${sources.join("\n\n")}\n\nWhen you rely on a related source, identify it with an Obsidian link like [[path/to/note]] (omit the .md extension). Never imply that a source supports a claim it does not support.`;
}

// Short inline continuation from the cursor (ghost text). Cap tokens hard.
async function complete({ before, after }, res) {
  const user = `BEFORE (cursor is at the end of this):\n"""\n${(before || "").slice(-2000)}\n"""\n\nAFTER:\n"""\n${(after || "").slice(0, 500)}\n"""`;
  await streamOut(res, COMPLETE_SYSTEM, [{ role: "user", content: user }], 64);
}

// One ambient question/observation about the whole doc (drawer). Short cap.
async function ambient({ doc }, res) {
  const user = `The note so far:\n"""\n${(doc || "").slice(-4000)}\n"""`;
  await streamOut(res, AMBIENT_SYSTEM, [{ role: "user", content: user }], 120);
}

async function ingestHandwriting(body, res) {
  const parsed = parseHandwriting(body);
  const messages = [{
    role: "user",
    content: [
      { type: "text", text: parsed.mode === "review" ? "Extract the handwritten review from this page." : "Transcribe the attached page." },
      { type: "image", mediaType: parsed.mimeType, data: parsed.image.toString("base64") },
    ],
  }];
  let markdown = "";
  const system = parsed.mode === "review" ? HANDWRITING_REVIEW_SYSTEM : HANDWRITING_SYSTEM;
  await backend.stream({ system, messages, maxTokens: 2400 }, (text) => {
    markdown += text;
  });
  if (!markdown.trim()) return send(res, 502, { error: "vision model returned an empty transcription" });
  const result = await storeHandwriting(
    VAULT,
    parsed,
    markdown,
    process.env.VELLUM_HANDWRITING_DIR || (parsed.mode === "review" ? "raw/remarkable-review" : "raw/handwriting"),
  );
  retriever.invalidate();
  return send(res, 201, result);
}

// Open the SSE response, then let the selected backend push tokens through
// `emit`. Each backend calls emit(text) per delta and returns/throws on done.
async function streamOut(res, system, messages, maxTokens) {
  cors(res).writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const emit = (t) => res.write(`data: ${JSON.stringify({ t })}\n\n`);
  try {
    await backend.stream({ system, messages, maxTokens }, emit);
    res.write("data: [DONE]\n\n");
  } catch (e) {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify({ error: String(e?.message || e) })}\n\n`);
  }
  res.end();
}

// ---- backends ----

async function makeBackend(provider) {
  if (provider === "anthropic") return anthropicBackend();
  if (provider === "anymouse") return anymouseBackend();
  return openrouterBackend();
}

// OpenAI-compatible streaming. Cheap default. Pure fetch, no SDK. Two transports:
//   CF AI Gateway (CF_AIG_*)  — CF holds the OpenRouter key server-side (BYOK).
//     Auth is the gateway token in `cf-aig-authorization`; `cf-aig-byok-alias`
//     picks the stored key (ours is `anymouse`); the model is provider-prefixed
//     (openrouter/<slug>). Verified against the live gateway.
//   OpenRouter direct (OPENROUTER_*) — standard Authorization: Bearer + slug.
function openrouterBackend() {
  const cfUrl = process.env.CF_AIG_URL;
  const cf = !!cfUrl;
  const via = cf ? "cf-aig" : "openrouter";
  const model = process.env.VELLUM_MODEL || "anthropic/claude-haiku-4.5";

  // CF compat wants the openrouter/ provider prefix (else it routes by the
  // slug's own prefix, e.g. `anthropic/…` → Anthropic and demands that key).
  const cfModel = model.startsWith("openrouter/") ? model : `openrouter/${model}`;
  const alias = process.env.CF_AIG_BYOK_ALIAS || "anymouse";

  const key = cf ? process.env.CF_AIG_TOKEN : process.env.OPENROUTER_API_KEY;
  const missingVar = cf ? "CF_AIG_TOKEN" : "OPENROUTER_API_KEY";

  // CF_AIG_URL is usually the full endpoint (…/chat/completions); a plain base
  // is not. POST as-is when it already targets chat/completions.
  const base = cfUrl || process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1";
  const url = /\/chat\/completions\/?$/.test(base) ? base : `${base.replace(/\/$/, "")}/chat/completions`;

  const b = {
    error: key ? null : `${missingVar} not set (env or .env.local)`,
    async stream({ system, messages, maxTokens, model: perCall }, emit) {
      // A caller may name its own model for this one call (e.g. the device
      // tutor route); CF still wants the openrouter/ provider prefix.
      const chosen = perCall || model;
      const chosenCf = chosen.startsWith("openrouter/") ? chosen : `openrouter/${chosen}`;
      const oaMessages = [{ role: "system", content: system }, ...messages.map(openAiMessage)];
      const headers = { "Content-Type": "application/json" };
      if (cf) {
        headers["cf-aig-authorization"] = `Bearer ${key}`;
        headers["cf-aig-byok-alias"] = alias;
      } else {
        headers.Authorization = `Bearer ${key}`;
        headers["HTTP-Referer"] = "http://localhost";
        headers["X-Title"] = "vellum";
      }
      const resp = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: cf ? chosenCf : chosen,
          max_tokens: maxTokens,
          stream: true,
          messages: oaMessages,
        }),
      });
      if (!resp.ok || !resp.body) throw new Error(`${via} ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
      await pumpSSE(resp.body, (data) => {
        const delta = safeJson(data)?.choices?.[0]?.delta?.content;
        if (delta) emit(delta);
      });
    },
  };
  console.error(`ai: provider=openrouter via=${via} model=${cf ? cfModel : model}${cf ? ` alias=${alias}` : ""}${b.error ? " (" + b.error + ")" : ""}`);
  return b;
}

// Claude direct via the Anthropic SDK. Lazy import so the SDK is only needed
// on this path.
function anthropicBackend() {
  const key = process.env.ANTHROPIC_API_KEY;
  const model = process.env.VELLUM_MODEL || "claude-opus-4-8";
  const b = {
    error: key ? null : "ANTHROPIC_API_KEY not set (env or .env)",
    async stream({ system, messages, maxTokens }, emit) {
      const { default: Anthropic } = await import("@anthropic-ai/sdk");
      const client = new Anthropic({ apiKey: key });
      const s = client.messages.stream({
        model,
        max_tokens: maxTokens,
        system,
        messages: messages.map(anthropicMessage),
      });
      s.on("text", (t) => emit(t));
      await s.finalMessage();
    },
  };
  console.error(`ai: provider=anthropic model=${model}${b.error ? " (" + b.error + ")" : ""}`);
  return b;
}

// Anymouse gateway — routes through the shared AiGatewayClient (see
// server/anymouse.ts). Requires running under tsx (npm run ai). Force-redacts
// identity today, so it's the future "one brain" path, not the default writer.
async function anymouseBackend() {
  try {
    const { makeAnymouseBackend } = await import("./anymouse.ts");
    const b = makeAnymouseBackend(process.env);
    console.error(`ai: provider=anymouse${b.error ? " (" + b.error + ")" : " (shared AiGatewayClient)"}`);
    return b;
  } catch (e) {
    const error = `anymouse backend unavailable: ${String(e?.message || e)} — run under tsx (npm run ai) with the anymouse repo present at ../anymouse`;
    console.error(`ai: provider=anymouse (${error})`);
    return { error, async stream() { throw new Error(error); } };
  }
}

function openAiMessage(message) {
  if (typeof message.content === "string") return message;
  return {
    ...message,
    content: message.content.map((part) =>
      part.type === "image"
        ? { type: "image_url", image_url: { url: `data:${part.mediaType};base64,${part.data}` } }
        : part,
    ),
  };
}

function anthropicMessage(message) {
  if (typeof message.content === "string") return message;
  return {
    ...message,
    content: message.content.map((part) =>
      part.type === "image"
        ? { type: "image", source: { type: "base64", media_type: part.mediaType, data: part.data } }
        : part,
    ),
  };
}

// ---- SSE helper: read a fetch ReadableStream of `data: ...` lines ----
async function pumpSSE(body, onData) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const s = line.trim();
      if (!s.startsWith("data:")) continue;
      const data = s.slice(5).trim();
      if (data === "[DONE]") return;
      onData(data);
    }
  }
}

function safeJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
function cors(res) {
  return res;
}
function send(res, code, obj) {
  cors(res).writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

async function serveStatic(req, res, route) {
  const relative = route === "/" ? "index.html" : route.replace(/^\//, "");
  const requested = path.resolve(DIST, relative);
  if (requested !== DIST && !requested.startsWith(DIST + path.sep)) {
    return send(res, 400, { error: "invalid path" });
  }
  let file = requested;
  let content;
  try {
    content = await fs.readFile(file);
  } catch {
    file = path.join(DIST, "index.html");
    try {
      content = await fs.readFile(file);
    } catch {
      return send(res, 404, { error: "UI not built; run npm run build or use npm run dev" });
    }
  }
  const type =
    file.endsWith(".html") ? "text/html; charset=utf-8" :
    file.endsWith(".js") ? "text/javascript; charset=utf-8" :
    file.endsWith(".css") ? "text/css; charset=utf-8" :
    file.endsWith(".svg") ? "image/svg+xml" :
    file.endsWith(".png") ? "image/png" :
    file.endsWith(".webmanifest") ? "application/manifest+json" :
    file.endsWith(".json") ? "application/json; charset=utf-8" :
    file.endsWith(".ico") ? "image/x-icon" : "application/octet-stream";
  const noCache = file.endsWith("index.html") || file.endsWith("sw.js") || file.endsWith(".webmanifest");
  res.writeHead(200, {
    "Content-Type": type,
    "Cache-Control": noCache ? "no-cache" : "public, max-age=31536000, immutable",
  });
  if (req.method === "HEAD") return res.end();
  res.end(content);
}

server.listen(PORT, SECURITY.host, () => {
  console.log(`ai: Vellum on http://${SECURITY.host}:${PORT} (provider ${PROVIDER})`);
});
