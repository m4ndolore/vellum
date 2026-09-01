import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const MIME_EXTENSIONS = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

const CAPTURE_SYSTEM = `Transcribe this handwritten reMarkable page into faithful, clean markdown for a personal knowledge base.

Preserve headings, lists, checkboxes, names, dates, arrows, and the writer's wording. Do not summarize, answer, embellish, or silently correct the ideas. Mark unreadable text as [unclear]. Output markdown only, with no preamble or code fence.`;

const QUESTION_SYSTEM = `Answer the handwritten question using the supplied Vellum vault excerpts. Be concise and concrete. Cite supporting notes as [[path/to/note]] without the .md extension. Say when the vault does not contain enough evidence. Do not claim a source supports something it does not.`;

const TUTOR_SYSTEM = `You are the voice of a children's writing tablet. The user message carries the lesson protocol for this page — follow it exactly, especially any required leading word. Honest marking is kindness: when the lesson states the correct answer, read the ink first, then compare what it actually says against that answer — different ink is never YES, however neat. Warmth goes in the sentence, never in the verdict. You perceive only pen ink on paper; never mention pictures, images, models, or cameras.`;

// The pad's conversation, re-shaped for the AI backend: user and assistant
// turns kept in order (the pad's own system persona dropped — the tutor
// instruction in the user text is self-sufficient), text parts passed
// through, and the data-URI image converted to the backend's image part.
export function deviceChatMessages(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const out = [];
  for (const message of messages) {
    const role = message?.role === "assistant" ? "assistant" : message?.role === "user" ? "user" : null;
    if (!role) continue;
    if (typeof message.content === "string") {
      if (message.content.trim()) out.push({ role, content: message.content });
      continue;
    }
    const parts = [];
    for (const part of Array.isArray(message.content) ? message.content : []) {
      if (typeof part?.text === "string" && part.text.trim()) {
        parts.push({ type: "text", text: part.text });
        continue;
      }
      const url = part?.image_url?.url;
      const match = typeof url === "string" && url.match(/^data:(image\/(?:png|jpeg|webp));base64,([a-z0-9+/=]+)$/i);
      if (match) parts.push({ type: "image", mediaType: match[1].toLowerCase(), data: match[2] });
    }
    if (parts.length) out.push({ role, content: parts });
  }
  return out;
}

export function parseDeviceImage(body) {
  if (body?.imageBase64) {
    return parseImage(body.mimeType, body.imageBase64, body);
  }
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const parts = Array.isArray(messages[i]?.content) ? messages[i].content : [];
    for (let j = parts.length - 1; j >= 0; j -= 1) {
      const url = parts[j]?.image_url?.url;
      const match = typeof url === "string" && url.match(/^data:(image\/(?:png|jpeg|webp));base64,([a-z0-9+/=]+)$/i);
      if (match) return parseImage(match[1], match[2], body);
    }
  }
  throw new DeviceError(400, "a PNG, JPEG, or WebP image is required");
}

function parseImage(mimeTypeValue, imageBase64, body) {
  const mimeType = String(mimeTypeValue || "").toLowerCase();
  if (!(mimeType in MIME_EXTENSIONS)) throw new DeviceError(400, "unsupported image type");
  const image = Buffer.from(String(imageBase64 || ""), "base64");
  if (!image.length) throw new DeviceError(400, "image is empty");
  const capturedAt = body?.capturedAt ? new Date(body.capturedAt) : new Date();
  if (!Number.isFinite(capturedAt.getTime())) throw new DeviceError(400, "capturedAt must be an ISO date");
  return {
    image,
    mimeType,
    capturedAt,
    requestId: cleanIdentifier(body?.requestId),
    deviceId: cleanIdentifier(body?.deviceId) || "remarkable",
  };
}

// The receipt lookup a capture would do, exposed so a retry can short-circuit
// BEFORE paying for a vision call. A tablet on flaky Wi-Fi retries often.
export async function findCaptureReceipt(root, parsed) {
  const existing = await readJson(receiptPathFor(root, parsed));
  return existing ? { ...existing, duplicate: true } : null;
}

