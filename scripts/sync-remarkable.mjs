#!/usr/bin/env node
// Pull new handwriting off the reMarkable 2 and land it in the vault.
//
// Two sources, one destination (the Vellum vault = the knowledge base):
//   1. Stock-notes pages — every new/changed xochitl page thumbnail is
//      transcribed through the existing /api/handwriting intake and written
//      under raw/handwriting/ (the KB auto-sync pipeline takes it from there).
//   2. Pad dialogues — new (transcript, reply) turns from g-pad's
//      /home/root/g-pad-data/memories/index.tsv (and, until it is gone, the
//      retired riddle's /home/root/riddle-data/memories/index.tsv) are
//      appended as dated dialogue notes under raw/handwriting/. No server
//      needed.
//
// Safe to run on a timer: exits quietly when the tablet is unreachable, and
// the FIRST run only baselines (records what exists, ingests nothing) so a
// backlog of old notebooks never floods the vision model. Use
// --backfill <days> on the first run to also ingest recent pages.
//
// usage: node scripts/sync-remarkable.mjs [--backfill <days>] [--dry-run]

import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const VAULT = process.env.VELLUM_VAULT || path.join(process.env.HOME || ".", "notes");
const VELLUM_URL = (process.env.VELLUM_URL || "http://127.0.0.1:8787").replace(/\/$/, "");
// Reachability: tries each host in order — USB first, then Wi-Fi. Add a
// `Host rm2-wifi` entry to ~/.ssh/config (the tablet's LAN IP, same key) and
// the sync goes cordless whenever the tablet is awake on Wi-Fi.
const HOSTS = (process.env.RM2_HOSTS || "rm2,rm2-wifi").split(",").map((h) => h.trim());
let HOST = null;
// RM2_SSH_CONFIG points ssh and scp at a config file this job owns. On a host
// managed by home-manager ~/.ssh/config is a symlink into the read-only Nix store (home-manager), so the
// host entry cannot live there. Empty by default: the laptop uses ~/.ssh/config.
const SSH_CONFIG = process.env.RM2_SSH_CONFIG || "";
const sshConfigArgs = SSH_CONFIG ? ["-F", SSH_CONFIG] : [];
const sshArgs = (host = HOST) => [...sshConfigArgs, "-o", "ConnectTimeout=5", "-o", "BatchMode=yes", host];
const XOCHITL = "/home/root/.local/share/remarkable/xochitl";
// Each memory file keeps its own line count in state.dialogueLinesByPath, so
// reading a second file never skips or replays the first. The legacy single
// counter (state.dialogueLines) belonged to the riddle file.
const RIDDLE_MEMORIES = "/home/root/riddle-data/memories/index.tsv";
const MEMORY_SOURCES = [
  { path: "/home/root/g-pad-data/memories/index.tsv", label: "g-pad (reMarkable 2)" },
  { path: RIDDLE_MEMORIES, label: "riddle (reMarkable 2)" },
];
const IMAGES_DIR = path.join(VAULT, ".vellum", "handwriting-images");
const STATE_PATH = path.join(VAULT, ".vellum", "rm2-sync-state.json");
const RAW_DIR = path.join(VAULT, "raw", "handwriting");
const MAX_PAGES_PER_RUN = 25;
const TZ = "Pacific/Honolulu";

const dryRun = process.argv.includes("--dry-run");
const backfillIdx = process.argv.indexOf("--backfill");
const backfillDays = backfillIdx > -1 ? Number(process.argv[backfillIdx + 1]) : 0;

main().catch((e) => {
  console.error(`rm2-sync: ${e.message}`);
  process.exit(1);
});

async function main() {
  if (!(await tabletUp())) {
    console.log("rm2-sync: tablet unreachable; nothing to do");
    return;
  }
  const state = await loadState();
  const firstRun = !state.baselinedAt;

  await syncPages(state, firstRun);
  await syncDialogues(state);

  if (firstRun) state.baselinedAt = new Date().toISOString();
  if (!dryRun) await saveState(state);
}

