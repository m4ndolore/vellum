#!/usr/bin/env node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const file = process.argv[2];
if (!file) {
  console.error("usage: npm run ingest:handwriting -- <page.png|notebook.pdf> [source] [--review]");
  process.exit(2);
}
const extension = path.extname(file).toLowerCase();
const source = process.argv[3] || path.basename(file, extension);
const mode = process.argv.includes("--review") ? "review" : "transcription";
const capturedAt = new Date().toISOString();
let tempDir;

try {
  const pages = extension === ".pdf" ? await renderPdf(file) : [file];
  for (let index = 0; index < pages.length; index += 1) {
    const pageSource = pages.length > 1 ? `${source} page ${index + 1} of ${pages.length}` : source;
    const result = await ingestPage(pages[index], pageSource, capturedAt);
    console.log(result.path);
  }
} finally {
  if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
}

async function renderPdf(pdf) {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "vellum-handwriting-"));
  const prefix = path.join(tempDir, "page");
  try {
    await run("pdftoppm", ["-png", "-r", "150", pdf, prefix]);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error("PDF intake requires pdftoppm (install Poppler first)");
    }
    throw error;
  }
  const files = (await fs.readdir(tempDir))
    .filter((name) => /^page-\d+\.png$/.test(name))
    .sort((left, right) => pageNumber(left) - pageNumber(right));
  if (!files.length) throw new Error("pdftoppm did not render any pages");
  return files.map((name) => path.join(tempDir, name));
}

async function ingestPage(page, sourceName, captured) {
  const pageExtension = path.extname(page).toLowerCase();
  if (![".png", ".jpg", ".jpeg", ".webp"].includes(pageExtension)) {
    throw new Error(`unsupported handwriting file: ${pageExtension || "no extension"}`);
  }
  const mimeType = pageExtension === ".png" ? "image/png" : pageExtension === ".webp" ? "image/webp" : "image/jpeg";
  const imageBase64 = (await fs.readFile(page)).toString("base64");
  const base = (process.env.VELLUM_URL || "http://127.0.0.1:8787").replace(/\/$/, "");
  const response = await fetch(`${base}/api/handwriting`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(process.env.VELLUM_ACCESS_TOKEN ? { "X-Vellum-Token": process.env.VELLUM_ACCESS_TOKEN } : {}),
    },
    body: JSON.stringify({ imageBase64, mimeType, source: sourceName, capturedAt: captured, mode }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
  return result;
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`${command} exited ${code}`)));
  });
}

function pageNumber(name) {
  return Number(name.match(/(\d+)/)?.[1] || 0);
}