export async function storeDeviceCapture(root, parsed, markdown, options = {}) {
  const imageHash = crypto.createHash("sha256").update(parsed.image).digest("hex");
  const receiptPath = receiptPathFor(root, parsed, imageHash);
  const existing = await readJson(receiptPath);
  if (existing) return { ...existing, duplicate: true };

  const extension = MIME_EXTENSIONS[parsed.mimeType];
  const assetRelative = `.vellum/remarkable/${imageHash}.${extension}`;
  const date = parsed.capturedAt.toISOString().slice(0, 10).replaceAll("-", "/");
  const stamp = parsed.capturedAt.toISOString().replace(/[:.]/g, "-");
  const noteDir = String(options.noteDir || "raw/remarkable").replace(/^\/+|\/+$/g, "");
  const relativePath = `${noteDir}/${date}/${stamp}-${imageHash.slice(0, 10)}.md`;
  const assetPath = resolveIn(root, assetRelative);
  const notePath = resolveIn(root, relativePath);
  await Promise.all([
    fs.mkdir(path.dirname(assetPath), { recursive: true }),
    fs.mkdir(path.dirname(notePath), { recursive: true }),
    fs.mkdir(path.dirname(receiptPath), { recursive: true }),
  ]);
  await writeOnce(assetPath, parsed.image);

  const cleaned = cleanMarkdown(markdown);
  const frontmatter = [
    "---",
    "type: handwritten-note",
    "source: remarkable",
    `device_id: ${JSON.stringify(parsed.deviceId)}`,
    `captured_at: ${parsed.capturedAt.toISOString()}`,
    `ingested_at: ${new Date().toISOString()}`,
    `request_id: ${JSON.stringify(parsed.requestId || imageHash)}`,
    `content_sha256: ${imageHash}`,
    `source_image: ${JSON.stringify(assetRelative)}`,
    "status: inbox",
    "---",
    "",
  ].join("\n");
  await writeOnce(notePath, `${frontmatter}${cleaned}\n`);
  const receipt = { path: relativePath, sourceImage: assetRelative, imageHash, duplicate: false };
  await atomicJson(receiptPath, receipt);
  return receipt;
}

