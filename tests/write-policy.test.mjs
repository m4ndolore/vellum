// The write policy end to end through the vault HTTP handler, on a vault laid
// out like the real one: wiki/ a plain folder, raw/ a symlink to the notes
// repo outside the vault. Covers the writable roots (A), wiki corrections (B),
// the direct-mode ingest trigger (C), and the path-escape cases.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vellum-policy-"));
const vault = path.join(tmp, "kb");
const notes = path.join(tmp, "notes");
const secret = path.join(tmp, "secret");
const marker = path.join(tmp, "ingest-marker.txt");
const triggerScript = path.join(tmp, "trigger.mjs");

const PAGE = "---\ntype: concept\n---\n\n# Page\n\nThe synthesis.\n";
const sha = (value) => crypto.createHash("sha256").update(value).digest("hex");

await fs.mkdir(path.join(vault, "wiki", "concepts"), { recursive: true });
await fs.mkdir(notes, { recursive: true });
await fs.mkdir(secret, { recursive: true });
await fs.writeFile(path.join(vault, "wiki", "concepts", "page.md"), PAGE);
await fs.writeFile(path.join(vault, "index.md"), "# Index\n");
await fs.writeFile(path.join(notes, "existing.md"), "# Existing\n");
await fs.writeFile(path.join(secret, "private.md"), "# private\n");
await fs.symlink(notes, path.join(vault, "raw"));
// Hostile links planted inside the writable tree and inside the wiki.
await fs.symlink(path.join(vault, "wiki"), path.join(notes, "towiki"));
await fs.symlink(secret, path.join(notes, "out"));
await fs.symlink(secret, path.join(vault, "wiki", "escape"));
await fs.writeFile(
  triggerScript,
  `import fs from "node:fs";\nfs.writeFileSync(process.argv[2], [process.argv.slice(3).join("|"), process.env.VELLUM_CORRECTION, process.env.VELLUM_CORRECTION_TARGET].join("\\n"));\n`,
);

process.env.VELLUM_VAULT = vault;
delete process.env.VELLUM_WRITABLE;
process.env.VELLUM_INGEST_TRIGGER = `'${process.execPath}' '${triggerScript}' '${marker}' "two words"`;
const { handleVault } = await import("../server/vault.mjs");
const policy = await import("../server/write-policy.mjs");

function makeRes() {
  return {
    statusCode: null,
    body: null,
    writeHead(code) {
      this.statusCode = code;
      return this;
    },
    end(chunk) {
      this.body = chunk ? JSON.parse(chunk) : null;
    },
  };
}
const cors = (r) => r;

async function call(method, payload) {
  const res = makeRes();
  await handleVault({ method }, res, "/api/file", new URLSearchParams(), async () => JSON.stringify(payload), cors);
  return res;
}

async function exists(p) {
  return fs.lstat(p).then(() => true, () => false);
}

async function wikiUnchanged() {
  assert.equal(await fs.readFile(path.join(vault, "wiki", "concepts", "page.md"), "utf8"), PAGE);
}

// ---- A: writable roots ----------------------------------------------------

test("writes under raw/ go through, including new folders behind the raw symlink", async () => {
  const put = await call("PUT", { path: "raw/existing.md", content: "# Edited\n" });
  assert.equal(put.statusCode, 200);
  assert.equal(await fs.readFile(path.join(notes, "existing.md"), "utf8"), "# Edited\n");

  const post = await call("POST", { path: "raw/daily/2026-10-01.md", content: "# Today\n" });
  assert.equal(post.statusCode, 201);
  assert.equal(await fs.readFile(path.join(notes, "daily", "2026-10-01.md"), "utf8"), "# Today\n");
});

