// Who may write where in the vault.
//
// The vault holds two kinds of markdown. raw/ is the notes SOURCE: the writer's
// own notes, captures and inboxes, committed and synced. wiki/ is SYNTHESIS:
// the ingest pipeline owns it and rewrites it from raw/. A direct edit to a
// wiki page is lost on the next ingest, so Vellum never writes one. It writes
// a correction note under raw/corrections/ instead, and ingest applies it.
//
//   VELLUM_WRITABLE        comma list of vault-relative folders the editor may
//                          write (default "raw"). wiki/ is never writable,
//                          even if listed.
//   VELLUM_INGEST_TRIGGER  command run (no shell) after a correction saved
//                          with mode: direct, so ingest applies it soon.
//
// raw/corrections/ is inside raw/ but only writeCorrection writes there: a
// plain file write under it is refused, so a correction note always comes from
// a wiki save and carries `source: vellum`.
//
// Every check runs twice: once on the normalized vault-relative path (no `..`,
// no absolute paths, exact-case root match) and once on the real path after
// symlinks, so a link planted inside raw/ cannot reach wiki/ or leave the vault.

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

export const WIKI_DIR = "wiki";
export const CORRECTIONS_DIR = "raw/corrections";

export class WriteRefused extends Error {
  constructor(message, statusCode = 403) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function createWritePolicy(env = process.env) {
  const listed = String(env.VELLUM_WRITABLE ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const writable = [];
  for (const item of listed.length ? listed : ["raw"]) {
    let rel;
    try {
      rel = normalizeVaultPath(item);
    } catch {
      continue; // an absolute or escaping entry is ignored, never honored
    }
    if (rel.split("/")[0].toLowerCase() === WIKI_DIR) continue;
    if (!writable.includes(rel)) writable.push(rel);
  }
  return {
    writable,
    wikiDir: WIKI_DIR,
    correctionsDir: CORRECTIONS_DIR,
    ingestTrigger: String(env.VELLUM_INGEST_TRIGGER || "").trim(),
    // One trigger child at a time; saves made while it runs ask for one rerun.
    ingest: { running: false, rerun: null },
  };
}

// A vault-relative path in canonical posix form, or a refusal. Absolute paths,
// drive letters, backslashes, NUL bytes and any `..` that climbs out are refused
// outright rather than resolved, so the result can be compared as a string.
export function normalizeVaultPath(rel) {
  if (typeof rel !== "string" || !rel.trim()) throw new WriteRefused("path required", 400);
  if (rel.includes("\0") || rel.includes("\\")) throw new WriteRefused("path refused");
  if (rel.startsWith("/") || /^[a-zA-Z]:/.test(rel) || path.isAbsolute(rel)) {
    throw new WriteRefused("absolute paths are refused");
  }
  const normalized = path.posix.normalize(rel).replace(/\/+$/, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new WriteRefused("path escapes vault");
  }
  return normalized;
}

function under(rel, root) {
  return rel === root || rel.startsWith(`${root}/`);
}

function within(real, root) {
  return real === root || real.startsWith(`${root}${path.sep}`);
}

// Case-folded containment: on a case-insensitive filesystem WIKI/ and wiki/ are
// one folder, so the deny check folds case. The allow check stays exact.
function withinFolded(real, root) {
  return within(real.toLowerCase(), root.toLowerCase());
}

// The real path a write to `abs` would land on, without creating anything: the
// nearest existing ancestor is resolved through its symlinks and the missing
// tail appended (a missing segment cannot be a symlink).
export async function realTarget(abs) {
  const tail = [];
  let current = abs;
  for (;;) {
    try {
      const real = await fs.realpath(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

async function realDir(vault, rel) {
  return realTarget(path.join(path.resolve(vault), rel));
}

// Classify a write request. Returns { kind: "writable", rel, abs } for a path
// under a writable root, or { kind: "wiki", rel, abs } for an existing wiki
// page (the caller then writes a correction). Anything else is a WriteRefused.
// With { create: true } (a new note) a wiki path is refused outright: wiki
// pages are made by ingest, and a correction needs an existing page.
export async function classifyWrite(vault, relInput, policy, { create = false } = {}) {
  const rel = normalizeVaultPath(relInput);
  if (!rel.toLowerCase().endsWith(".md")) throw new WriteRefused("only .md files", 400);
  const abs = path.join(path.resolve(vault), rel);
  const first = rel.split("/")[0];
  const realWiki = await realDir(vault, policy.wikiDir);

  if (first.toLowerCase() === policy.wikiDir.toLowerCase()) {
    if (first !== policy.wikiDir) throw new WriteRefused("path case does not match the wiki folder");
    if (create) throw new WriteRefused("wiki pages are written by ingest; edit an existing page to propose a correction");
    let real;
    try {
      real = await fs.realpath(abs);
    } catch {
      throw new WriteRefused("wiki page not found; wiki pages are created by ingest", 404);
    }
    if (!within(real, realWiki)) throw new WriteRefused("path escapes the wiki through a symlink");
    return { kind: "wiki", rel, abs };
  }

  await assertWritableTarget(vault, rel, policy);
  return { kind: "writable", rel, abs };
}

// The check every non-correction write runs, for notes and for images alike:
// the normalized path sits under a writable root (exact case) and outside the
// corrections folder, and its real path after symlinks stays inside that root
// and outside the wiki (case-folded). Nothing is created. Returns the absolute
// path to write.
export async function assertWritableTarget(vault, relInput, policy) {
  const rel = normalizeVaultPath(relInput);
  const abs = path.join(path.resolve(vault), rel);
  if (rel.split("/")[0].toLowerCase() === policy.wikiDir.toLowerCase()) {
    throw new WriteRefused("wiki pages are written by ingest");
  }
  if (under(rel.toLowerCase(), policy.correctionsDir.toLowerCase())) {
    throw new WriteRefused(`${policy.correctionsDir}/ is written only by wiki saves`);
  }
  const root = policy.writable.find((candidate) => under(rel, candidate));
  if (!root) {
    throw new WriteRefused(`read-only: Vellum writes only under ${policy.writable.map((r) => `${r}/`).join(", ")}`);
  }
  const real = await realTarget(abs);
  const realRoot = await realDir(vault, root);
  const realWiki = await realDir(vault, policy.wikiDir);
  if (!within(real, realRoot)) throw new WriteRefused("path escapes a writable folder through a symlink");
  if (withinFolded(real, realWiki)) throw new WriteRefused("path reaches the wiki through a symlink");
  if (withinFolded(real, await realDir(vault, policy.correctionsDir))) {
    throw new WriteRefused(`path reaches ${policy.correctionsDir}/ through a symlink`);
  }
  return abs;
}

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

// A tilde fence longer than any run of tildes in the text, so nothing inside
// the proposed page (a ~~~ or ~~~~ block of its own) can close it early.
// Backtick fences cannot close a tilde fence, so only tildes count.
export function fenceFor(text) {
  let longest = 0;
  for (const match of String(text).matchAll(/~+/g)) longest = Math.max(longest, match[0].length);
  return "~".repeat(Math.max(4, longest + 1));
}

export function correctionSlug(target) {
  const inner = target.replace(/^wiki\//, "").replace(/\.md$/i, "");
  return inner.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "page";
}

export function correctionMarkdown({ target, mode, baseHash, diskHash, created, proposed, note }) {
  const fence = fenceFor(proposed);
  // The closing fence needs its own line, so the block always ends with a
  // newline. When the proposed page had none, the field below says so and
  // ingest strips exactly one.
  const addedNewline = !String(proposed).endsWith("\n");
  const body = addedNewline ? `${proposed}\n` : String(proposed);
  const lines = [
    "---",
    "type: wiki-correction",
    `target: ${yamlScalar(target)}`,
    `mode: ${mode}`,
    `base_hash: ${baseHash}`,
  ];
  if (addedNewline) lines.push("proposed_trailing_newline: false");
  // The base the client edited from is the contract. When disk moved on since,
  // the current hash rides along so ingest can see the edit started stale.
  if (diskHash && diskHash !== baseHash) lines.push(`disk_hash: ${diskHash}`);
  lines.push(`created: ${created}`, "source: vellum", "---", "", "## Proposed page", "", `${fence}markdown`, `${body}${fence}`, "");
  const trimmedNote = String(note || "").trim();
  if (trimmedNote) lines.push("## Note", "", trimmedNote, "");
  return lines.join("\n");
}

// A plain path is written bare (`target: wiki/a/b.md`) so a line parser reads
// it as is. Anything YAML would misread (spaces, `#`, `: `, quotes, a leading
// indicator) is JSON-quoted, which YAML also accepts.
export function yamlScalar(value) {
  const text = String(value);
  return /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(text) ? text : JSON.stringify(text);
}

// Resolve the base the edit started from. The client sends either the hash of
// the page it loaded (baseHash or the editor's baseRevision) or that text.
export function resolveBaseHash({ baseHash, baseRevision, baseText } = {}) {
  const hash = typeof baseHash === "string" && baseHash ? baseHash : typeof baseRevision === "string" ? baseRevision : "";
  if (hash) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new WriteRefused("base hash must be sha256 hex", 400);
    return hash;
  }
  if (typeof baseText === "string") return sha256Hex(baseText);
  throw new WriteRefused("a wiki correction needs the base it was edited from (baseHash or baseText)", 400);
}

// Write a correction note for a wiki page. The wiki file is only read, for its
// current hash. Returns the vault-relative correction path.
export async function writeCorrection(vault, policy, { target, proposed, baseHash, mode = "suggest", note = "", now = new Date() }) {
  const targetRel = normalizeVaultPath(target);
  if (!targetRel.startsWith(`${policy.wikiDir}/`)) throw new WriteRefused("a correction must target a wiki page", 400);
  const cleanMode = mode === "direct" ? "direct" : "suggest";
  const diskHash = sha256Hex(await fs.readFile(path.join(path.resolve(vault), targetRel)));
  const iso = now.toISOString();
  const [date, time] = iso.split("T");
  const dir = `${policy.correctionsDir}/${date.replaceAll("-", "/")}`;
  const stem = `${time.slice(0, 8).replaceAll(":", "")}-${correctionSlug(targetRel)}`;

  // The correction itself must land inside the corrections folder's real tree
  // and never in the wiki, whatever symlinks sit along the way.
  const realCorrections = await realDir(vault, policy.correctionsDir.split("/")[0]);
  const realWiki = await realDir(vault, policy.wikiDir);
  const absDir = path.join(path.resolve(vault), dir);
  const realAbsDir = await realTarget(absDir);
  if (!within(realAbsDir, realCorrections) || withinFolded(realAbsDir, realWiki)) {
    throw new WriteRefused("corrections folder escapes raw/ through a symlink");
  }
  await fs.mkdir(absDir, { recursive: true });

  const contents = correctionMarkdown({ target: targetRel, mode: cleanMode, baseHash, diskHash, created: iso, proposed, note });
  for (let attempt = 1; attempt < 100; attempt += 1) {
    const name = attempt === 1 ? `${stem}.md` : `${stem}-${attempt}.md`;
    try {
      await fs.writeFile(path.join(absDir, name), contents, { flag: "wx" });
      return { path: `${dir}/${name}`, mode: cleanMode, baseHash, diskHash, baseMatches: diskHash === baseHash };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  throw new WriteRefused("could not name a correction note", 500);
}

// Split a command line into argv without a shell: whitespace separates words,
// single quotes are literal, double quotes allow \" and \\, and a backslash
// outside quotes escapes the next character. No globbing, no expansion.
export function splitArgv(command) {
  const args = [];
  let current = "";
  let started = false;
  let quote = "";
  const text = String(command || "");
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = "";
      else current += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = "";
      else if (ch === "\\" && (text[i + 1] === '"' || text[i + 1] === "\\")) current += text[++i];
      else current += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (ch === "\\" && i + 1 < text.length) {
      current += text[++i];
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) args.push(current);
      current = "";
      started = false;
    } else {
      current += ch;
      started = true;
    }
  }
  if (quote) throw new Error("unterminated quote in VELLUM_INGEST_TRIGGER");
  if (started) args.push(current);
  return args;
}

// Start the ingest trigger without waiting for it to finish. Only one trigger
// child runs at a time: a direct save made while one runs asks for a single
// rerun when it exits, so five quick saves start at most two runs and never
// two at once. The promise settles once the child has started (or failed to),
// so the caller can report "started", "queued" or "failed" truthfully. A
// failure is logged, never thrown, so the save still stands.
//   resolves "started" | "queued" | "failed" | "off"
export function triggerIngest(policy, correction, { spawnImpl = spawn, log = console.error } = {}) {
  if (!policy.ingestTrigger) return Promise.resolve("off");
  let argv;
  try {
    argv = splitArgv(policy.ingestTrigger);
  } catch (error) {
    log(`ingest: trigger not run: ${error.message}`);
    return Promise.resolve("failed");
  }
  if (!argv.length) return Promise.resolve("off");
  const state = policy.ingest || (policy.ingest = { running: false, rerun: null });
  if (state.running) {
    state.rerun = correction;
    log(`ingest: trigger running; coalesced ${correction.path} into one rerun`);
    return Promise.resolve("queued");
  }
  return startTrigger(argv, state, correction, spawnImpl, log);
}

function startTrigger(argv, state, correction, spawnImpl, log) {
  state.running = true;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    state.running = false;
    const next = state.rerun;
    state.rerun = null;
    if (next) startTrigger(argv, state, next, spawnImpl, log);
  };
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(argv[0], argv.slice(1), {
        shell: false,
        detached: true,
        stdio: "ignore",
        env: { ...process.env, VELLUM_CORRECTION: correction.path, VELLUM_CORRECTION_TARGET: correction.target },
      });
    } catch (error) {
      log(`ingest: trigger failed: ${error.message}`);
      finish();
      resolve("failed");
      return;
    }
    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.on?.("spawn", () => {
      log(`ingest: triggered ${argv[0]} for ${correction.path}`);
      settle("started");
    });
    child.on?.("error", (error) => {
      log(`ingest: trigger failed: ${error.message}`);
      settle("failed");
      finish();
    });
    child.on?.("exit", (code, signal) => {
      log(`ingest: trigger exited ${signal || code} for ${correction.path}`);
      settle("started");
      finish();
    });
    child.unref?.();
    // A stub without events (tests) counts as started.
    if (typeof child.on !== "function") {
      settle("started");
      finish();
    }
  });
}