export async function handleDeviceRequest(req, res, route, body, deps) {
  if (route === "/api/device/v1/status" && req.method === "GET") {
    return json(res, 200, await deps.status());
  }
  if (route === "/api/device/v1/wingman/next" && req.method === "GET") {
    const items = await deps.listWingman();
    const cursor = new URL(req.url, "http://localhost").searchParams.get("cursor") || "";
    return json(res, 200, { item: deps.selectWingman(items, cursor), pending: items.length });
  }
  // Reading the vault. Both are GET and must be answered before the POST-only
  // guard below. `notes` is the drawer's list; `note` is what the canvas shows.
  if (route === "/api/device/v1/notes" && req.method === "GET") {
    const params = new URL(req.url, "http://localhost").searchParams;
    const limit = Number(params.get("limit") || "") || undefined;
    return json(res, 200, await listDeviceNotes(deps.vault, {
      prefix: params.get("prefix") || "",
      limit,
    }));
  }
  if (route === "/api/device/v1/note" && req.method === "GET") {
    const params = new URL(req.url, "http://localhost").searchParams;
    return json(res, 200, await readDeviceNote(deps.vault, params.get("path") || ""));
  }

  if (req.method !== "POST") throw new DeviceError(405, "POST only");

  if (route === "/api/device/v1/wingman/next") {
    const items = await deps.listWingman();
    return json(res, 200, { item: deps.selectWingman(items, body?.cursor || ""), pending: items.length });
  }

  const wingmanDecision = route.match(/^\/api\/device\/v1\/wingman\/([^/]+)\/decision$/);
  if (wingmanDecision) {
    const id = decodeURIComponent(wingmanDecision[1]);
    const decision = String(body?.decision || "");
    let promotedPath;
    if (decision === "promote") {
      const items = await deps.listWingman();
      const item = items.find((candidate) => String(candidate.id) === id);
      if (!item) throw new DeviceError(404, "Wingman insight not found");
      promotedPath = await promoteWingmanInsight(deps.vault, item);
      deps.retriever.invalidate();
    }
    const result = await deps.decideWingman(id, decision, body?.until);
    return json(res, 200, { ...result, path: promotedPath });
  }

  if (route === "/api/device/v1/captures") {
    const parsed = parseDeviceImage(body);
    const replay = await findCaptureReceipt(deps.vault, parsed);
    if (replay) return json(res, 200, replay);
    const markdown = await transcribe(parsed, deps.backend);
    const result = await storeDeviceCapture(deps.vault, parsed, markdown, { noteDir: deps.captureDir });
    deps.retriever.invalidate();
    return json(res, result.duplicate ? 200 : 201, result);
  }

  if (route === "/api/device/v1/ask") {
    const parsed = parseDeviceImage(body);
    const question = await transcribe(parsed, deps.backend, "Transcribe only the handwritten question. Output plain text only.");
    const context = await deps.retriever.search(question, { limit: 5 });
    const prompt = `${question}\n\nVAULT EXCERPTS:\n${formatVaultExcerpts(context)}`;
    const answer = await collect(deps.backend, QUESTION_SYSTEM, [{ role: "user", content: prompt }], 900);
    return json(res, 200, { question: question.trim(), answer: answer.trim(), sources: context.map(({ path: sourcePath, heading }) => ({ path: sourcePath, heading })) });
  }

  if (route === "/v1/chat/completions") {
    const parsed = parseDeviceImage(body);
    const model = String(body?.model || "");
    const mode = model === "vellum-ask" ? "ask" : model === "vellum-tutor" ? "tutor" : "capture";
    let text;
    if (mode === "tutor") {
      // The pad's Learn mode: a straight vision chat. The request's user text
      // is the lesson protocol (a verdict word, then one sentence for the
      // child) and prior turns keep a story coherent. Nothing touches the
      // vault and nothing is stored.
      const messages = deviceChatMessages(body);
      if (!messages.length) throw new DeviceError(400, "tutor mode needs at least one message");
      // Marking a worksheet takes better judgment than transcribing one:
      // VELLUM_TUTOR_MODEL upgrades just this call (unset = the usual model).
      text = await collect(deps.backend, TUTOR_SYSTEM, messages, 900, process.env.VELLUM_TUTOR_MODEL);
    } else if (mode === "ask") {
      const question = await transcribe(parsed, deps.backend, "Transcribe only the handwritten question. Output plain text only.");
      const context = await deps.retriever.search(question, { limit: 5 });
      const prompt = `${question}\n\nVAULT EXCERPTS:\n${formatVaultExcerpts(context)}`;
      text = await collect(deps.backend, QUESTION_SYSTEM, [{ role: "user", content: prompt }], 900);
    } else {
      const replay = await findCaptureReceipt(deps.vault, parsed);
      if (replay) return openAiStream(res, `Saved to Vellum: ${replay.path}`);
      const markdown = await transcribe(parsed, deps.backend);
      const result = await storeDeviceCapture(deps.vault, parsed, markdown, { noteDir: deps.captureDir });
      deps.retriever.invalidate();
      text = `Saved to Vellum: ${result.path}`;
    }
    return openAiStream(res, text.trim());
  }
  return false;
}