test("writes outside the writable roots are refused with 403", async () => {
  for (const target of ["index.md", "new-at-root.md", ".vellum/x.md", "wingman/inbox/x.md", "daily/2026-10-01.md"]) {
    const res = await call("PUT", { path: target, content: "x" });
    assert.equal(res.statusCode, 403, target);
    assert.equal(res.body.code, "read_only");
  }
  assert.equal(await fs.readFile(path.join(vault, "index.md"), "utf8"), "# Index\n");
  assert.equal(await exists(path.join(vault, "new-at-root.md")), false);
  assert.equal(await exists(path.join(vault, ".vellum")), false);
});

test("traversal, absolute paths and backslashes are refused", async () => {
  const cases = [
    "../outside.md",
    "raw/../../outside.md",
    "raw/../index.md",
    "/etc/passwd.md",
    path.join(vault, "raw", "abs.md"),
    "C:/raw/x.md",
    "raw\\..\\index.md",
    "raw/x\0.md",
  ];
  for (const target of cases) {
    const res = await call("PUT", { path: target, content: "x" });
    assert.equal(res.statusCode, 403, JSON.stringify(target));
  }
  assert.equal(await exists(path.join(tmp, "outside.md")), false);
  assert.equal(await exists(path.join(notes, "abs.md")), false);
});

test("case tricks do not reach raw/ or wiki/ under another spelling", async () => {
  for (const target of ["RAW/x.md", "Raw/x.md", "WIKI/concepts/page.md", "Wiki/concepts/page.md", "raw/../WIKI/concepts/page.md"]) {
    const res = await call("PUT", { path: target, content: "x", baseText: PAGE });
    assert.equal(res.statusCode, 403, target);
  }
  await wikiUnchanged();
});

test("a symlink inside raw/ cannot write into the wiki or out of the vault", async () => {
  const toWiki = await call("PUT", { path: "raw/towiki/concepts/page.md", content: "hijack" });
  assert.equal(toWiki.statusCode, 403);
  await wikiUnchanged();

  const out = await call("PUT", { path: "raw/out/private.md", content: "hijack" });
  assert.equal(out.statusCode, 403);
  assert.equal(await fs.readFile(path.join(secret, "private.md"), "utf8"), "# private\n");

  // A new folder behind the escaping link must not be created on the way to
  // the refusal: the check runs before mkdir.
  const deep = await call("POST", { path: "raw/out/newdir/x.md", content: "x" });
  assert.equal(deep.statusCode, 403);
  assert.equal(await exists(path.join(secret, "newdir")), false);
});

test("VELLUM_WRITABLE takes a comma list, never honors wiki or escaping entries", () => {
  assert.deepEqual(policy.createWritePolicy({}).writable, ["raw"]);
  assert.deepEqual(policy.createWritePolicy({ VELLUM_WRITABLE: " raw , inbox/ " }).writable, ["raw", "inbox"]);
  assert.deepEqual(
    policy.createWritePolicy({ VELLUM_WRITABLE: "wiki,Wiki/x,../up,/etc,raw" }).writable,
    ["raw"],
  );
});

test("the file listing tells the client which folders are writable", async () => {
  const res = makeRes();
  await handleVault({ method: "GET" }, res, "/api/files", new URLSearchParams(), async () => "", cors);
  assert.deepEqual(res.body.writable, ["raw"]);
  assert.equal(res.body.wiki, "wiki");
});

// ---- B: wiki saves become corrections ---------------------------------------

