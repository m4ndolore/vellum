import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseHandwriting, storeHandwriting } from "../server/handwriting.mjs";

test("handwriting intake retains its source image and writes markdown", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vellum-handwriting-"));
  const parsed = parseHandwriting({
    mimeType: "image/png",
    imageBase64: Buffer.from("image").toString("base64"),
    source: "Notebook Page 1",
    capturedAt: "2026-08-01T12:00:00.000Z",
  });
  const result = await storeHandwriting(root, parsed, "# Meeting\n\nDecisions.");
  const note = await fs.readFile(path.join(root, result.path), "utf8");
  const image = await fs.readFile(path.join(root, result.sourceImage));
  assert.match(note, /type: handwritten-note/);
  assert.match(note, /# Meeting/);
  assert.equal(image.toString(), "image");
});

test("review intake is labeled separately from raw transcription", async () => {
  const parsed = parseHandwriting({
    mimeType: "image/png",
    imageBase64: Buffer.from("review-page").toString("base64"),
    source: "Wingman paper review",
    capturedAt: "2026-08-07T12:00:00.000Z",
    mode: "review",
  });
  assert.equal(parsed.mode, "review");

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vellum-review-"));
  const result = await storeHandwriting(root, parsed, "## Decisions\n\n- Keep item 2", "raw/remarkable-review");
  const note = await fs.readFile(path.join(root, result.path), "utf8");
  assert.match(note, /type: remarkable-review/);
  assert.match(note, /Keep item 2/);
});
