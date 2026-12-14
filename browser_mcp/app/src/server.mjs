// Remote MCP server: Streamable HTTP (/mcp) + legacy SSE (/sse, /messages),
// over HTTPS when certificates are configured.
//
// Auth: every MCP endpoint needs the token, supplied either
//   - in the path:  https://host:8787/<token>/mcp   (for claude.ai connectors,
//                   which can't send custom headers), or
//   - as a header:  Authorization: Bearer <token>   (Claude Code, Inspector...)
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { config } from "./config.mjs";
import { log } from "./log.mjs";
import { listenAll } from "./listen.mjs";
import { startGuardProxy } from "./netguard.mjs";
import { BrowserManager } from "./browser.mjs";
import { registerTools } from "./tools.mjs";
import { DebugAccess } from "./debugaccess.mjs";
import { startIngress } from "./ingress.mjs";

const VERSION = "1.1.1";
const SESSION_IDLE_MS = 60 * 60 * 1000;
const MAX_BODY = 4 * 1024 * 1024;

const guard = await startGuardProxy();
const browser = new BrowserManager(guard.url);
const debug = new DebugAccess(browser);

function createMcpServer() {
  const server = new McpServer(
    { name: "ha-browser-mcp", version: VERSION },
    {
      instructions:
        "Headless Chromium running on the user's Home Assistant host, so requests come from their home IP. " +
        "Typical flow: web_search or browser_navigate, then read the snapshot; interact using the [ref] numbers " +
        "with browser_click / browser_type; refs change after every snapshot. Use web_fetch for APIs/JSON. " +
        "Private/LAN addresses are blocked unless the owner enabled them.",
    },
  );
  registerTools(server, browser);
  return server;
}

// sessionId -> { transport, server, lastSeen, kind }
const sessions = new Map();

function tokenMatches(candidate) {
  if (!candidate) return false;
  const a = crypto.createHash("sha256").update(String(candidate)).digest();
  const b = crypto.createHash("sha256").update(config.authToken).digest();
  return crypto.timingSafeEqual(a, b);
}

// Returns { ok, path, prefix } with any /<token> path prefix removed.
function authenticate(req, url) {
  const parts = url.pathname.split("/");
  if (parts[1] && tokenMatches(decodeURIComponent(parts[1]))) {
    return { ok: true, path: "/" + parts.slice(2).join("/"), prefix: "/" + parts[1] };
  }
  const header = req.headers.authorization || "";
  const m = header.match(/^Bearer\s+(.+)$/i);
  if (m && tokenMatches(m[1].trim())) return { ok: true, path: url.pathname, prefix: "" };
  return { ok: false, path: url.pathname, prefix: "" };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error("Body too large"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!size) return resolve(undefined);
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(Object.assign(new Error("Invalid JSON"), { status: 400 })); }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, obj, headers = {}) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(obj));
}

function jsonRpcError(res, status, message) {
  sendJson(res, status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null });
}

function setCors(req, res) {
  res.setHeader("access-control-allow-origin", req.headers.origin || "*");
  res.setHeader("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("access-control-allow-headers",
    "authorization, content-type, accept, mcp-session-id, mcp-protocol-version, last-event-id");
  res.setHeader("access-control-expose-headers", "mcp-session-id, mcp-protocol-version");
  res.setHeader("vary", "origin");
}

async function handleStreamable(req, res) {
  const sid = req.headers["mcp-session-id"];
  const body = req.method === "POST" ? await readBody(req) : undefined;

  if (sid) {
    const s = sessions.get(sid);
    if (!s || s.kind !== "streamable") return jsonRpcError(res, 404, "Session not found");
    s.lastSeen = Date.now();
    return s.transport.handleRequest(req, res, body);
  }
  if (req.method !== "POST" || !isInitializeRequest(body)) {
    return jsonRpcError(res, 400, "Bad Request: no valid session ID (send an initialize request first)");
  }

  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => crypto.randomUUID(),
    onsessioninitialized: (id) => {
      sessions.set(id, { transport, server, lastSeen: Date.now(), kind: "streamable" });
      log.info(`MCP session opened (streamable) ${id.slice(0, 8)} from ${clientIp(req)}`);
    },
  });
  transport.onclose = () => {
    if (transport.sessionId && sessions.delete(transport.sessionId)) {
      log.info(`MCP session closed ${transport.sessionId.slice(0, 8)}`);
    }
  };
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

async function handleSse(req, res, prefix) {
  const transport = new SSEServerTransport(`${prefix}/messages`, res);
  const server = createMcpServer();
  sessions.set(transport.sessionId, { transport, server, lastSeen: Date.now(), kind: "sse" });
  log.info(`MCP session opened (sse) ${transport.sessionId.slice(0, 8)} from ${clientIp(req)}`);
  // Keep proxies/load balancers from dropping an idle stream.
  const ping = setInterval(() => { if (!res.writableEnded) res.write(": ping\n\n"); }, 15000);
  res.on("close", () => {
    clearInterval(ping);
    sessions.delete(transport.sessionId);
    server.close().catch(() => {});
    log.info(`MCP session closed ${transport.sessionId.slice(0, 8)}`);
  });
  await server.connect(transport);
}