function parseCorrection(text) {
  const fm = text.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(fm, "frontmatter");
  const fields = Object.fromEntries(
    fm[1].split("\n").map((line) => {
      const i = line.indexOf(":");
      const raw = line.slice(i + 1).trim();
      return [line.slice(0, i), raw.startsWith('"') ? JSON.parse(raw) : raw];
    }),
  );
  const open = text.match(/## Proposed page\n\n(~{4,})markdown\n/);
  assert.ok(open, "proposed page fence");
  const fence = open[1];
  const start = open.index + open[0].length;
  const end = text.indexOf(`\n${fence}\n`, start);
  return { fields, fence, proposed: text.slice(start, end + 1), rest: text.slice(end + fence.length + 2) };
}

test("saving a wiki page writes a correction and leaves the page alone", async () => {
  const proposed = "---\ntype: concept\n---\n\n# Page\n\nThe corrected synthesis.\n";
  const res = await call("PUT", { path: "wiki/concepts/page.md", mode: "suggest", content: proposed, baseRevision: sha(PAGE), note: "Fixes the date." });
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.saved, "correction");
  assert.equal(res.body.mode, "suggest");
  assert.equal(res.body.baseMatches, true);
  assert.equal(res.body.ingestTriggered, false);
  assert.equal(res.body.message, "Saved as a correction for the next ingest");
  assert.match(res.body.correction, /^raw\/corrections\/\d{4}\/\d{2}\/\d{2}\/\d{6}-concepts-page\.md$/);
  await wikiUnchanged();

  // raw/ is the notes repo, so the correction lands there and gets committed.
  const text = await fs.readFile(path.join(notes, res.body.correction.slice("raw/".length)), "utf8");
  const { fields, proposed: body, rest } = parseCorrection(text);
  assert.equal(fields.type, "wiki-correction");
  assert.equal(fields.target, "wiki/concepts/page.md");
  assert.equal(fields.mode, "suggest");
  assert.equal(fields.base_hash, sha(PAGE));
  assert.equal(fields.source, "vellum");
  assert.ok(!Number.isNaN(Date.parse(fields.created)));
  assert.equal(fields.disk_hash, undefined);
  assert.equal(body, proposed);
  assert.match(rest, /^\n## Note\n\nFixes the date\.\n$/);
});

test("the client may send the base text instead of its hash", async () => {
  const res = await call("PUT", { path: "wiki/concepts/page.md", mode: "suggest", content: "# New\n", baseText: PAGE });
  assert.equal(res.statusCode, 202);
  const text = await fs.readFile(path.join(vault, res.body.correction), "utf8");
  assert.equal(parseCorrection(text).fields.base_hash, sha(PAGE));
});

test("a stale base is recorded as given, with the disk hash beside it", async () => {
  const stale = "# Page\n\nWhat the page said an hour ago.\n";
  const res = await call("PUT", { path: "wiki/concepts/page.md", mode: "suggest", content: "# New\n", baseText: stale });
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.baseMatches, false);
  const { fields } = parseCorrection(await fs.readFile(path.join(vault, res.body.correction), "utf8"));
  assert.equal(fields.base_hash, sha(stale));
  assert.equal(fields.disk_hash, sha(PAGE));
});

test("a wiki save needs a base, a real page, and stays inside the wiki", async () => {
  assert.equal((await call("PUT", { path: "wiki/concepts/page.md", mode: "suggest", content: "x" })).statusCode, 400);
  assert.equal((await call("PUT", { path: "wiki/concepts/page.md", mode: "suggest", content: "x", baseHash: "not-hex" })).statusCode, 400);
  assert.equal((await call("PUT", { path: "wiki/concepts/missing.md", mode: "suggest", content: "x", baseText: "" })).statusCode, 404);
  assert.equal((await call("POST", { path: "wiki/concepts/new.md", mode: "suggest", content: "x" })).statusCode, 403);
  assert.equal((await call("PUT", { path: "wiki/escape/private.md", mode: "suggest", content: "x", baseText: "" })).statusCode, 403);
  assert.equal(await exists(path.join(vault, "wiki", "concepts", "new.md")), false);
  assert.equal(await fs.readFile(path.join(secret, "private.md"), "utf8"), "# private\n");
  await wikiUnchanged();
});

test("raw/../wiki normalizes to the wiki page and still only writes a correction", async () => {
  const res = await call("PUT", { path: "raw/../wiki/concepts/page.md", mode: "suggest", content: "# sneaky\n", baseText: PAGE });
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.path, "wiki/concepts/page.md");
  await wikiUnchanged();
});

