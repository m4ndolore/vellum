// Vault file API for the vellum proxy — the "documents live as real .md
// files in a folder" foundation. Local, single-user; no auth. Everything is
// sandboxed to VELLUM_VAULT (default ~/notes); paths that escape it are
// rejected. Only .md files are read/written.
//
//   GET  /api/files            -> { root, tree }  (folders + .md files)
//   GET  /api/file?path=a/b.md -> { path, content }
//   PUT  /api/file  { path, content }             -> { path, ok }  (autosave)
//   POST /api/file  { path }                      -> { path, created }  (new note)
//   POST /api/wiki/rename { path, to, title?, dryRun? } -> rename summary (server/rename.mjs)
//
// Writes follow server/write-policy.mjs: only VELLUM_WRITABLE folders (raw/ by
// default) are written. A PUT to a wiki page answers 202 with the correction
// note it wrote instead. Everything else is 403.

import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import {
  classifyWrite,
  createWritePolicy,
  resolveBaseHash,
  triggerIngest,
  writeCorrection,
  WriteRefused,
} from "./write-policy.mjs";
import { createRenamer, renameWikiPage } from "./rename.mjs";

const RAW = process.env.VELLUM_VAULT || "~/notes";
export const VAULT = path.resolve(RAW.startsWith("~") ? RAW.replace(/^~/, os.homedir()) : RAW);
export const POLICY = createWritePolicy();
export const RENAMER = createRenamer();

export function contentRevision(content) {
  return crypto.createHash("sha256").update(content).digest("hex");
}

const WELCOME = `# Welcome to Vellum

This is a real markdown file in your vault (\`${VAULT}\`). Edit it in Obsidian
or here — same files.

- **⌘⏎** — ask the AI on this sheet. Leave the instruction empty and it reads
  the passage and opens a question back to you (auto mode; toggle in the bar).
  Type an instruction and it writes an inline suggestion — **Tab** keeps it,
  **Esc** drops it.
- **⌘J** — the drawer: a thinking partner that reads this sheet.
- The sidebar is your vault. **New note** to start a doc; click any file to open.
`;

// Ensure the vault exists and has at least one note, so first run isn't empty.
export async function ensureVault() {
  await fs.mkdir(VAULT, { recursive: true });
  const entries = await fs.readdir(VAULT).catch(() => []);
  if (!entries.some((e) => e.endsWith(".md"))) {
    await fs.writeFile(path.join(VAULT, "welcome.md"), WELCOME, "utf8").catch(() => {});
  }
}

// Resolve a vault-relative path to an absolute one, refusing anything that
// escapes the vault (traversal, absolute paths, symlinked breakouts).
function resolveLexicallyInVault(rel) {
  if (typeof rel !== "string" || !rel.trim()) throw new Error("path required");
  const abs = path.resolve(VAULT, rel);
  if (abs !== VAULT && !abs.startsWith(VAULT + path.sep)) throw new Error("path escapes vault");
  return abs;
}

// Top-level symlinks in the vault root are treated as deliberate mount points
// (knowledge-base/raw -> ~/Dev/notes is the motivating case: the Obsidian vault
// lives outside the KB but is meant to be edited here). Their real targets are
// resolved once and allowed, so files underneath them pass the guard. Anything
// resolving outside both the vault and those declared roots is still refused,
// so `../` traversal and ad-hoc symlinks planted inside the tree do not escape.
async function vaultRoots() {
  const realVault = await fs.realpath(VAULT);
  const roots = [realVault];
  const entries = await fs.readdir(VAULT, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (!e.isSymbolicLink() || e.name.startsWith(".")) continue;
    const target = await fs.realpath(path.join(VAULT, e.name)).catch(() => null);
    if (!target) continue; // dangling link: nothing to allow
    const stat = await fs.stat(target).catch(() => null);
    if (stat?.isDirectory()) roots.push(target);
  }
  return roots;
}

function withinAny(real, roots) {
  return roots.some((r) => real === r || real.startsWith(r + path.sep));
}

