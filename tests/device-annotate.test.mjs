import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { parseAnnotateReply, proposeAnnotation, decideAnnotation } from "../server/device.mjs";

const NOTE = "---\ntype: brief\n---\n\n# Monday\n\nTwo things happened.\n";

async function vault() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vellum-annotate-"));
  await fs.mkdir(path.join(root, "raw/briefs"), { recursive: true });
  await fs.writeFile(path.join(root, "raw/briefs/2026-08-30-daily.md"), NOTE);
  return root;
}

function backendSaying(reply) {
  const calls = [];
  return {
    calls,
    stream: async (request, onText) => {
      calls.push(request);
      onText(reply);
    },
  };
}

function inkPage(requestId = "req-1") {
  return { image: Buffer.from("fake-png"), mimeType: "image/png", requestId };
}

const REPLY = "SUMMARY: The ink strikes the second thing and adds a deadline.\n---\n# Monday\n\nOne thing happened, due Friday.";

test("the model's reply must carry a summary and a revision", () => {
  const { summary, revised } = parseAnnotateReply(REPLY);
  assert.equal(summary, "The ink strikes the second thing and adds a deadline.");
  assert.match(revised, /due Friday/);

  assert.throws(() => parseAnnotateReply("just prose, no shape"), /summary and a revision/);
  assert.throws(() => parseAnnotateReply("SUMMARY: something\n---\n"), /empty revision/);
});

test("markup proposes a revision that waits for the writer's tick", async () => {
  const root = await vault();
  const backend = backendSaying(REPLY);

  const proposed = await proposeAnnotation(root, backend, inkPage(), "raw/briefs/2026-08-30-daily.md");
  assert.equal(proposed.duplicate, false);
  assert.match(proposed.summary, /strikes the second thing/);

  // The proposal is on disk, and the note itself has not moved.
  const stored = JSON.parse(await fs.readFile(path.join(root, ".vellum/proposals", `${proposed.id}.json`), "utf8"));
  assert.equal(stored.path, "raw/briefs/2026-08-30-daily.md");
  assert.equal(await fs.readFile(path.join(root, "raw/briefs/2026-08-30-daily.md"), "utf8"), NOTE);

  // The model saw the current body next to the ink.
  const sent = backend.calls[0].messages[0].content;
  assert.match(sent.find((p) => p.type === "text").text, /Two things happened/);

  // A retry of the same request returns the waiting proposal, unpaid.
  const again = await proposeAnnotation(root, backend, inkPage(), "raw/briefs/2026-08-30-daily.md");
  assert.equal(again.id, proposed.id);
  assert.equal(again.duplicate, true);
  assert.equal(backend.calls.length, 1);
});

test("apply keeps the frontmatter, banks a backup, and retires the proposal", async () => {
  const root = await vault();
  const { id } = await proposeAnnotation(root, backendSaying(REPLY), inkPage(), "raw/briefs/2026-08-30-daily.md");

  const applied = await decideAnnotation(root, id, "apply");
  assert.equal(applied.applied, true);

  const now = await fs.readFile(path.join(root, "raw/briefs/2026-08-30-daily.md"), "utf8");
  assert.match(now, /^---\ntype: brief\n---\n/);
  assert.match(now, /due Friday/);
  assert.ok(!now.includes("Two things happened"));

  // What stood before survives, and the proposal is gone — a second tick
  // finds nothing to double-apply.
  assert.equal(await fs.readFile(path.join(root, ".vellum/annotate-backups", `${id}.md`), "utf8"), NOTE);
  await assert.rejects(() => decideAnnotation(root, id, "apply"), /not found/);
});

test("discard walks away without touching the note", async () => {
  const root = await vault();
  const { id } = await proposeAnnotation(root, backendSaying(REPLY), inkPage(), "raw/briefs/2026-08-30-daily.md");

  const discarded = await decideAnnotation(root, id, "discard");
  assert.equal(discarded.applied, false);
  assert.equal(await fs.readFile(path.join(root, "raw/briefs/2026-08-30-daily.md"), "utf8"), NOTE);
  await assert.rejects(() => decideAnnotation(root, id, "discard"), /not found/);
});