test("two saves in the same second get distinct correction notes", async () => {
  const now = new Date("2026-10-01T12:34:56.000Z");
  const p = policy.createWritePolicy({});
  const a = await policy.writeCorrection(vault, p, { target: "wiki/concepts/page.md", proposed: "a", baseHash: sha(PAGE), now });
  const b = await policy.writeCorrection(vault, p, { target: "wiki/concepts/page.md", proposed: "b", baseHash: sha(PAGE), now });
  assert.equal(a.path, "raw/corrections/2026/10/01/123456-concepts-page.md");
  assert.equal(b.path, "raw/corrections/2026/10/01/123456-concepts-page-2.md");
});

test("the fence is longer than any tilde fence inside the proposed page", async () => {
  assert.equal(policy.fenceFor("plain text"), "~~~~");
  assert.equal(policy.fenceFor("~~~\ncode\n~~~"), "~~~~");
  assert.equal(policy.fenceFor("~~~~\ncode\n~~~~"), "~~~~~");
  assert.equal(policy.fenceFor("```\nx\n```\n~~~~~~~~\ny\n~~~~~~~~"), "~~~~~~~~~");

  const proposed = "# Page\n\n~~~~~~ markdown\n~~~~\ninner\n~~~~\n~~~~~~\n\n```js\nx()\n```\n";
  const res = await call("PUT", { path: "wiki/concepts/page.md", mode: "suggest", content: proposed, baseText: PAGE });
  const parsed = parseCorrection(await fs.readFile(path.join(vault, res.body.correction), "utf8"));
  assert.equal(parsed.fence, "~~~~~~~");
  assert.equal(parsed.proposed, proposed, "the proposed page round-trips intact");
});

// ---- C: explicit direct mode -------------------------------------------------

test("mode direct writes a direct correction and fires the ingest trigger", async () => {
  await fs.rm(marker, { force: true });
  const res = await call("PUT", { path: "wiki/concepts/page.md", content: "# Direct\n", baseText: PAGE, mode: "direct" });
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.mode, "direct");
  assert.equal(res.body.ingestTriggered, true);
  await wikiUnchanged();
  const { fields } = parseCorrection(await fs.readFile(path.join(vault, res.body.correction), "utf8"));
  assert.equal(fields.mode, "direct");

  // Fire-and-forget: the response came back before the trigger finished.
  let written = "";
  for (let i = 0; i < 100 && !written; i += 1) {
    written = await fs.readFile(marker, "utf8").catch(() => "");
    if (!written) await new Promise((r) => setTimeout(r, 50));
  }
  const [args, correction, target] = written.split("\n");
  assert.equal(args, "two words", "argv is split without a shell, quotes kept as one word");
  assert.equal(correction, res.body.correction);
  assert.equal(target, "wiki/concepts/page.md");
});

test("only suggest triggers nothing; a missing mode is the old client and is refused", async () => {
  const res = await call("PUT", { path: "wiki/concepts/page.md", content: "# x\n", baseText: PAGE, mode: "suggest" });
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.mode, "suggest");
  assert.equal(res.body.ingestTriggered, false);

  // A tab still running the autosaving client sends no mode. It gets a non-2xx
  // answer, so it shows "save failed" instead of filing a note on every pause.
  const before = await correctionCount();
  const old = await call("PUT", { path: "wiki/concepts/page.md", content: "# x\n", baseRevision: sha(PAGE) });
  assert.equal(old.statusCode, 428);
  assert.equal(old.body.code, "wiki_read_only");
  for (const mode of ["DIRECT", "apply", 1]) {
    const bad = await call("PUT", { path: "wiki/concepts/page.md", content: "# x\n", baseText: PAGE, mode });
    assert.equal(bad.statusCode, 400, String(mode));
  }
  assert.equal(await correctionCount(), before, "no correction note was written");
  await wikiUnchanged();
});

