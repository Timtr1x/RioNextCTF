#!/usr/bin/env node
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect } from "node:net";
import { appendFileSync, mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync, inflateSync, brotliDecompressSync } from "node:zlib";

const DEFAULT_PORT = Number(process.env.RIONEXT_TRAFFIC_PORT || 18766);
const DEFAULT_LOG_PATH = process.env.RIONEXT_TRAFFIC_LOG || "/workspace/shared/traffic.jsonl";
const MAX_REQ_BODY_BYTES = 32 * 1024;
const MAX_RES_BODY_BYTES = 64 * 1024;

function isConfinedPath(candidate, allowedRoot) {
  const rel = relative(allowedRoot, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function resolveAllowedRoot(opts, defaultLogPath) {
  if (opts.allowedRoot) return resolve(String(opts.allowedRoot));
  if (process.env.RIONEXT_WORKSPACE_ROOT) return resolve(process.env.RIONEXT_WORKSPACE_ROOT);
  const resolvedDefault = resolve(defaultLogPath);
  const defaultWorkspace = resolve("/workspace");
  if (!isConfinedPath(resolvedDefault, defaultWorkspace)) {
    return resolve(dirname(dirname(resolvedDefault)));
  }
  return defaultWorkspace;
}

function resolveLogPathForRequest(req, defaultLogPath, allowedRoot) {
  const rawAuth = req.headers?.["proxy-authorization"];
  const header = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
  if (typeof header !== "string") return defaultLogPath;
  const match = header.trim().match(/^Basic\s+([A-Za-z0-9+/=_-]+)$/i);
  if (!match) return defaultLogPath;
  let decoded;
  try {
    decoded = Buffer.from(match[1], "base64").toString("utf8");
  } catch {
    return defaultLogPath;
  }
  const colon = decoded.indexOf(":");
  if (colon <= 0) return defaultLogPath;
  const user = decoded.slice(0, colon);
  if (!user || !/^[A-Za-z0-9_-]+$/.test(user)) return defaultLogPath;
  let candidate;
  try {
    candidate = Buffer.from(user, "base64url").toString("utf8");
  } catch {
    return defaultLogPath;
  }
  if (!candidate || candidate.includes("\0") || !isAbsolute(candidate)) {
    return defaultLogPath;
  }
  if (candidate.split(/[\\/]+/).includes("..")) {
    return defaultLogPath;
  }
  const resolvedSharedDir = resolve(candidate);
  if (!isConfinedPath(resolvedSharedDir, allowedRoot)) {
    return defaultLogPath;
  }
  return resolve(resolvedSharedDir, "traffic.jsonl");
}

function newTrafficId() {
  return `trf_${Date.now().toString(36)}_${randomBytes(5).toString("hex")}`;
}

function normalizeHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== "object") return out;
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
  }
  return out;
}

function decodeBody(buf, contentEncoding, maxBytes) {
  if (!buf || buf.length === 0) return "";
  let raw = buf;
  const enc = String(contentEncoding || "").toLowerCase().trim();
  if (enc) {
    try {
      if (enc.includes("gzip")) raw = gunzipSync(buf);
      else if (enc.includes("br")) raw = brotliDecompressSync(buf);
      else if (enc.includes("deflate")) raw = inflateSync(buf);
    } catch {
      raw = buf;
    }
  }
  return raw.subarray(0, maxBytes).toString("utf8");
}

function appendRecord(logPath, record) {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    // Recording failure must never break proxied traffic.
  }
}