async function assertRealPathInVault(abs, allowMissing = false) {
  const roots = await vaultRoots();
  let real;
  if (allowMissing) {
    real = path.join(await fs.realpath(path.dirname(abs)), path.basename(abs));
  } else {
    real = await fs.realpath(abs);
  }
  if (!withinAny(real, roots)) {
    throw new Error("path escapes vault through symlink");
  }
  return real;
}

function assertMd(rel) {
  if (!rel.toLowerCase().endsWith(".md")) throw new Error("only .md files");
}

// Recursively list folders and .md files, returning a nested tree. Hidden
// entries and node_modules-style noise are skipped.
async function readTree(absDir, relDir = "", seen = new Set()) {
  const out = [];
  // Guard against symlink cycles now that directory links are followed.
  const realDir = await fs.realpath(absDir).catch(() => absDir);
  if (seen.has(realDir)) return out;
  seen.add(realDir);
  const entries = await fs.readdir(absDir, { withFileTypes: true }).catch(() => []);
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name.startsWith(".")) continue;
    const rel = relDir ? `${relDir}/${e.name}` : e.name;
    // Follow directory symlinks: a dirent for a symlinked dir reports
    // isDirectory() === false, which previously hid the whole `raw/` tree.
    let isDir = e.isDirectory();
    if (!isDir && e.isSymbolicLink()) {
      const st = await fs.stat(path.join(absDir, e.name)).catch(() => null);
      isDir = !!st?.isDirectory();
    }
    if (isDir) {
      const children = await readTree(path.join(absDir, e.name), rel, seen);
      if (children.length) out.push({ type: "dir", name: e.name, path: rel, children });
    } else if (e.name.toLowerCase().endsWith(".md")) {
      out.push({ type: "file", name: e.name, path: rel });
    }
  }
  // Folders first, then files — both already alphabetical.
  return out.sort((a, b) => (a.type === b.type ? 0 : a.type === "dir" ? -1 : 1));
}

