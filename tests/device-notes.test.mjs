import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { listDeviceNotes, readDeviceNote } from "../server/device.mjs";

async function vault() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vellum-notes-"));
  await fs.mkdir(path.join(root, "briefs"), { recursive: true });
  await fs.mkdir(path.join(root, "raw/remarkable/2026/08/30"), { recursive: true });
  await fs.writeFile(
    path.join(root, "briefs/2026-08-30-daily.md"),
    "---\ntype: brief\n---\n\n# Monday\n\nTwo things happened.\n",
  );
  await fs.writeFile(path.join(root, "raw/remarkable/2026/08/30/note.md"), "# A capture\n");
  await fs.writeFile(path.join(root, "not-markdown.txt"), "ignore me");
  return root;
}

test("a shelf lists its own .md files with titles, newest first", async () => {
  const root = await vault();
  const older = path.join(root, "briefs/2026-08-29-daily.md");
  await fs.writeFile(older, "# Sunday\n");
  await fs.utimes(older, new Date("2026-08-01"), new Date("2026-08-01"));

  const { notes } = await listDeviceNotes(root, { prefix: "briefs" });

  assert.equal(notes.length, 2);
  assert.equal(notes[0].path, "briefs/2026-08-30-daily.md");
  // The title comes from the first heading, not the filename, and the
  // frontmatter above it must not be mistaken for content.
  assert.equal(notes[0].title, "Monday");
  assert.equal(notes[1].title, "Sunday");
  // A non-markdown file is not a note.
  assert.ok(!notes.some((n) => n.path.endsWith(".txt")));
});

test("only the shelf's own notes list — deeper ones stay behind their folders", async () => {
  const root = await vault();

  // The root holds folders and a stray .txt, but no notes of its own: the
  // drawer shows the shelves, not a recursive flood of every file.
  const top = await listDeviceNotes(root, {});
  assert.deepEqual(top.notes, []);
  assert.equal(top.shelf, 0);
  // ...while the walk's full count still rides along for older readers.
  assert.equal(top.total, 2);

  const scoped = await listDeviceNotes(root, { prefix: "briefs" });
  assert.equal(scoped.notes.length, 1);
  assert.equal(scoped.notes[0].path, "briefs/2026-08-30-daily.md");
  assert.equal(scoped.shelf, 1);
});

test("the bound trims the shelf but the shelf count says what was left", async () => {
  const root = await vault();
  await fs.writeFile(path.join(root, "briefs/2026-08-29-daily.md"), "# Sunday\n");

  const bounded = await listDeviceNotes(root, { prefix: "briefs", limit: 1 });
  assert.equal(bounded.notes.length, 1);
  // The pad shows a bounded page and must be able to say what it left out.
  assert.equal(bounded.shelf, 2);
});

test("reading returns body text with frontmatter stripped", async () => {
  const root = await vault();

  const note = await readDeviceNote(root, "briefs/2026-08-30-daily.md");

  assert.equal(note.title, "Monday");
  assert.match(note.text, /Two things happened\./);
  // Frontmatter is provenance for the vault, not something to render as ink.
  assert.ok(!note.text.includes("type: brief"));
  assert.ok(!note.text.includes("---"));
});

test("reading refuses paths that leave the vault or are not markdown", async () => {
  const root = await vault();

  await assert.rejects(() => readDeviceNote(root, "../../etc/passwd"), /escapes|required|markdown/i);
  await assert.rejects(() => readDeviceNote(root, "/etc/passwd"), /escapes|required|markdown/i);
  await assert.rejects(() => readDeviceNote(root, "not-markdown.txt"), /markdown/i);
  await assert.rejects(() => readDeviceNote(root, ""), /required/i);
});

test("a listing prefix cannot escape the vault either", async () => {
  const root = await vault();

  await assert.rejects(() => listDeviceNotes(root, { prefix: "../.." }), /escapes/i);
});

// The real vault does this: knowledge-base/raw -> ~/Dev/notes. A top-level
// symlink is a deliberate mount point, and refusing it hides every reMarkable
// capture, which all live under raw/.
test("a top-level symlink is a mount point, not an escape", async () => {
  const root = await vault();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "vellum-outside-"));
  await fs.writeFile(path.join(outside, "mounted.md"), "# Mounted note\n");
  await fs.rm(path.join(root, "raw"), { recursive: true, force: true });
  await fs.symlink(outside, path.join(root, "raw"));

  const listed = await listDeviceNotes(root, { prefix: "raw" });
  assert.deepEqual(listed.notes.map((n) => n.title), ["Mounted note"]);

  const note = await readDeviceNote(root, "raw/mounted.md");
  assert.equal(note.title, "Mounted note");
});

