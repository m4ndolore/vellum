// The Rename action end to end through the vault HTTP handler, with
// VELLUM_RENAME_CMD pointing at a fake kb-rename that records its argv and
// answers like the real one (dotfiles scripts/kb-rename.sh).

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vellum-rename-"));
const vault = path.join(tmp, "kb");
const argvLog = path.join(tmp, "argv.json");
const fake = path.join(tmp, "fake-kb-rename.mjs");

await fs.mkdir(path.join(vault, "wiki", "people"), { recursive: true });
await fs.mkdir(path.join(vault, "raw"), { recursive: true });
await fs.writeFile(path.join(vault, "wiki", "people", "jordan-avery.md"), "---\ntitle: Jordan Avery\n---\n");
await fs.writeFile(path.join(vault, "raw", "note.md"), "# note\n");
// FAKE_EXIT picks the exit code; FAKE_ERROR the refusal text.
await fs.writeFile(
  fake,
  `import fs from "node:fs";
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args));
const code = Number(process.env.FAKE_EXIT || 0);
if (code) {
  console.log(JSON.stringify({ error: process.env.FAKE_ERROR || "refused", code }));
  process.exit(code);
}
const [from, to] = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--title");
const dry = args.includes("--dry-run");
console.log("noise before the summary");
console.log(JSON.stringify({ from, to, changed: [to, "index.md"], dry_run: dry, commit: dry ? null : "abc1234", pushed: !dry }));
`,
);

process.env.VELLUM_VAULT = vault;
process.env.VELLUM_RENAME_CMD = `'${process.execPath}' '${fake}'`;
const { handleVault } = await import("../server/vault.mjs");
const { renameDestination } = await import("../server/rename.mjs");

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

async function rename(payload, env = {}) {
  Object.assign(process.env, env);
  try {
    const res = makeRes();
    await handleVault({ method: "POST" }, res, "/api/wiki/rename", new URLSearchParams(), async () => JSON.stringify(payload), cors);
    return res;
  } finally {
    for (const key of Object.keys(env)) delete process.env[key];
  }
}

async function lastArgv() {
  return JSON.parse(await fs.readFile(argvLog, "utf8"));
}

test("the tree says renaming is available", async () => {
  const res = makeRes();
  await handleVault({ method: "GET" }, res, "/api/files", new URLSearchParams(), async () => "", cors);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.canRename, true);
});

test("a dry run passes the slug, title and --dry-run, and returns the plan", async () => {
  const res = await rename({ path: "wiki/people/jordan-avery.md", to: "jordan-avory", title: "Jordan Avory", dryRun: true });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(await lastArgv(), [
    "wiki/people/jordan-avery.md",
    "wiki/people/jordan-avory.md",
    "--title",
    "Jordan Avory",
    "--dry-run",
    "--json",
  ]);
  assert.equal(res.body.to, "wiki/people/jordan-avory.md");
  assert.equal(res.body.dryRun, true);
  assert.equal(res.body.commit, null);
  assert.deepEqual(res.body.changed, ["wiki/people/jordan-avory.md", "index.md"]);
});

test("a rename returns the commit; no title means no --title", async () => {
  const res = await rename({ path: "wiki/people/jordan-avery.md", to: "wiki/contacts/jordan-avery" });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(await lastArgv(), ["wiki/people/jordan-avery.md", "wiki/contacts/jordan-avery.md", "--json"]);
  assert.equal(res.body.commit, "abc1234");
  assert.equal(res.body.pushed, true);
});

test("kb-rename refusals map to HTTP codes with the command's message", async () => {
  let res = await rename({ path: "wiki/people/jordan-avery.md", to: "sam-rivers" }, { FAKE_EXIT: "1", FAKE_ERROR: "wiki/people/sam-rivers.md already exists" });
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /already exists/);
  res = await rename({ path: "wiki/people/jordan-avery.md", to: "x" }, { FAKE_EXIT: "4", FAKE_ERROR: "kb-ingest lock stayed busy" });
  assert.equal(res.statusCode, 409);
  res = await rename({ path: "wiki/people/jordan-avery.md", to: "x" }, { FAKE_EXIT: "3", FAKE_ERROR: "push failed" });
  assert.equal(res.statusCode, 502);
});

test("bad requests are refused before the command runs", async () => {
  await fs.rm(argvLog, { force: true });
  const cases = [
    [{ path: "raw/note.md", to: "x" }, 400],
    [{ path: "wiki/people/missing.md", to: "x" }, 404],
    [{ path: "wiki/people/jordan-avery.md", to: "../../etc/passwd" }, 403],
    [{ path: "wiki/people/jordan-avery.md", to: "has space" }, 400],
    [{ path: "wiki/people/jordan-avery.md", to: "raw/elsewhere" }, 400],
    [{ path: "wiki/people/jordan-avery.md", to: "jordan-avery" }, 400],
    [{ path: "wiki/people/jordan-avery.md", to: "" }, 400],
    [{ path: "wiki/people/jordan-avery.md", to: "x", title: "two\nlines" }, 400],
    [{ path: "../outside.md", to: "x" }, 403],
  ];
  for (const [payload, status] of cases) {
    const res = await rename(payload);
    assert.equal(res.statusCode, status, JSON.stringify(payload));
  }
  assert.equal(await fs.stat(argvLog).then(() => true, () => false), false);
});

test("renameDestination keeps a bare slug in the page's folder", () => {
  assert.equal(renameDestination("wiki/people/a.md", "b"), "wiki/people/b.md");
  assert.equal(renameDestination("wiki/people/a.md", "b.md"), "wiki/people/b.md");
  assert.equal(renameDestination("wiki/people/a.md", "wiki/orgs/b"), "wiki/orgs/b.md");
});

test("without VELLUM_RENAME_CMD a rename answers 501", async () => {
  const { createRenamer, renameWikiPage } = await import("../server/rename.mjs");
  await assert.rejects(
    renameWikiPage(vault, createRenamer({}), { path: "wiki/people/jordan-avery.md", to: "x" }),
    (error) => error.statusCode === 501,
  );
});

test.after(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});