export async function promoteWingmanInsight(root, item) {
  const id = cleanIdentifier(item?.id);
  if (!id) throw new DeviceError(400, "Wingman insight id required");
  const detected = new Date(item.detectedAt || Date.now());
  const date = Number.isFinite(detected.getTime()) ? detected.toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
  const key = crypto.createHash("sha256").update(id).digest("hex").slice(0, 10);
  const relativePath = `inbox/wingman/${date}-${key}.md`;
  const filePath = resolveIn(root, relativePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const content = [
    "---",
    "type: wingman-insight",
    `wingman_id: ${JSON.stringify(id)}`,
    `detected_at: ${JSON.stringify(item.detectedAt || "")}`,
    `priority: ${JSON.stringify(item.priority || "")}`,
    `confidence: ${Number(item.confidence || 0)}`,
    `source_sender: ${JSON.stringify(item.sourceSender || "")}`,
    "status: inbox",
    "---",
    "",
    `# ${String(item.type || "Wingman insight")}`,
    "",
    String(item.content || item.snippet || "").trim(),
    "",
    item.snippet && item.content ? `> ${String(item.snippet).replace(/\n/g, "\n> ")}` : "",
    "",
  ].filter((line, index, lines) => line || lines[index - 1] !== "").join("\n");
  await writeOnce(filePath, `${content}\n`);
  return relativePath;
}

function receiptPathFor(root, parsed, imageHash) {
  const hash = imageHash || crypto.createHash("sha256").update(parsed.image).digest("hex");
  const requestKey = crypto.createHash("sha256").update(parsed.requestId || hash).digest("hex");
  return resolveIn(root, `.vellum/device-requests/${requestKey}.json`);
}

// Vault excerpts as the model sees them. Paths are stripped of .md here rather
// than asked for in the prompt: the model obeys that instruction only sometimes,
// and an [[…​.md]] wikilink does not resolve in Obsidian.
export function formatVaultExcerpts(context) {
  const items = Array.isArray(context) ? context : [];
  if (!items.length) return "(none found)";
  return items
    .map((item) => `SOURCE: ${String(item.path || "").replace(/\.md$/i, "")}${item.heading ? ` > ${item.heading}` : ""}\n${item.excerpt || ""}`)
    .join("\n\n");
}

async function transcribe(parsed, backend, system = CAPTURE_SYSTEM) {
  return collect(backend, system, [{
    role: "user",
    content: [
      { type: "text", text: "Read this page." },
      { type: "image", mediaType: parsed.mimeType, data: parsed.image.toString("base64") },
    ],
  }], 2400);
}

async function collect(backend, system, messages, maxTokens, model = undefined) {
  if (backend.error) throw new DeviceError(503, backend.error);
  let output = "";
  await backend.stream({ system, messages, maxTokens, model }, (text) => { output += text; });
  if (!output.trim()) throw new DeviceError(502, "AI provider returned an empty response");
  return output;
}

function openAiStream(res, text) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
  return true;
}

function json(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
  return true;
}

function cleanIdentifier(value) {
  return String(value || "").replace(/[^a-zA-Z0-9._:-]/g, "").slice(0, 160);
}

function cleanMarkdown(value) {
  return String(value || "").trim().replace(/^```(?:markdown)?\s*/i, "").replace(/\s*```$/, "");
}

function resolveIn(root, relative) {
  const absoluteRoot = path.resolve(root);
  const absolute = path.resolve(absoluteRoot, relative);
  if (absolute !== absoluteRoot && !absolute.startsWith(`${absoluteRoot}${path.sep}`)) throw new Error("device path escapes vault");
  return absolute;
}

