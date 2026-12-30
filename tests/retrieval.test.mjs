import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { aiExcludes, aiIncludes, chunkMarkdown, createRetriever, rankChunks } from "../server/retrieval.mjs";

test("markdown is chunked on semantic headings", () => {
  const chunks = chunkMarkdown("projects/vellum.md", "# Vellum\n\nEditor notes.\n\n## Hosting\n\nUse a mounted vault.");
  assert.deepEqual(chunks.map((item) => item.heading), ["Vellum", "Hosting"]);
});

test("ranking favors path and heading matches and excludes the open note", () => {
  const chunks = [
    { path: "projects/vellum.md", heading: "Hosting", text: "Use a mounted vault on the server." },
    { path: "notes/misc.md", heading: "Other", text: "A hosting comment." },
  ];
  assert.equal(rankChunks(chunks, "Vellum hosting")[0].path, "projects/vellum.md");
  assert.equal(rankChunks(chunks, "Vellum hosting", { excludePath: "projects/vellum.md" })[0].path, "notes/misc.md");
});

test("retrieval excludes raw/ by default so answers come from the wiki", () => {
  assert.deepEqual(aiExcludes({}), ["raw"]);
  assert.deepEqual(aiExcludes({ VELLUM_AI_EXCLUDE: "" }), ["raw"], "an empty value from compose keeps the default");
  assert.deepEqual(aiExcludes({ VELLUM_AI_EXCLUDE: "raw, private/ " }), ["raw", "private"]);
  assert.deepEqual(aiExcludes({ VELLUM_AI_EXCLUDE: "none" }), []);
});

// /api/context and the chat drawer both call this retriever's search, so this
// pins the rule for both.
test("the chat and context index skips raw/, even when raw is a symlinked mount", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vellum-retrieval-"));
  const root = path.join(tmp, "kb");
  const notes = path.join(tmp, "notes");
  await fs.mkdir(path.join(root, "wiki"), { recursive: true });
  await fs.mkdir(notes, { recursive: true });
  await fs.writeFile(path.join(root, "wiki", "renewal.md"), "# Renewal\n\nThe synthesis says the renewal is in March.");
  await fs.writeFile(path.join(notes, "renewal-draft.md"), "# Renewal\n\nA raw note about the renewal.");
  await fs.symlink(notes, path.join(root, "raw"));

  const byDefault = await createRetriever(root, {}).search("renewal march");
  assert.deepEqual([...new Set(byDefault.map((r) => r.path))], ["wiki/renewal.md"]);

  // Opting back in walks the mount, so the setting means what it says.
  const everything = await createRetriever(root, { VELLUM_AI_EXCLUDE: "none" }).search("renewal");
  assert.ok(everything.some((r) => r.path === "raw/renewal-draft.md"));

  // Case-folded: RAW in the setting still excludes raw/.
  const folded = await createRetriever(root, { VELLUM_AI_EXCLUDE: "RAW" }).search("renewal");
  assert.ok(!folded.some((r) => r.path.startsWith("raw/")));
  await fs.rm(tmp, { recursive: true, force: true });
});

test("by default only wiki/ is indexed: not the vault root, not other folders", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vellum-scope-"));
  await fs.mkdir(path.join(root, "wiki", "c"), { recursive: true });
  await fs.mkdir(path.join(root, "raw"), { recursive: true });
  await fs.mkdir(path.join(root, "daily"), { recursive: true });
  await fs.mkdir(path.join(root, "inbox", "wingman"), { recursive: true });
  await fs.writeFile(path.join(root, "wiki", "c", "p.md"), "# Zebra\n\nThe synthesis on the zebra quagga.");
  await fs.writeFile(path.join(root, "raw", "n.md"), "# Zebra quagga\n\nzebra quagga zebra quagga");
  await fs.writeFile(path.join(root, "daily", "d.md"), "# Zebra quagga\n\nzebra quagga zebra quagga");
  await fs.writeFile(path.join(root, "inbox", "wingman", "w.md"), "# Zebra quagga\n\nzebra quagga");
  await fs.writeFile(path.join(root, "log.md"), "# Zebra quagga log\n\nzebra quagga zebra quagga");

  const paths = async (env) => [...new Set((await createRetriever(root, env).search("zebra quagga")).map((r) => r.path))].sort();
  assert.deepEqual(await paths({}), ["wiki/c/p.md"]);
  // compose passes these through: an empty include and the old exclude.
  assert.deepEqual(await paths({ VELLUM_AI_INCLUDE: "", VELLUM_AI_EXCLUDE: "raw" }), ["wiki/c/p.md"]);
  assert.deepEqual(await paths({ VELLUM_AI_INCLUDE: "wiki,daily" }), ["daily/d.md", "wiki/c/p.md"]);
  assert.deepEqual(await paths({ VELLUM_AI_INCLUDE: "inbox/wingman" }), ["inbox/wingman/w.md"]);
  assert.deepEqual(await paths({ VELLUM_AI_INCLUDE: "all" }), ["daily/d.md", "inbox/wingman/w.md", "log.md", "wiki/c/p.md"]);
  assert.deepEqual(await paths({ VELLUM_AI_EXCLUDE: "none" }), ["daily/d.md", "inbox/wingman/w.md", "log.md", "raw/n.md", "wiki/c/p.md"]);
  assert.deepEqual(aiIncludes({}), ["wiki"]);
  assert.equal(aiIncludes({ VELLUM_AI_INCLUDE: "ALL" }), null);
  await fs.rm(root, { recursive: true, force: true });
});
