// The vault may contain top-level symlinks that point outside it — the real
// case is knowledge-base/raw -> ~/Dev/notes, where the Obsidian vault lives
// elsewhere but must be editable in Vellum. These tests pin both halves of
// that behaviour: the linked tree is visible, and the sandbox still holds.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vellum-vault-"));
const vault = path.join(tmp, "kb");
const outside = path.join(tmp, "notes");
const secret = path.join(tmp, "secret");

await fs.mkdir(path.join(vault, "wiki"), { recursive: true });
await fs.mkdir(path.join(outside, "sub"), { recursive: true });
await fs.mkdir(secret, { recursive: true });

await fs.writeFile(path.join(vault, "wiki", "page.md"), "# page\n");
await fs.writeFile(path.join(outside, "note.md"), "# linked note\n");
await fs.writeFile(path.join(outside, "sub", "deep.md"), "# deep\n");
await fs.writeFile(path.join(secret, "private.md"), "# private\n");

// The intentional mount point, plus a hostile link planted inside the vault.
await fs.symlink(outside, path.join(vault, "raw"));
await fs.symlink(secret, path.join(vault, "wiki", "escape"));

process.env.VELLUM_VAULT = vault;
const { handleVault } = await import("../server/vault.mjs");

// Minimal res double: capture status + JSON body.
function makeRes() {
  const res = {
    statusCode: null,
    body: null,
    headers: {},
    writeHead(code, headers) {
      this.statusCode = code;
      Object.assign(this.headers, headers || {});
      return this;
    },
    end(chunk) {
      this.body = chunk ? JSON.parse(chunk) : null;
    },
  };
  return res;
}

const cors = (r) => r;
const noBody = async () => "";

function flatten(tree, acc = []) {
  for (const n of tree) {
    if (n.type === "file") acc.push(n.path);
    else flatten(n.children || [], acc);
  }
  return acc;
}

test("a symlinked directory in the vault is listed", async () => {
  const res = makeRes();
  await handleVault({ method: "GET" }, res, "/api/files", new URLSearchParams(), noBody, cors);
  assert.equal(res.statusCode, 200);
  const paths = flatten(res.body.tree);
  assert.ok(paths.includes("wiki/page.md"), "ordinary file still listed");
  assert.ok(paths.includes("raw/note.md"), "file behind the symlink is listed");
  assert.ok(paths.includes("raw/sub/deep.md"), "nested file behind the symlink is listed");
});

test("a file behind the symlink can be read", async () => {
  const res = makeRes();
  const q = new URLSearchParams({ path: "raw/note.md" });
  await handleVault({ method: "GET" }, res, "/api/file", q, noBody, cors);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.content, "# linked note\n");
});

test("traversal outside the vault is still refused", async () => {
  const res = makeRes();
  const q = new URLSearchParams({ path: "../secret/private.md" });
  await handleVault({ method: "GET" }, res, "/api/file", q, noBody, cors);
  assert.notEqual(res.statusCode, 200);
});

test("an ad-hoc symlink planted inside the vault cannot escape", async () => {
  const res = makeRes();
  const q = new URLSearchParams({ path: "wiki/escape/private.md" });
  await handleVault({ method: "GET" }, res, "/api/file", q, noBody, cors);
  assert.notEqual(res.statusCode, 200, "nested symlink must not be a breakout");
});

test.after(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});