async function writeOnce(filePath, contents) {
  try {
    await fs.writeFile(filePath, contents, { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
}

async function readJson(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function atomicJson(filePath, value) {
  const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temp, JSON.stringify(value, null, 2), "utf8");
  await fs.rename(temp, filePath);
}

export class DeviceError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

// --- Reading the vault from the tablet -------------------------------------
//
// The pad is an output surface as well as a capture one: it shows a brief or a
// note on the canvas in the writer's own hand. That needs two read-only
// operations the device bridge did not have, and they are deliberately narrow
// — list and read, no search, no write, no arbitrary traversal.

const NOTE_LIST_LIMIT = 50;

// Top-level symlinks in the vault root are deliberate mount points — the real
// vault does exactly this with `raw -> ~/Dev/notes`, which is where every
// reMarkable capture lands, so refusing them would hide the pad's own work.
// Their targets are resolved once and allowed; a link planted deeper in the
// tree is not a mount point and still cannot escape.
async function readableRoots(root) {
  const realRoot = await fs.realpath(path.resolve(root));
  const roots = [realRoot];
  const entries = await fs.readdir(realRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
    const target = await fs.realpath(path.join(realRoot, entry.name)).catch(() => null);
    if (!target) continue; // dangling link: nothing to allow
    if ((await fs.stat(target).catch(() => null))?.isDirectory()) roots.push(target);
  }
  return roots;
}

// Lexical containment (resolveIn) plus a realpath check against those roots, so
// neither `../` nor an ad-hoc symlink can read a file outside the vault. The
// root is resolved too: on macOS /var is a link to /private/var, so comparing
// an unresolved root against a resolved path would reject every legitimate read.
function withinRoots(roots, real) {
  return roots.some((r) => real === r || real.startsWith(`${r}${path.sep}`));
}

async function resolveReadable(root, relative) {
  const absolute = resolveIn(root, relative);
  const real = await fs.realpath(absolute).catch(() => {
    throw new DeviceError(404, "note not found");
  });
  if (!withinRoots(await readableRoots(root), real)) {
    throw new DeviceError(400, "device path escapes vault");
  }
  return real;
}

function assertMarkdown(relative) {
  if (!String(relative || "").toLowerCase().endsWith(".md")) {
    throw new DeviceError(400, "only markdown notes can be read");
  }
}

// Frontmatter is provenance for the vault, not something to render as ink, and
// the pad has no way to scroll past it. Strip a leading fenced block only.
function stripFrontmatter(markdown) {
  const text = String(markdown || "");
  if (!text.startsWith("---")) return text;
  const end = text.indexOf("\n---", 3);
  if (end === -1) return text;
  const after = text.indexOf("\n", end + 1);
  return after === -1 ? "" : text.slice(after + 1);
}

// The first heading is the note's name. Falling back to the filename keeps a
// heading-less capture from listing as a blank row.
function titleOf(body, relative) {
  const heading = body.match(/^#{1,6}\s+(.+?)\s*$/m);
  if (heading) return heading[1].trim();
  return path.basename(relative, ".md");
}

async function walkNotes(absDir, relDir, out, seen, roots) {
  const realDir = await fs.realpath(absDir).catch(() => absDir);
  if (seen.has(realDir)) return; // symlink cycle
  seen.add(realDir);
  const entries = await fs.readdir(absDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    const abs = path.join(absDir, entry.name);
    let isDir = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      // A symlink is walkable only while it stays inside the vault or one of
      // its declared top-level mounts; planted deeper and pointing out, it is
      // a way out and gets skipped — for directories and files alike.
      const real = await fs.realpath(abs).catch(() => null);
      if (!real || !withinRoots(roots, real)) continue;
      isDir = !!(await fs.stat(abs).catch(() => null))?.isDirectory();
    }
    if (isDir) {
      await walkNotes(abs, rel, out, seen, roots);
    } else if (entry.name.toLowerCase().endsWith(".md")) {
      const stat = await fs.stat(abs).catch(() => null);
      if (stat) out.push({ path: rel, mtime: Math.floor(stat.mtimeMs) });
    }
  }
}

export async function listDeviceNotes(root, { prefix = "", limit = NOTE_LIST_LIMIT } = {}) {
  const cleanPrefix = String(prefix || "").replace(/^\/+|\/+$/g, "");
  const base = cleanPrefix ? await resolveReadable(root, cleanPrefix) : path.resolve(root);
  const roots = await readableRoots(root);
  const found = [];
  await walkNotes(base, cleanPrefix, found, new Set(), roots);

  // Newest first: the pad shows a bounded page, so the most recent work has to
  // be the part that survives the bound.
  found.sort((a, b) => b.mtime - a.mtime);
  const bounded = found.slice(0, Math.max(1, Math.min(NOTE_LIST_LIMIT, limit)));

  const notes = [];
  for (const item of bounded) {
    // The walk vetted each path, but the title read re-checks containment so a
    // race (or a future walker bug) cannot turn a listing into a file read.
    const real = await resolveReadable(root, item.path).catch(() => null);
    if (!real) continue;
    const body = stripFrontmatter(await fs.readFile(real, "utf8").catch(() => ""));
    notes.push({ path: item.path, title: titleOf(body, item.path), mtime: item.mtime });
  }
  // `total` is what the pad needs to say how many it left off the page.
  return { notes, total: found.length };
}

export async function readDeviceNote(root, relative) {
  if (!String(relative || "").trim()) throw new DeviceError(400, "path required");
  assertMarkdown(relative);
  const absolute = await resolveReadable(root, relative);
  const raw = await fs.readFile(absolute, "utf8");
  const text = stripFrontmatter(raw).trim();
  return { path: relative, title: titleOf(text, relative), text };
}