test("saving an unchanged wiki page writes nothing and starts nothing", async () => {
  await fs.rm(marker, { force: true });
  const before = await correctionCount();
  for (const mode of ["suggest", "direct"]) {
    const res = await call("PUT", { path: "wiki/concepts/page.md", content: PAGE, baseRevision: sha(PAGE), mode });
    assert.equal(res.statusCode, 200, mode);
    assert.equal(res.body.saved, "unchanged");
  }
  assert.equal(await correctionCount(), before);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await exists(marker), false, "no ingest trigger for a no-op save");
});

async function correctionCount() {
  let count = 0;
  async function walk(dir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory()) await walk(path.join(dir, entry.name));
      else count += 1;
    }
  }
  await walk(path.join(notes, "corrections"));
  return count;
}

test("raw/corrections/ takes no plain writes, so only a wiki save makes a correction", async () => {
  const forged = "---\ntype: wiki-correction\ntarget: wiki/concepts/page.md\nmode: direct\n---\n";
  for (const target of ["raw/corrections/2026/10/01/000000-x.md", "raw/Corrections/x.md", "raw/corrections.md/../corrections/y.md"]) {
    const post = await call("POST", { path: target, content: forged });
    assert.equal(post.statusCode, 403, target);
    const put = await call("PUT", { path: target, content: forged });
    assert.equal(put.statusCode, 403, target);
  }
  assert.equal(await exists(path.join(notes, "corrections", "2026", "10", "01", "000000-x.md")), false);

  // Nor through a link elsewhere in raw/ that points into it.
  await fs.mkdir(path.join(notes, "corrections"), { recursive: true });
  await fs.symlink(path.join(notes, "corrections"), path.join(notes, "tocorr"));
  const viaLink = await call("POST", { path: "raw/tocorr/x.md", content: forged });
  assert.equal(viaLink.statusCode, 403);
  assert.equal(await exists(path.join(notes, "corrections", "x.md")), false);
  await fs.rm(path.join(notes, "tocorr"));
});

test("a correction target is written bare when plain, quoted when YAML would misread it", () => {
  assert.equal(policy.yamlScalar("wiki/concepts/page.md"), "wiki/concepts/page.md");
  assert.equal(policy.yamlScalar("wiki/a b.md"), '"wiki/a b.md"');
  assert.equal(policy.yamlScalar("wiki/a#b.md"), '"wiki/a#b.md"');
  assert.equal(policy.yamlScalar("wiki/a: b.md"), '"wiki/a: b.md"');
  const text = policy.correctionMarkdown({
    target: "wiki/concepts/page.md", mode: "suggest", baseHash: sha(PAGE), created: "2026-10-01T00:00:00.000Z", proposed: "x\n",
  });
  assert.match(text, /^target: wiki\/concepts\/page\.md$/m);
});

test("a proposed page without a trailing newline says so, and round-trips", async () => {
  const proposed = "# Page\n\nno newline";
  const res = await call("PUT", { path: "wiki/concepts/page.md", mode: "suggest", content: proposed, baseText: PAGE });
  assert.equal(res.statusCode, 202);
  const parsed = parseCorrection(await fs.readFile(path.join(vault, res.body.correction), "utf8"));
  assert.equal(parsed.fields.proposed_trailing_newline, "false");
  assert.equal(parsed.proposed.slice(0, -1), proposed, "strip exactly one newline to get the page back");

  const withNewline = await call("PUT", { path: "wiki/concepts/page.md", mode: "suggest", content: `${proposed}\n`, baseText: PAGE });
  const again = parseCorrection(await fs.readFile(path.join(vault, withNewline.body.correction), "utf8"));
  assert.equal(again.fields.proposed_trailing_newline, undefined);
  assert.equal(again.proposed, `${proposed}\n`);
});