// Returns true if it handled the request.
export async function handleVault(req, res, urlPath, query, readBody, cors) {
  try {
    if (urlPath === "/api/files" && req.method === "GET") {
      const tree = await readTree(VAULT);
      return json(res, cors, 200, {
        root: VAULT,
        tree,
        writable: POLICY.writable,
        wiki: POLICY.wikiDir,
        canRename: !!RENAMER.command,
      });
    }

    if (urlPath === "/api/wiki/rename" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      return json(res, cors, 200, await renameWikiPage(VAULT, RENAMER, body));
    }

    if (urlPath === "/api/file" && req.method === "GET") {
      const rel = query.get("path") || "";
      assertMd(rel);
      const abs = resolveLexicallyInVault(rel);
      await assertRealPathInVault(abs);
      const content = await fs.readFile(abs, "utf8");
      const { mtimeMs } = await fs.stat(abs);
      return json(res, cors, 200, {
        path: rel,
        content,
        revision: contentRevision(content),
        mtime: Math.floor(mtimeMs),
      });
    }

    if (urlPath === "/api/file" && (req.method === "PUT" || req.method === "POST")) {
      const body = JSON.parse((await readBody(req)) || "{}");
      // The write policy decides first: a path under a writable root (raw/ by
      // default) is written as asked; an existing wiki page becomes a
      // correction note; anything else is refused with 403.
      const target = await classifyWrite(VAULT, body.path, POLICY, { create: req.method === "POST" });
      const rel = target.rel;
      const abs = target.abs;
      if (target.kind === "wiki") {
        const result = await saveWikiCorrection(rel, body);
        return json(res, cors, result.saved === "unchanged" ? 200 : 202, result);
      }
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await assertRealPathInVault(abs, true);
      if (req.method === "POST") {
        // Create-only: don't clobber an existing note.
        try {
          await fs.writeFile(abs, body.content ?? `# ${path.basename(rel, ".md")}\n\n`, { flag: "wx" });
        } catch (e) {
          if (e.code === "EEXIST") return json(res, cors, 409, { error: "exists", path: rel });
          throw e;
        }
        const content = await fs.readFile(abs, "utf8");
        const { mtimeMs } = await fs.stat(abs);
        return json(res, cors, 201, {
          path: rel,
          created: true,
          revision: contentRevision(content),
          mtime: Math.floor(mtimeMs),
        });
      }
      // Compare content revisions so clock skew and timestamp-preserving sync tools
      // cannot bypass the change guard.
      if (typeof body.baseRevision === "string" && body.baseRevision) {
        const currentContent = await fs.readFile(abs, "utf8").catch(() => null);
        if (currentContent !== null && contentRevision(currentContent) !== body.baseRevision) {
          const cur = await fs.stat(abs);
          return json(res, cors, 409, {
            error: "changed_on_disk",
            path: rel,
            revision: contentRevision(currentContent),
            mtime: Math.floor(cur.mtimeMs),
          });
        }
      }
      const content = body.content ?? "";
      const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.vellum-${process.pid}-${Date.now()}`);
      try {
        await fs.writeFile(tmp, content, { encoding: "utf8", flag: "wx" });
        await fs.rename(tmp, abs);
      } finally {
        await fs.unlink(tmp).catch(() => {});
      }
      const { mtimeMs } = await fs.stat(abs);
      return json(res, cors, 200, {
        path: rel,
        ok: true,
        revision: contentRevision(content),
        mtime: Math.floor(mtimeMs),
      });
    }

    return false;
  } catch (e) {
    const code = e instanceof WriteRefused ? e.statusCode : 400;
    const tag = code === 403 ? { code: "read_only" } : code === 428 ? { code: "wiki_read_only" } : {};
    json(res, cors, code, { error: String(e?.message || e), ...tag });
    return true;
  }
}

// Saving a wiki page writes a correction note under raw/corrections/ and
// leaves the page alone. mode: direct comes only from the client's explicit
// per-page unlock; it also starts the ingest trigger so the correction lands
// within minutes. A trigger failure is logged and does not fail the save.
//
// The client must say which mode it means. A save without a mode comes from a
// tab still running the old autosaving client; it is refused with 428 so that
// client shows "save failed" instead of filing a correction on every pause.
async function saveWikiCorrection(rel, body) {
  if (body.mode === undefined || body.mode === null || body.mode === "") {
    throw new WriteRefused("wiki pages are read-only here; reload Vellum to save edits as a correction", 428);
  }
  if (body.mode !== "suggest" && body.mode !== "direct") {
    throw new WriteRefused("mode must be suggest or direct", 400);
  }
  const baseHash = resolveBaseHash(body);
  const proposed = typeof body.content === "string" ? body.content : "";
  // Nothing changed: the text is the base it was edited from and the page on
  // disk. No note is written and no ingest starts.
  const diskHash = contentRevision(await fs.readFile(path.join(VAULT, rel)));
  if (contentRevision(proposed) === baseHash && baseHash === diskHash) {
    return { path: rel, ok: true, saved: "unchanged", revision: diskHash, message: "No changes to save" };
  }
  const correction = await writeCorrection(VAULT, POLICY, {
    target: rel,
    proposed,
    baseHash,
    mode: body.mode,
    note: typeof body.note === "string" ? body.note.slice(0, 4000) : "",
  });
  const ingest = correction.mode === "direct"
    ? await triggerIngest(POLICY, { path: correction.path, target: rel })
    : "off";
  const ingestTriggered = ingest === "started" || ingest === "queued";
  return {
    path: rel,
    ok: true,
    saved: "correction",
    correction: correction.path,
    mode: correction.mode,
    baseHash,
    baseMatches: correction.baseMatches,
    ingest,
    ingestTriggered,
    // The page itself did not change, so its revision is still the disk hash.
    revision: correction.diskHash,
    message: correction.mode !== "direct"
      ? "Saved as a correction for the next ingest"
      : ingestTriggered
        ? "Saved as a direct correction; ingest will apply it"
        : "Saved as a direct correction for the next ingest",
  };
}

// Writes the response and returns true, so callers can `return json(...)` to
// both respond and signal "handled" in one statement.
function json(res, cors, code, obj) {
  cors(res).writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
  return true;
}
