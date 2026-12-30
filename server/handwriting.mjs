import fs from "node:fs/promises";
import path from "node:path";
import { assertWritableTarget, createWritePolicy } from "./write-policy.mjs";

const MIME_EXTENSIONS = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

export function parseHandwriting(body) {
  const mimeType = String(body?.mimeType || "").toLowerCase();
  if (!(mimeType in MIME_EXTENSIONS)) throw new Error("mimeType must be image/png, image/jpeg, or image/webp");
  const image = Buffer.from(String(body?.imageBase64 || ""), "base64");
  if (!image.length) throw new Error("imageBase64 required");
  const source = String(body?.source || "remarkable").slice(0, 120);
  const mode = body?.mode === "review" ? "review" : "transcription";
  const captured = body?.capturedAt ? new Date(body.capturedAt) : new Date();
  if (!Number.isFinite(captured.getTime())) throw new Error("capturedAt must be an ISO date");
  return { mimeType, image, source, captured, mode };
}

export async function storeHandwriting(root, parsed, markdown, noteDir = "raw/handwriting", policy = createWritePolicy()) {
  const cleanDir = String(noteDir).replace(/^\/+|\/+$/g, "");
  // Page images live beside their notes under raw/ so they are committed with
  // them. Older notes cite .vellum/handwriting-images/, which stays readable.
  const assetDirRelative = `${cleanDir}/images`;
  const stamp = parsed.captured.toISOString().replace(/[:.]/g, "-");
  const slug = parsed.source.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "page";
  const base = `${stamp}-${slug}`;
  const extension = MIME_EXTENSIONS[parsed.mimeType];
  const assetRelative = `${assetDirRelative}/${base}.${extension}`;
  const relativePath = `${cleanDir}/${base}.md`;
  // Both files pass the write policy before any folder is made: inside
  // VELLUM_WRITABLE, and no symlink carries them into wiki/ or out of the vault.
  // A refusal is a WriteRefused with statusCode 403.
  const assetPath = await assertWritableTarget(root, assetRelative, policy);
  const notePath = await assertWritableTarget(root, relativePath, policy);
  await Promise.all([fs.mkdir(path.dirname(notePath), { recursive: true }), fs.mkdir(path.dirname(assetPath), { recursive: true })]);
  await fs.writeFile(assetPath, parsed.image, { flag: "wx" });

  const cleaned = String(markdown || "")
    .trim()
    .replace(/^```(?:markdown)?\s*/i, "")
    .replace(/\s*```$/, "");
  const frontmatter = [
    "---",
    `type: ${parsed.mode === "review" ? "remarkable-review" : "handwritten-note"}`,
    `captured_at: ${parsed.captured.toISOString()}`,
    `source: ${JSON.stringify(parsed.source)}`,
    `source_image: ${JSON.stringify(assetRelative)}`,
    "status: inbox",
    "---",
    "",
  ].join("\n");
  await fs.writeFile(notePath, `${frontmatter}${cleaned}\n`, { flag: "wx" });
  return { path: relativePath, sourceImage: assetRelative };
}
