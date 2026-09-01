import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deviceChatMessages, findCaptureReceipt, formatVaultExcerpts, parseDeviceImage, storeDeviceCapture } from "../server/device.mjs";

test("device parser accepts Riddle's OpenAI-compatible image message", () => {
  const bytes = Buffer.from("riddle-page");
  const parsed = parseDeviceImage({
    model: "vellum-capture",
    messages: [{
      role: "user",
      content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${bytes.toString("base64")}` } }],
    }],
  });
  assert.equal(parsed.mimeType, "image/png");
  assert.deepEqual(parsed.image, bytes);
  assert.equal(parsed.deviceId, "remarkable");
});

test("device capture is durable, provenance-rich, and idempotent", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vellum-device-"));
  const parsed = parseDeviceImage({
    mimeType: "image/png",
    imageBase64: Buffer.from("same-page").toString("base64"),
    requestId: "req-42",
    deviceId: "rm2-paul",
    capturedAt: "2026-08-09T08:00:00.000Z",
  });
  const first = await storeDeviceCapture(root, parsed, "# Field note\n\nCall Jane.");
  const second = await storeDeviceCapture(root, parsed, "this retry must not overwrite");
  const note = await fs.readFile(path.join(root, first.path), "utf8");
  const image = await fs.readFile(path.join(root, first.sourceImage));

  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.path, first.path);
  assert.equal(image.toString(), "same-page");
  assert.match(note, /device_id: "rm2-paul"/);
  assert.match(note, /request_id: "req-42"/);
  assert.match(note, /content_sha256: [a-f0-9]{64}/);
  assert.match(note, /# Field note/);
  assert.doesNotMatch(note, /retry must not overwrite/);
});

test("a retried capture is recognized before the vision model is called", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vellum-device-"));
  const parsed = parseDeviceImage({
    mimeType: "image/png",
    imageBase64: Buffer.from("retried-page").toString("base64"),
    requestId: "req-retry",
    deviceId: "rm2-paul",
  });
  assert.equal(await findCaptureReceipt(root, parsed), null);

  const stored = await storeDeviceCapture(root, parsed, "# Original");
  const receipt = await findCaptureReceipt(root, parsed);

  assert.ok(receipt, "a stored capture must be findable without transcribing again");
  assert.equal(receipt.path, stored.path);
  assert.equal(receipt.duplicate, true);
});

test("vault excerpts are cited without the .md extension", () => {
  const prompt = formatVaultExcerpts([
    { path: "notes/remarkable-bridge.md", heading: "reMarkable bridge", excerpt: "captures land under raw/" },
  ]);
  assert.match(prompt, /SOURCE: notes\/remarkable-bridge\b/);
  assert.doesNotMatch(prompt, /\.md/, "feeding .md paths makes the model emit broken wikilinks");
});

test("vault excerpts degrade to an explicit empty marker", () => {
  assert.match(formatVaultExcerpts([]), /none found/);
});

test("device parser rejects non-image data URLs", () => {
  assert.throws(() => parseDeviceImage({
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:text/plain;base64,SGk=" } }] }],
  }), /image is required/);
});

test("tutor messages keep the pad's turn order, drop its persona, and carry the image", () => {
  const png = Buffer.from("worksheet").toString("base64");
  const out = deviceChatMessages({
    model: "vellum-tutor",
    messages: [
      { role: "system", content: "You are the voice of this writing pad." },
      { role: "user", content: "(an earlier page) I choose: NAP" },
      { role: "assistant", content: "It napped heroically." },
      { role: "user", content: [
        { type: "text", text: "LEARN MODE. Reply YES, ALMOST, or NO first." },
        { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
      ] },
    ],
  });
  assert.equal(out.length, 3, "the pad's system persona must not reach the tutor");
  assert.equal(out[0].role, "user");
  assert.equal(out[1].role, "assistant");
  assert.equal(out[2].role, "user");
  assert.equal(out[2].content[0].type, "text");
  assert.match(out[2].content[0].text, /LEARN MODE/);
  assert.deepEqual(out[2].content[1], { type: "image", mediaType: "image/png", data: png });
});

test("tutor messages skip empty turns and junk parts", () => {
  const out = deviceChatMessages({
    messages: [
      { role: "user", content: "   " },
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:text/plain;base64,SGk=" } }] },
      { role: "user", content: "mark my answer" },
    ],
  });
  assert.equal(out.length, 1);
  assert.equal(out[0].content, "mark my answer");
  assert.deepEqual(deviceChatMessages({}), []);
});
