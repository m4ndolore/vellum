import fs from "node:fs/promises";
import path from "node:path";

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

export async function storeHandwriting(root, parsed, markdown, noteDir = "raw/handwriting") {
  const safeDir = resolveIn(root, noteDir);
  const assetDir = resolveIn(root, ".vellum/handwriting-images");
  await Promise.all([fs.mkdir(safeDir, { recursive: true }), fs.mkdir(assetDir, { recursive: true })]);

  const stamp = parsed.captured.toISOString().replace(/[:.]/g, "-");
  const slug = parsed.source.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "page";
  const base = `${stamp}-${slug}`;
  const extension = MIME_EXTENSIONS[parsed.mimeType];
  const assetRelative = `.vellum/handwriting-images/${base}.${extension}`;
  await fs.writeFile(resolveIn(root, assetRelative), parsed.image, { flag: "wx" });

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
  const relativePath = `${noteDir.replace(/\/$/, "")}/${base}.md`;
  await fs.writeFile(resolveIn(root, relativePath), `${frontmatter}${cleaned}\n`, { flag: "wx" });
  return { path: relativePath, sourceImage: assetRelative };
}

function resolveIn(root, relative) {
  const absoluteRoot = path.resolve(root);
  const absolute = path.resolve(absoluteRoot, relative);
  if (absolute !== absoluteRoot && !absolute.startsWith(absoluteRoot + path.sep)) {
    throw new Error("handwriting path escapes vault");
  }
  return absolute;
}
