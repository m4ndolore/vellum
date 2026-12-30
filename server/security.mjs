import crypto from "node:crypto";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

export function createSecurityConfig(env = process.env) {
  const host = env.VELLUM_HOST || "127.0.0.1";
  const accessToken = env.VELLUM_ACCESS_TOKEN || "";
  const deviceToken = env.VELLUM_DEVICE_TOKEN || "";
  const allowedOrigins = new Set(
    (env.VELLUM_ALLOWED_ORIGINS || "")
      .split(",")
      .map((value) => value.trim().replace(/\/$/, ""))
      .filter(Boolean),
  );
  const maxBodyBytes = Number(env.VELLUM_MAX_BODY_BYTES || 2 * 1024 * 1024);

  if (!LOOPBACK_HOSTS.has(host) && !accessToken) {
    throw new Error("VELLUM_ACCESS_TOKEN is required when VELLUM_HOST is not loopback");
  }
  if (!Number.isFinite(maxBodyBytes) || maxBodyBytes < 1024) {
    throw new Error("VELLUM_MAX_BODY_BYTES must be at least 1024");
  }
  return { host, accessToken, deviceToken, allowedOrigins, maxBodyBytes };
}

export function originAllowed(req, config) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const normalized = origin.replace(/\/$/, "");
  if (config.allowedOrigins.has(normalized)) return true;
  try {
    return new URL(normalized).host === req.headers.host;
  } catch {
    return false;
  }
}

export function authorized(req, config) {
  if (!config.accessToken) return true;
  const header = req.headers["x-vellum-token"] || "";
  const supplied = Array.isArray(header) ? header[0] : header;
  const expected = Buffer.from(config.accessToken);
  const actual = Buffer.from(supplied);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

// The edge gates by path prefix: Access bypasses /v1/* and /api/device/v1/*
// for the tablet. Node's URL parser resolves dot segments, so
// "/v1/%2e%2e/api/files" would reach /api/files after the edge matched it as a
// bypassed path. A raw path with a dot segment (literal or percent-encoded),
// an encoded slash, or a backslash is refused before routing.
export function rawPathSafe(rawUrl = "/") {
  const path = rawUrl.split(/[?#]/)[0];
  if (/%2f|%5c|\\/i.test(path)) return false;
  return !path.split("/").some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment));
}

export function authorizedDevice(req, config) {
  if (!config.deviceToken) return false;
  const header = req.headers.authorization || "";
  const suppliedHeader = Array.isArray(header) ? header[0] : header;
  const match = suppliedHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const expected = Buffer.from(config.deviceToken);
  const actual = Buffer.from(match[1]);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export function applyCors(req, res, config) {
  const origin = req.headers.origin;
  if (origin && originAllowed(req, config)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Vellum-Token");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  return res;
}

export function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let body = "";
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error("request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}