export function createTrafficProxy(opts = {}) {
  const defaultLogPath = opts.logPath || process.env.RIONEXT_TRAFFIC_LOG || DEFAULT_LOG_PATH;
  const allowedRoot = resolveAllowedRoot(opts, defaultLogPath);

  const server = createServer((clientReq, clientRes) => {
    const startMs = Date.now();
    const rawUrl = clientReq.url || "/";
    if (
      clientReq.method === "GET" &&
      (rawUrl === "/__rionext_health" || rawUrl.startsWith("/__rionext_health?"))
    ) {
      clientRes.writeHead(200, { "content-type": "text/plain" });
      clientRes.end("ok");
      return;
    }

    const reqLogPath = resolveLogPathForRequest(clientReq, defaultLogPath, allowedRoot);

    let targetUrl;
    try {
      if (/^https?:\/\//i.test(rawUrl)) {
        targetUrl = new URL(rawUrl);
      } else if (clientReq.headers.host) {
        targetUrl = new URL(rawUrl, `http://${clientReq.headers.host}`);
      } else {
        clientRes.writeHead(400, { "content-type": "text/plain" });
        clientRes.end("bad proxy request: missing target URL");
        return;
      }
    } catch {
      clientRes.writeHead(400, { "content-type": "text/plain" });
      clientRes.end("bad proxy request: invalid target URL");
      return;
    }

    const forwardHeaders = { ...clientReq.headers };
    delete forwardHeaders["proxy-connection"];
    delete forwardHeaders["proxy-authorization"];
    if (!forwardHeaders.host) {
      forwardHeaders.host = targetUrl.host;
    }

    const reqChunks = [];
    let reqCapturedBytes = 0;

    const isHttps = targetUrl.protocol === "https:";
    const doRequest = isHttps ? httpsRequest : httpRequest;

    const upReq = doRequest(
      {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: targetUrl.port || (isHttps ? 443 : 80),
        method: clientReq.method || "GET",
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: forwardHeaders,
        rejectUnauthorized: false,
      },
      (upRes) => {
        const resChunks = [];
        let resCapturedBytes = 0;

        clientRes.writeHead(upRes.statusCode || 502, upRes.headers);

        upRes.on("data", (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (resCapturedBytes < MAX_RES_BODY_BYTES) {
            const slice = buf.subarray(0, MAX_RES_BODY_BYTES - resCapturedBytes);
            resChunks.push(slice);
            resCapturedBytes += slice.length;
          }
          clientRes.write(buf);
        });

        upRes.on("end", () => {
          clientRes.end();
          const reqBuf = Buffer.concat(reqChunks);
          const resBuf = Buffer.concat(resChunks);
          const loggedReqHeaders = normalizeHeaders(forwardHeaders);
          const record = {
            id: newTrafficId(),
            ts: new Date().toISOString(),
            method: String(clientReq.method || "GET").toUpperCase(),
            url: targetUrl.toString(),
            host: targetUrl.host,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            status: upRes.statusCode ?? null,
            req_headers: loggedReqHeaders,
            req_body: decodeBody(reqBuf, clientReq.headers["content-encoding"], MAX_REQ_BODY_BYTES),
            res_headers: normalizeHeaders(upRes.headers),
            res_body: decodeBody(resBuf, upRes.headers["content-encoding"], MAX_RES_BODY_BYTES),
            duration_ms: Date.now() - startMs,
          };
          appendRecord(reqLogPath, record);
        });

        upRes.on("error", () => {
          if (!clientRes.writableEnded) clientRes.end();
        });
      },
    );

    upReq.on("error", (err) => {
      if (!clientRes.headersSent) {
        clientRes.writeHead(502, { "content-type": "text/plain" });
      }
      if (!clientRes.writableEnded) {
        clientRes.end(`proxy upstream error: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    clientReq.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (reqCapturedBytes < MAX_REQ_BODY_BYTES) {
        const slice = buf.subarray(0, MAX_REQ_BODY_BYTES - reqCapturedBytes);
        reqChunks.push(slice);
        reqCapturedBytes += slice.length;
      }
      upReq.write(buf);
    });

    clientReq.on("end", () => {
      upReq.end();
    });

    clientReq.on("error", () => {
      upReq.destroy();
    });
  });

  server.on("connect", (req, clientSocket, head) => {
    const startMs = Date.now();
    const reqLogPath = resolveLogPathForRequest(req, defaultLogPath, allowedRoot);
    const target = String(req.url || "");
    const lastColon = target.lastIndexOf(":");
    const host = lastColon > 0 ? target.slice(0, lastColon).replace(/^\[|\]$/g, "") : target;
    const port = lastColon > 0 ? Number(target.slice(lastColon + 1)) || 443 : 443;

    const serverSocket = netConnect(port, host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length > 0) serverSocket.write(head);
      serverSocket.pipe(clientSocket);
      clientSocket.pipe(serverSocket);
      const loggedHeaders = normalizeHeaders(req.headers);
      delete loggedHeaders["proxy-authorization"];
      appendRecord(reqLogPath, {
        id: newTrafficId(),
        ts: new Date().toISOString(),
        method: "CONNECT",
        url: `https://${host}:${port}`,
        host: `${host}:${port}`,
        path: "",
        status: 200,
        req_headers: loggedHeaders,
        req_body: "",
        res_headers: {},
        res_body: "",
        duration_ms: Date.now() - startMs,
      });
    });

    serverSocket.on("error", () => {
      try {
        clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      } catch {
        // ignore
      }
      clientSocket.destroy();
    });

    clientSocket.on("error", () => {
      serverSocket.destroy();
    });
  });

  return server;
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const server = createTrafficProxy();
  server.listen(DEFAULT_PORT, "127.0.0.1", () => {
    process.stdout.write(`rionext-traffic-proxy listening on 127.0.0.1:${DEFAULT_PORT}\n`);
  });
}