async function handleSseMessage(req, res, url) {
  const sid = url.searchParams.get("sessionId");
  const s = sid && sessions.get(sid);
  if (!s || s.kind !== "sse") return jsonRpcError(res, 404, "Session not found");
  s.lastSeen = Date.now();
  const body = await readBody(req);
  await s.transport.handlePostMessage(req, res, body);
}

function clientIp(req) {
  return (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress;
}

async function onRequest(req, res) {
  const url = new URL(req.url, "http://localhost");
  setCors(req, res);
  if (req.method === "OPTIONS") { res.writeHead(204).end(); return; }

  if (url.pathname === "/health") {
    return sendJson(res, 200, { status: "ok", version: VERSION, browser: browser.context ? "running" : "idle", sessions: sessions.size });
  }

  const auth = authenticate(req, url);
  if (!auth.ok) {
    if (url.pathname === "/") return sendJson(res, 200, { name: "ha-browser-mcp", version: VERSION, docs: "Connect to /<token>/mcp" });
    // OAuth discovery probes: a plain 404 tells clients this server has no OAuth.
    if (url.pathname.startsWith("/.well-known/")) return sendJson(res, 404, { error: "not_found" });
    log.warn(`Unauthorized ${req.method} ${url.pathname.replace(/^\/[^/]{16,}/, "/<redacted>")} from ${clientIp(req)}`);
    return sendJson(res, 401, { error: "unauthorized", hint: "Use https://<host>:<port>/<token>/mcp or an Authorization: Bearer header" });
  }

  try {
    switch (auth.path.replace(/\/+$/, "") || "/") {
      case "/mcp":
        return await handleStreamable(req, res);
      case "/sse":
        if (req.method !== "GET") return jsonRpcError(res, 405, "Use GET for /sse");
        return await handleSse(req, res, auth.prefix);
      case "/messages":
        if (req.method !== "POST") return jsonRpcError(res, 405, "Use POST for /messages");
        return await handleSseMessage(req, res, url);
      case "/":
        return sendJson(res, 200, { name: "ha-browser-mcp", version: VERSION, endpoints: { streamable_http: `${auth.prefix}/mcp`, sse: `${auth.prefix}/sse` } });
      default:
        return sendJson(res, 404, { error: "not_found" });
    }
  } catch (e) {
    log.error("Request failed:", e?.stack || e);
    if (!res.headersSent) jsonRpcError(res, e.status || 500, e.message || "Internal error");
    else res.end();
  }
}

// Drop sessions whose client vanished without closing them.
setInterval(() => {
  const cutoff = Date.now() - SESSION_IDLE_MS;
  for (const [id, s] of sessions) {
    if (s.lastSeen < cutoff) {
      log.info(`Expiring idle session ${id.slice(0, 8)}`);
      sessions.delete(id);
      s.transport.close?.().catch?.(() => {});
      s.server.close().catch(() => {});
    }
  }
}, 5 * 60 * 1000).unref();

startIngress({ browser, debug, sessionCount: () => sessions.size });

let httpServer;
if (config.ssl) {
  const loadTls = () => ({ cert: fs.readFileSync(config.certfile), key: fs.readFileSync(config.keyfile) });
  let tls;
  try { tls = loadTls(); } catch (e) {
    log.error(`ssl is enabled but the certificate could not be read (${e.message}).`);
    log.error(`Expected certfile=${config.certfile} keyfile=${config.keyfile}. Install certs (e.g. Let's Encrypt / DuckDNS add-on) or turn ssl off.`);
    process.exit(1);
  }
  httpServer = https.createServer({ ...tls, minVersion: "TLSv1.2" }, onRequest);
  // Pick up renewed certificates without a restart.
  fs.watchFile(config.certfile, { interval: 60 * 60 * 1000 }, () => {
    try { httpServer.setSecureContext(loadTls()); log.info("TLS certificate reloaded"); }
    catch (e) { log.warn(`TLS reload failed: ${e.message}`); }
  });
} else {
  httpServer = http.createServer(onRequest);
}
httpServer.requestTimeout = 0; // SSE streams are long-lived
httpServer.headersTimeout = 30_000;

listenAll(httpServer, config.port).then((host) => {
  const scheme = config.ssl ? "https" : "http";
  log.info(`ha-browser-mcp ${VERSION} listening on ${scheme}://${host === "::" ? "[::]" : host}:${config.port}` +
    (host === "::" ? " (IPv6 + IPv4)" : " (IPv4 only)"));
  log.info(`Streamable HTTP endpoint: ${scheme}://<your-host>:${config.port}/<token>/mcp`);
  log.info(`SSE endpoint:             ${scheme}://<your-host>:${config.port}/<token>/sse`);
  if (config.tokenGenerated) {
    log.info(`No auth_token configured, so one was generated and saved: ${config.authToken}`);
    log.info("Set auth_token in the add-on configuration to choose your own.");
  }
  if (!config.ssl) log.info("ssl is off: expose this only through a TLS-terminating tunnel or proxy (e.g. Cloudflare).");
}).catch((e) => {
  log.error(`Could not listen on port ${config.port}: ${e.message}`);
  process.exit(1);
});

const shutdown = async (sig) => {
  log.info(`${sig} received, shutting down`);
  debug.disable("shutting down");
  for (const s of sessions.values()) await s.server.close().catch(() => {});
  await browser.close();
  process.exit(0);
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("unhandledRejection", (e) => log.error("Unhandled rejection:", e?.stack || e));
