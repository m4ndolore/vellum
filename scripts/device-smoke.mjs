import fs from "node:fs/promises";

const base = (process.env.VELLUM_DEVICE_BASE || "http://127.0.0.1:8787").replace(/\/$/, "");
const token = process.env.VELLUM_DEVICE_TOKEN;
const imagePath = process.argv[2];

if (!token) throw new Error("VELLUM_DEVICE_TOKEN required");
const headers = { Authorization: `Bearer ${token}` };
const status = await fetch(`${base}/api/device/v1/status`, { headers });
if (!status.ok) throw new Error(`status ${status.status}: ${await status.text()}`);
console.log("status", await status.json());

if (imagePath) {
  const image = await fs.readFile(imagePath);
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: process.env.VELLUM_DEVICE_MODEL || "vellum-capture",
      stream: true,
      requestId: `smoke-${Date.now()}`,
      deviceId: "device-smoke",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "Read this page." },
          { type: "image_url", image_url: { url: `data:image/png;base64,${image.toString("base64")}` } },
        ],
      }],
    }),
  });
  const text = await response.text();
  if (!response.ok || !text.includes("data: [DONE]")) {
    throw new Error(`capture ${response.status}: ${text.slice(0, 500)}`);
  }
  console.log("capture", text.trim());
}