async function tabletUp() {
  for (const host of HOSTS) {
    try {
      await exec("ssh", [...sshArgs(host), "true"], { timeout: 8000 });
      HOST = host;
      if (host !== HOSTS[0]) console.log(`rm2-sync: using ${host}`);
      return true;
    } catch {}
  }
  return false;
}

// ---- source 1: stock-notes pages -----------------------------------------

async function syncPages(state, firstRun) {
  const inventory = await listTabletPages();
  const cutoff = backfillDays > 0 ? Date.now() / 1000 - backfillDays * 86400 : null;
  const pending = [];
  for (const page of inventory) {
    const known = state.pages[page.uuid];
    if (known === page.mtime) continue;
    if (firstRun && (cutoff === null || page.mtime < cutoff)) {
      state.pages[page.uuid] = page.mtime; // baseline without ingesting
      continue;
    }
    pending.push(page);
  }
  pending.sort((a, b) => a.mtime - b.mtime);
  const batch = pending.slice(0, MAX_PAGES_PER_RUN);
  if (pending.length > batch.length) {
    console.log(`rm2-sync: ${pending.length - batch.length} page(s) deferred to next run`);
  }
  if (!batch.length) {
    console.log("rm2-sync: no new pages");
    return;
  }
  if (!(await serverUp())) {
    console.log(`rm2-sync: ${batch.length} new page(s) but the Vellum server is down — will retry next run`);
    return;
  }
  await fs.mkdir(IMAGES_DIR, { recursive: true });
  for (const page of batch) {
    const day = dateOf(page.mtime);
    const stamp = new Date(page.mtime * 1000).toISOString().replace(/[:.]/g, "-");
    const local = path.join(IMAGES_DIR, `${stamp}-${slug(page.notebook)}-${page.uuid.slice(0, 8)}.png`);
    const source = `${page.notebook} — reMarkable ${day}`;
    if (dryRun) {
      console.log(`rm2-sync: would ingest ${source}`);
      continue;
    }
    try {
      await exec("scp", [...sshConfigArgs, "-O", `${HOST}:${XOCHITL}/${page.remote}`, local], { timeout: 30000 });
      const { stdout } = await exec("node", [
        path.join(path.dirname(new URL(import.meta.url).pathname), "ingest-handwriting.mjs"),
        local,
        source,
      ], { timeout: 180000 });
      state.pages[page.uuid] = page.mtime;
      console.log(`rm2-sync: ingested ${source} -> ${stdout.trim()}`);
    } catch (e) {
      console.error(`rm2-sync: FAILED ${source}: ${e.message} (will retry next run)`);
    }
  }
}

async function listTabletPages() {
  const script = `
    cd ${XOCHITL} 2>/dev/null || exit 0
    for m in *.metadata; do
      [ -f "$m" ] || continue
      u="\${m%.metadata}"
      grep -q '"type": *"DocumentType"' "$m" || continue
      grep -q '"deleted": *true' "$m" && continue
      name=$(sed -n 's/.*"visibleName": *"\\(.*\\)".*/\\1/p' "$m" | head -n 1)
      [ -d "$u.thumbnails" ] || continue
      for p in "$u.thumbnails"/*.png; do
        [ -f "$p" ] || continue
        echo "$(stat -c %Y "$p")|$u|$p|$name"
      done
    done`;
  const { stdout } = await exec("ssh", [...sshArgs(), script], { timeout: 30000 });
  return stdout.trim().split("\n").filter(Boolean).map((line) => {
    const [mtime, nb, remote, notebook] = line.split("|");
    return {
      mtime: Number(mtime),
      uuid: path.basename(remote, ".png"),
      remote,
      notebook: notebook || nb,
    };
  });
}

