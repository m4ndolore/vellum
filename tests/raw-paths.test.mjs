// Device output lands under raw/, where the notes repo commits it: Wingman
// promotions in raw/inbox/wingman/, page images beside their notes, and every
// source_image citation pointing at that raw/ path. Old .vellum/ receipts
// still replay as they were.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { findCaptureReceipt, parseDeviceImage, promoteWingmanInsight, storeDeviceCapture } from "../server/device.mjs";
import { storeHandwriting } from "../server/handwriting.mjs";
import { createWritePolicy } from "../server/write-policy.mjs";

async function vault() {
  return fs.mkdtemp(path.join(os.tmpdir(), "vellum-raw-"));
}

test("a promoted Wingman insight is a note under raw/inbox/wingman/", async () => {
  const root = await vault();
  const promoted = await promoteWingmanInsight(root, {
    id: "insight-1",
    detectedAt: "2026-10-01T08:00:00.000Z",
    type: "Question",
    content: "Who owns the renewal?",
  });
  assert.match(promoted, /^raw\/inbox\/wingman\/2026-10-01-[a-f0-9]{10}\.md$/);
  assert.match(await fs.readFile(path.join(root, promoted), "utf8"), /wingman_id: "insight-1"/);
  assert.equal(await fs.stat(path.join(root, "inbox")).catch(() => null), null);
});

test("a device capture keeps its page image under raw/ and cites that path", async () => {
  const root = await vault();
  const bytes = Buffer.from("page-bytes");
  const parsed = parseDeviceImage({
    mimeType: "image/png",
    imageBase64: bytes.toString("base64"),
    requestId: "req-raw",
    capturedAt: "2026-10-01T08:00:00.000Z",
  });
  const result = await storeDeviceCapture(root, parsed, "# Note");
  const hash = crypto.createHash("sha256").update(bytes).digest("hex");
  assert.equal(result.sourceImage, `raw/remarkable/images/${hash}.png`);
  assert.equal((await fs.readFile(path.join(root, result.sourceImage))).toString(), "page-bytes");
  const note = await fs.readFile(path.join(root, result.path), "utf8");
  assert.match(note, new RegExp(`source_image: "raw/remarkable/images/${hash}\\.png"`));
  assert.equal(await fs.stat(path.join(root, ".vellum", "remarkable")).catch(() => null), null);
});

test("a custom capture folder carries its images with it", async () => {
  const root = await vault();
  const parsed = parseDeviceImage({ mimeType: "image/jpeg", imageBase64: Buffer.from("jpg").toString("base64"), requestId: "req-c" });
  const result = await storeDeviceCapture(root, parsed, "# Note", { noteDir: "raw/pad/" });
  assert.match(result.sourceImage, /^raw\/pad\/images\/[a-f0-9]{64}\.jpg$/);
});

