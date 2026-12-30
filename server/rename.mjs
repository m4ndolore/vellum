// Renaming a wiki page from Vellum.
//
//   POST /api/wiki/rename { path, to, title?, mentions?, dryRun? }
//     -> 200 { from, to, changed, commit, pushed, dryRun }
//
// Vellum never writes wiki/ (server/write-policy.mjs). A rename is not a page
// edit either: it moves a file and rewrites links on many pages, so it runs as
// the knowledge-base's own deterministic command, VELLUM_RENAME_CMD (kb-rename
// on the server, from dotfiles kb-ingest.nix). That command renames in the
// ingest clone, commits and pushes; the bare repo's post-receive updates the
// hub checkout this vault mounts before the push returns, then starts the
// sync to gbrain and Anymouse.
//
//   VELLUM_RENAME_CMD  command run without a shell, with
//                      OLD NEW [--title T] [--no-mentions] [--dry-run] --json
//                      appended. Unset: renames answer 501.
//
// One rename runs at a time; a second answers 409. kb-rename's exit codes map
// to HTTP: 1 refused -> 400, 2 usage -> 400, 3 git failed -> 502, 4 the
// ingest lock is busy -> 409.

import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { normalizeVaultPath, splitArgv, WriteRefused, WIKI_DIR } from "./write-policy.mjs";

const SLUG = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const TIMEOUT_MS = 180_000;

export function createRenamer(env = process.env) {
  return { command: String(env.VELLUM_RENAME_CMD || "").trim(), running: false };
}

// The destination as a vault-relative wiki path. A bare slug stays in the
// page's folder; a path must sit under wiki/. Only plain file names: the
// knowledge base links pages by path, so spaces and odd characters are out.
export function renameDestination(fromRel, to) {
  const raw = String(to || "").trim().replace(/\.md$/i, "");
  if (!raw) throw new WriteRefused("new file name required", 400);
  let rel;
  if (raw.includes("/")) {
    rel = normalizeVaultPath(`${raw}.md`);
  } else {
    if (!SLUG.test(raw)) throw new WriteRefused("file name may use only letters, digits, '-', '_' and '.'", 400);
    rel = path.posix.join(path.posix.dirname(fromRel), `${raw}.md`);
  }
  if (!rel.startsWith(`${WIKI_DIR}/`)) throw new WriteRefused("a wiki page must stay under wiki/", 400);
  if (!rel.split("/").every((part) => SLUG.test(part))) {
    throw new WriteRefused("folder and file names may use only letters, digits, '-', '_' and '.'", 400);
  }
  if (rel === fromRel) throw new WriteRefused("the new name is the same as the old one", 400);
  return rel;
}

export async function renameWikiPage(vault, renamer, body, { spawnImpl = spawn, timeoutMs = TIMEOUT_MS } = {}) {
  if (!renamer.command) throw new WriteRefused("renaming is not set up on this server (VELLUM_RENAME_CMD)", 501);
  const fromRel = normalizeVaultPath(String(body?.path || ""));
  if (!fromRel.startsWith(`${WIKI_DIR}/`) || !fromRel.toLowerCase().endsWith(".md")) {
    throw new WriteRefused("only wiki pages can be renamed here", 400);
  }
  try {
    await fs.access(path.join(path.resolve(vault), fromRel));
  } catch {
    throw new WriteRefused(`${fromRel} not found`, 404);
  }
  const toRel = renameDestination(fromRel, body?.to);
  const title = typeof body?.title === "string" ? body.title.trim() : "";
  if (title.length > 200 || /[\n\r\0]/.test(title)) throw new WriteRefused("title must be one line", 400);

  let argv;
  try {
    argv = splitArgv(renamer.command);
  } catch (error) {
    throw new WriteRefused(`VELLUM_RENAME_CMD: ${error.message}`, 500);
  }
  if (!argv.length) throw new WriteRefused("renaming is not set up on this server (VELLUM_RENAME_CMD)", 501);
  const args = [...argv.slice(1), fromRel, toRel];
  if (title) args.push("--title", title);
  if (body?.mentions === false) args.push("--no-mentions");
  if (body?.dryRun) args.push("--dry-run");
  args.push("--json");

  if (renamer.running) throw new WriteRefused("another rename is running; try again in a moment", 409);
  renamer.running = true;
  try {
    const { code, stdout, stderr } = await run(spawnImpl, argv[0], args, timeoutMs);
    const result = lastJson(stdout);
    if (code === 0 && result && !result.error) {
      return {
        from: result.from,
        to: result.to,
        changed: Array.isArray(result.changed) ? result.changed : [],
        commit: result.commit ?? null,
        pushed: !!result.pushed,
        dryRun: !!body?.dryRun,
      };
    }
    const message = result?.error || stderr.trim().split("\n").pop() || `rename failed (exit ${code})`;
    const status = code === 4 ? 409 : code === 1 || code === 2 ? 400 : 502;
    throw new WriteRefused(message, status);
  } finally {
    renamer.running = false;
  }
}

function lastJson(stdout) {
  const lines = String(stdout).trim().split("\n").reverse();
  for (const line of lines) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object") return value;
    } catch {
      // not JSON; keep looking
    }
  }
  return null;
}

function run(spawnImpl, command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(command, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      reject(new WriteRefused(`rename command failed to start: ${error.message}`, 502));
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stderr?.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill?.("SIGTERM");
      reject(new WriteRefused("rename timed out", 504));
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new WriteRefused(`rename command failed to start: ${error.message}`, 502));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}