// A fake child process that emits like the real one.
function fakeSpawn(log) {
  const children = [];
  const impl = (cmd, args, opts) => {
    const handlers = {};
    const child = {
      on(event, fn) { handlers[event] = fn; return child; },
      unref() {},
      emit(event, ...rest) { handlers[event]?.(...rest); },
      env: opts.env,
    };
    children.push(child);
    log.push(`spawn ${opts.env.VELLUM_CORRECTION}`);
    queueMicrotask(() => child.emit("spawn"));
    return child;
  };
  return { impl, children };
}

test("a failing trigger is reported as failed, logged, and does not throw", async () => {
  const logs = [];
  const p = { ...policy.createWritePolicy({}), ingestTrigger: "/nonexistent/ingest-now --fast" };
  assert.equal(await policy.triggerIngest(p, { path: "raw/corrections/x.md", target: "wiki/x.md" }, { log: (m) => logs.push(m) }), "failed");
  assert.ok(logs.some((m) => /trigger failed/.test(m)), logs.join("\n"));
  assert.equal(p.ingest.running, false, "a failed start frees the slot");

  const throwing = () => { throw new Error("spawn blew up"); };
  assert.equal(await policy.triggerIngest(p, { path: "a", target: "b" }, { spawnImpl: throwing, log: () => {} }), "failed");
  const unset = { ...p, ingestTrigger: "" };
  assert.equal(await policy.triggerIngest(unset, { path: "a", target: "b" }, { log: () => {} }), "off");
});

test("a failing trigger through the API reports ingestTriggered false", async () => {
  const { POLICY } = await import("../server/vault.mjs");
  const saved = POLICY.ingestTrigger;
  POLICY.ingestTrigger = "/nonexistent/ingest-now";
  try {
    const res = await call("PUT", { path: "wiki/concepts/page.md", mode: "direct", content: "# Direct again\n", baseText: PAGE });
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.ingest, "failed");
    assert.equal(res.body.ingestTriggered, false);
    assert.equal(res.body.message, "Saved as a direct correction for the next ingest");
  } finally {
    POLICY.ingestTrigger = saved;
  }
});

test("quick direct saves run one trigger at a time and coalesce into one rerun", async () => {
  const log = [];
  const { impl, children } = fakeSpawn(log);
  const p = { ...policy.createWritePolicy({}), ingestTrigger: "ingest-now" };
  const opts = { spawnImpl: impl, log: () => {} };
  assert.equal(await policy.triggerIngest(p, { path: "c1", target: "wiki/x.md" }, opts), "started");
  assert.equal(await policy.triggerIngest(p, { path: "c2", target: "wiki/x.md" }, opts), "queued");
  assert.equal(await policy.triggerIngest(p, { path: "c3", target: "wiki/x.md" }, opts), "queued");
  assert.equal(children.length, 1, "no second child while the first runs");

  children[0].emit("exit", 0, null);
  assert.equal(children.length, 2, "one rerun after the first exits");
  assert.equal(children[1].env.VELLUM_CORRECTION, "c3", "the rerun carries the latest correction");
  await new Promise((r) => setTimeout(r, 0));
  children[1].emit("exit", 0, null);
  assert.equal(children.length, 2, "nothing more was pending");
  assert.equal(p.ingest.running, false);
});

test("the trigger command splits like argv, with no shell features", () => {
  assert.deepEqual(policy.splitArgv(`ingest "two words" 'single $HOME' back\\ slash`), ["ingest", "two words", "single $HOME", "back slash"]);
  assert.deepEqual(policy.splitArgv("run; rm -rf / && $(whoami) | cat"), ["run;", "rm", "-rf", "/", "&&", "$(whoami)", "|", "cat"]);
  assert.deepEqual(policy.splitArgv(`a "" b`), ["a", "", "b"]);
  assert.throws(() => policy.splitArgv(`ingest "unterminated`), /unterminated/);
});

test.after(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});