test("handwriting intake keeps its page image under raw/ too", async () => {
  const root = await vault();
  const result = await storeHandwriting(
    root,
    { mimeType: "image/png", image: Buffer.from("hw"), source: "rm2", captured: new Date("2026-10-01T08:00:00Z"), mode: "transcription" },
    "# Page",
  );
  assert.match(result.sourceImage, /^raw\/handwriting\/images\/.+\.png$/);
  assert.match(await fs.readFile(path.join(root, result.path), "utf8"), /source_image: "raw\/handwriting\/images\//);
});

test("a receipt written before the move still replays with its .vellum image", async () => {
  const root = await vault();
  const parsed = parseDeviceImage({ mimeType: "image/png", imageBase64: Buffer.from("old").toString("base64"), requestId: "req-old" });
  const key = crypto.createHash("sha256").update("req-old").digest("hex");
  const legacy = { path: "raw/remarkable/2026/08/30/old.md", sourceImage: ".vellum/remarkable/abc.png", imageHash: "abc", duplicate: false };
  await fs.mkdir(path.join(root, ".vellum", "device-requests"), { recursive: true });
  await fs.writeFile(path.join(root, ".vellum", "device-requests", `${key}.json`), JSON.stringify(legacy));

  const replay = await findCaptureReceipt(root, parsed);
  assert.equal(replay.sourceImage, ".vellum/remarkable/abc.png");
  assert.equal(replay.duplicate, true);
  const again = await storeDeviceCapture(root, parsed, "# would overwrite");
  assert.equal(again.path, legacy.path, "no second note and no migration");
});

// ---- the write policy covers device writes too -------------------------------

// A vault whose raw/ holds hostile links: raw/inbox and raw/handwriting point
// at the wiki, raw/remarkable points outside the vault.
async function hostileVault() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "vellum-hostile-"));
  const root = path.join(tmp, "kb");
  const outside = path.join(tmp, "outside");
  await fs.mkdir(path.join(root, "wiki"), { recursive: true });
  await fs.mkdir(path.join(root, "raw"), { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.symlink("../wiki", path.join(root, "raw", "inbox"));
  await fs.symlink("../wiki", path.join(root, "raw", "handwriting"));
  await fs.symlink(outside, path.join(root, "raw", "remarkable"));
  return { root, outside };
}

async function listAll(dir) {
  const out = [];
  async function walk(d, rel = "") {
    for (const entry of await fs.readdir(d, { withFileTypes: true }).catch(() => [])) {
      out.push(`${rel}${entry.name}`);
      if (entry.isDirectory()) await walk(path.join(d, entry.name), `${rel}${entry.name}/`);
    }
  }
  await walk(dir);
  return out;
}

const PAGE_IMAGE = () => ({ mimeType: "image/png", image: Buffer.from("hw"), source: "pg", captured: new Date(), mode: "transcription" });

test("a symlink in raw/ cannot carry device writes into the wiki or out of the vault", async () => {
  const { root, outside } = await hostileVault();
  await assert.rejects(
    () => promoteWingmanInsight(root, { id: "w-1", detectedAt: "2026-10-01T08:00:00Z", content: "x" }),
    (e) => e.statusCode === 403,
  );
  await assert.rejects(() => storeHandwriting(root, PAGE_IMAGE(), "# x"), (e) => e.statusCode === 403);
  const parsed = parseDeviceImage({ mimeType: "image/png", imageBase64: Buffer.from("cap").toString("base64"), requestId: "req-hostile" });
  await assert.rejects(() => storeDeviceCapture(root, parsed, "# x"), (e) => e.statusCode === 403);

  assert.deepEqual(await listAll(path.join(root, "wiki")), [], "nothing written in the wiki");
  assert.deepEqual(await listAll(outside), [], "nothing written outside the vault");
});

test("device writes stay inside VELLUM_WRITABLE", async () => {
  const root = await vault();
  const narrow = createWritePolicy({ VELLUM_WRITABLE: "raw/notes" });
  await assert.rejects(() => promoteWingmanInsight(root, { id: "w-2", content: "x" }, narrow), (e) => e.statusCode === 403);
  const parsed = parseDeviceImage({ mimeType: "image/png", imageBase64: Buffer.from("n").toString("base64"), requestId: "req-narrow" });
  await assert.rejects(() => storeDeviceCapture(root, parsed, "# x", { policy: narrow }), (e) => e.statusCode === 403);
  await assert.rejects(() => storeDeviceCapture(root, parsed, "# x", { noteDir: "wiki/pad" }), (e) => e.statusCode === 403);
  await assert.rejects(() => storeDeviceCapture(root, parsed, "# x", { noteDir: "../elsewhere" }), (e) => e.statusCode === 403);
  await assert.rejects(() => storeHandwriting(root, PAGE_IMAGE(), "# x", "daily"), (e) => e.statusCode === 403);
  await assert.rejects(() => storeHandwriting(root, PAGE_IMAGE(), "# x", "raw/corrections"), (e) => e.statusCode === 403);
  assert.deepEqual(await listAll(root), [], "nothing was created on the way to a refusal");
});
