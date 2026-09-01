import test from "node:test";
import assert from "node:assert/strict";
import { chunkMarkdown, rankChunks } from "../server/retrieval.mjs";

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