test("a note that moved under the proposal refuses the tick", async () => {
  const root = await vault();
  const { id } = await proposeAnnotation(root, backendSaying(REPLY), inkPage(), "raw/briefs/2026-08-30-daily.md");

  await fs.writeFile(path.join(root, "raw/briefs/2026-08-30-daily.md"), "---\ntype: brief\n---\n\n# Monday\n\nRewritten meanwhile.\n");
  await assert.rejects(
    () => decideAnnotation(root, id, "apply"),
    (e) => e.statusCode === 409 && /changed since/.test(e.message),
  );
});

test("annotate holds the vault's own lines: markdown only, no escapes", async () => {
  const root = await vault();
  const backend = backendSaying(REPLY);

  await assert.rejects(() => proposeAnnotation(root, backend, inkPage(), ""), /required/i);
  await assert.rejects(() => proposeAnnotation(root, backend, inkPage(), "raw/briefs/../../etc/passwd"), /escapes|markdown/i);
  await assert.rejects(() => proposeAnnotation(root, backend, inkPage(), "not-markdown.txt"), /markdown/i);
  assert.equal(backend.calls.length, 0);
});

test("a decision needs a real verb and a real proposal", async () => {
  const root = await vault();
  const { id } = await proposeAnnotation(root, backendSaying(REPLY), inkPage(), "raw/briefs/2026-08-30-daily.md");

  await assert.rejects(() => decideAnnotation(root, id, "maybe"), /apply or discard/);
  await assert.rejects(() => decideAnnotation(root, "no-such-id", "apply"), /not found/);
});

test("a tick on a wiki page files a correction and leaves the page alone", async () => {
  const root = await vault();
  const PAGE = "---\ntype: concept\n---\n\n# Monday\n\nTwo things happened.\n";
  await fs.mkdir(path.join(root, "wiki/concepts"), { recursive: true });
  await fs.writeFile(path.join(root, "wiki/concepts/monday.md"), PAGE);

  const { id } = await proposeAnnotation(root, backendSaying(REPLY), inkPage("wiki-1"), "wiki/concepts/monday.md");
  const result = await decideAnnotation(root, id, "apply");
  assert.equal(result.applied, false);
  assert.equal(result.saved, "correction");
  assert.match(result.correction, /^raw\/corrections\/\d{4}\/\d{2}\/\d{2}\/\d{6}-concepts-monday\.md$/);

  assert.equal(await fs.readFile(path.join(root, "wiki/concepts/monday.md"), "utf8"), PAGE);
  const note = await fs.readFile(path.join(root, result.correction), "utf8");
  assert.match(note, /^---\ntype: wiki-correction\ntarget: wiki\/concepts\/monday\.md\nmode: suggest\n/);
  assert.match(note, /due Friday/);
  assert.match(note, /## Note\n\nFrom reMarkable markup:/);
});

test("markup on a note outside the writable folders is refused before the vision call", async () => {
  const root = await vault();
  await fs.writeFile(path.join(root, "index.md"), "# Index\n");
  const backend = backendSaying(REPLY);
  await assert.rejects(
    () => proposeAnnotation(root, backend, inkPage("ro-1"), "index.md"),
    (e) => e.statusCode === 403,
  );
  assert.equal(backend.calls.length, 0);
});

test("a wiki correction keeps the frontmatter the markup was made against", async () => {
  const root = await vault();
  const PAGE = "---\ntype: concept\nrev: 1\n---\n\n# Monday\n\nTwo things happened.\n";
  await fs.mkdir(path.join(root, "wiki/concepts"), { recursive: true });
  await fs.writeFile(path.join(root, "wiki/concepts/monday.md"), PAGE);
  const { id } = await proposeAnnotation(root, backendSaying(REPLY), inkPage("wiki-fm"), "wiki/concepts/monday.md");

  // Ingest rewrites the page, frontmatter included, before the tick.
  await fs.writeFile(path.join(root, "wiki/concepts/monday.md"), "---\ntype: concept\nrev: 2\n---\n\n# Monday\n\nRewritten.\n");
  const result = await decideAnnotation(root, id, "apply");
  assert.equal(result.result, "correction");
  const note = await fs.readFile(path.join(root, result.correction), "utf8");
  assert.match(note, /~~~~markdown\n---\ntype: concept\nrev: 1\n---\n/, "the base head, not the newer one");
  assert.doesNotMatch(note, /rev: 2/);
});