// ...but only the ones the vault owner declared. A link planted deeper in the
// tree is not a mount point and must not become a way out.
test("a symlink planted inside the tree still cannot escape", async () => {
  const root = await vault();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "vellum-secret-"));
  await fs.writeFile(path.join(outside, "secret.md"), "# Secret\n");
  await fs.symlink(outside, path.join(root, "briefs", "sneak"));

  await assert.rejects(() => readDeviceNote(root, "briefs/sneak/secret.md"), /escapes/i);
});

// The listing holds the same line: a deep symlink — directory or file — is
// neither followed nor listed, scoped or not, so not even a title leaks.
test("the listing does not follow a symlink planted inside the tree", async () => {
  const root = await vault();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "vellum-secret-"));
  await fs.writeFile(path.join(outside, "secret.md"), "# Secret\n");
  await fs.symlink(outside, path.join(root, "briefs", "sneak"));
  await fs.symlink(path.join(outside, "secret.md"), path.join(root, "briefs", "sneak.md"));

  for (const opts of [{}, { prefix: "briefs" }]) {
    const { notes, total } = await listDeviceNotes(root, opts);
    assert.ok(!notes.some((n) => n.path.includes("sneak")), JSON.stringify(notes));
    assert.ok(!notes.some((n) => n.title.includes("Secret")));
    assert.equal(total, opts.prefix ? 1 : 2);
  }

  // ...while a deep symlink that stays inside the vault is still fine.
  await fs.symlink(path.join(root, "briefs/2026-08-30-daily.md"), path.join(root, "briefs", "alias.md"));
  const { notes } = await listDeviceNotes(root, { prefix: "briefs" });
  assert.ok(notes.some((n) => n.path === "briefs/alias.md"));
});

test("a missing note is not found, not an escape and not a server error", async () => {
  const root = await vault();

  await assert.rejects(
    () => readDeviceNote(root, "briefs/no-such-note.md"),
    (e) => e.statusCode === 404 && /not found/.test(e.message),
  );
});

test("the listing names the immediate subfolders, counted and name-sorted", async () => {
  const root = await vault();

  const top = await listDeviceNotes(root, {});
  // briefs holds one note, raw one (three levels down); not-markdown.txt
  // makes no folder appear on its own.
  assert.deepEqual(top.dirs, [
    { path: "briefs", name: "briefs", count: 1 },
    { path: "raw", name: "raw", count: 1 },
  ]);

  // Scoped, the folders are the prefix's own children — one step at a time.
  const scoped = await listDeviceNotes(root, { prefix: "raw" });
  assert.deepEqual(scoped.dirs, [{ path: "raw/remarkable", name: "remarkable", count: 1 }]);
  const deep = await listDeviceNotes(root, { prefix: "raw/remarkable/2026/08/30" });
  assert.deepEqual(deep.dirs, []);
});

test("a folder with nothing readable in it never appears", async () => {
  const root = await vault();
  await fs.mkdir(path.join(root, "empty/nested"), { recursive: true });
  await fs.writeFile(path.join(root, "empty/nested/only.txt"), "not a note");

  const { dirs } = await listDeviceNotes(root, {});
  assert.ok(!dirs.some((d) => d.name === "empty"), JSON.stringify(dirs));
});

test("a planted symlink cannot leak even a folder name", async () => {
  const root = await vault();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "vellum-secret-"));
  await fs.writeFile(path.join(outside, "secret.md"), "# Secret\n");
  await fs.symlink(outside, path.join(root, "briefs", "sneak"));

  const { dirs } = await listDeviceNotes(root, { prefix: "briefs" });
  assert.deepEqual(dirs, []);

  // ...while a top-level symlink is a declared mount and lists like a folder.
  const mounted = await fs.mkdtemp(path.join(os.tmpdir(), "vellum-mount-"));
  await fs.writeFile(path.join(mounted, "inbox.md"), "# Inbox\n");
  await fs.rm(path.join(root, "raw"), { recursive: true, force: true });
  await fs.symlink(mounted, path.join(root, "raw"));
  const top = await listDeviceNotes(root, {});
  assert.ok(top.dirs.some((d) => d.name === "raw" && d.count === 1), JSON.stringify(top.dirs));
});