async function serverUp() {
  try {
    const r = await fetch(`${VELLUM_URL}/api/health`, { signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch {
    return false;
  }
}

// ---- source 2: pad diary dialogues ---------------------------------------

async function syncDialogues(state) {
  state.dialogueLinesByPath ||= {};
  if (state.dialogueLines && !(RIDDLE_MEMORIES in state.dialogueLinesByPath)) {
    state.dialogueLinesByPath[RIDDLE_MEMORIES] = state.dialogueLines;
  }
  delete state.dialogueLines;
  for (const source of MEMORY_SOURCES) await syncDialogueFile(state, source);
}

async function syncDialogueFile(state, { path: tsvPath, label }) {
  let tsv;
  try {
    const { stdout } = await exec("ssh", [...sshArgs(), `cat ${tsvPath} 2>/dev/null`], { timeout: 15000 });
    tsv = stdout;
  } catch {
    return;
  }
  const lines = tsv.split("\n").filter(Boolean);
  if (!lines.length) return;
  const seen = state.dialogueLinesByPath[tsvPath] || 0;
  // The pad rewrites index.tsv when it prunes memories; a shorter file means
  // the count no longer lines up, so start over from its current end.
  if (lines.length < seen) {
    console.log(`rm2-sync: ${tsvPath} shrank (${seen} -> ${lines.length}); rebaselining`);
    state.dialogueLinesByPath[tsvPath] = lines.length;
    return;
  }
  const fresh = lines.slice(seen);
  if (!fresh.length) {
    console.log(`rm2-sync: no new dialogue turns in ${tsvPath}`);
    return;
  }
  if (dryRun) {
    console.log(`rm2-sync: would import ${fresh.length} dialogue turn(s) from ${tsvPath}`);
    return;
  }
  await fs.mkdir(RAW_DIR, { recursive: true });
  for (const line of fresh) {
    const [id, transcript = "", reply = ""] = line.split("\t").map(unescapeTsv);
    const when = Number(id);
    if (!when) continue;
    const day = dateOf(when);
    const time = new Date(when * 1000).toLocaleTimeString("en-US", {
      timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false,
    });
    const file = path.join(RAW_DIR, `${day}-diary-dialogue.md`);
    const exists = await fs.access(file).then(() => true, () => false);
    const header = exists ? "" : [
      "---",
      "type: diary-dialogue",
      `source: ${label}`,
      `date: ${day}`,
      "---",
      "",
      `# Diary dialogue — ${day}`,
      "",
    ].join("\n");
    // The pad sometimes logs a reply against an empty transcript (handwriting
    // that never made it through recognition). Say so, rather than leaving a
    // reply hanging under a blank line as if the question were lost here.
    const asked = transcript.trim() || "_(no transcript recorded on the tablet)_";
    const entry = `${header}## ${time}\n\n${asked}\n\n**The Partner:** ${reply.trim()}\n\n`;
    await fs.appendFile(file, entry);
  }
  state.dialogueLinesByPath[tsvPath] = lines.length;
  console.log(`rm2-sync: imported ${fresh.length} dialogue turn(s) from ${tsvPath}`);
}

function unescapeTsv(s) {
  let out = "";
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] !== "\\") { out += s[i]; continue; }
    const next = s[i + 1];
    out += next === "n" ? "\n" : next === "t" ? "\t" : next === "\\" ? "\\" : next ?? "";
    i += 1;
  }
  return out;
}

// ---- state ---------------------------------------------------------------

async function loadState() {
  try {
    return { pages: {}, dialogueLinesByPath: {}, ...JSON.parse(await fs.readFile(STATE_PATH, "utf8")) };
  } catch {
    return { pages: {}, dialogueLinesByPath: {}, baselinedAt: null };
  }
}

async function saveState(state) {
  await fs.mkdir(path.dirname(STATE_PATH), { recursive: true });
  const tmp = `${STATE_PATH}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(state, null, 2));
  await fs.rename(tmp, STATE_PATH);
}

function dateOf(unixSeconds) {
  return new Date(unixSeconds * 1000).toLocaleDateString("en-CA", { timeZone: TZ });
}

function slug(s) {
  return (s || "notebook").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
}
