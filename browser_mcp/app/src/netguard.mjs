// Network guard: a tiny forward proxy that every Chromium request goes through.
//
// It resolves DNS itself, refuses private/loopback/link-local/CGNAT targets
// (your LAN, Home Assistant, the Supervisor, the router admin page...) and then
// connects to the exact address it checked, so DNS rebinding can't sneak past.
// Because it sits at the network layer it also covers redirects, iframes,
// fetch/XHR and WebSockets, which request interception alone would miss.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import dns from "node:dns";
import { config } from "./config.mjs";
import { log } from "./log.mjs";

const blockList = new net.BlockList();
for (const [addr, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
]) blockList.addSubnet(addr, prefix, "ipv4");
// IPv4-mapped addresses (::ffff:a.b.c.d) are matched against the IPv4 rules
// by BlockList itself. Ranges that embed an IPv4 address are handled in
// embeddedIPv4() instead, so NAT64 keeps working on IPv6-only networks.
for (const [addr, prefix] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10],
  ["ff00::", 8], ["100::", 64], ["2001:db8::", 32], ["64:ff9b:1::", 48],
]) blockList.addSubnet(addr, prefix, "ipv6");

// Expand an IPv6 address to its 8 16-bit groups.
function ipv6Groups(ip) {
  let addr = ip.toLowerCase().split("%")[0];
  const v4tail = addr.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4tail) {
    const [a, b, c, d] = v4tail.slice(1).map(Number);
    addr = addr.slice(0, v4tail.index) + ((a << 8) | b).toString(16) + ":" + ((c << 8) | d).toString(16);
  }
  const [head, tail] = addr.split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined && tail ? tail.split(":") : [];
  const fill = addr.includes("::") ? Array(8 - h.length - t.length).fill("0") : [];
  return [...h, ...fill, ...t].map((g) => parseInt(g, 16));
}

// The IPv4 address carried inside NAT64, 6to4 or IPv4-compatible IPv6, if any.
export function embeddedIPv4(ip) {
  if (net.isIP(ip) !== 6) return null;
  const g = ipv6Groups(ip);
  const v4 = (hi, lo) => [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return v4(g[6], g[7]); // NAT64 64:ff9b::/96
  if (g[0] === 0x2002) return v4(g[1], g[2]); // 6to4 2002::/16
  if (g.slice(0, 6).every((x) => x === 0) && (g[6] || g[7] > 1)) return v4(g[6], g[7]); // ::a.b.c.d (deprecated)
  return null;
}

export function isPrivateAddress(ip) {
  const family = net.isIP(ip);
  if (family === 4) return blockList.check(ip, "ipv4");
  if (family === 6) {
    const inner = embeddedIPv4(ip);
    if (inner) return blockList.check(inner, "ipv4");
    return blockList.check(ip, "ipv6");
  }
  return true; // not an IP at all: treat as unsafe
}

// Loopback inside the container only reaches the add-on itself (its MCP
// server, control panel and Chromium's DevTools port), so it is refused even
// when allow_private_networks is on.
const loopback = new net.BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addSubnet("0.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");
loopback.addAddress("::", "ipv6");

export function isLoopbackAddress(ip) {
  const family = net.isIP(ip);
  if (family === 4) return loopback.check(ip, "ipv4");
  if (family === 6) {
    const inner = embeddedIPv4(ip);
    return inner ? loopback.check(inner, "ipv4") : loopback.check(ip, "ipv6");
  }
  return false;
}

export function isBlockedDomain(hostname) {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  return config.blockedDomains.some((d) => h === d || h.endsWith("." + d));
}

export class BlockedError extends Error {
  constructor(msg) {
    super(msg);
    this.code = "EBLOCKED";
  }
}

// Node never calls a custom lookup() when the host is already an IP literal,
// so every connection path must also run this check first.
export function assertHostAllowed(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (isBlockedDomain(host)) throw new BlockedError(`Blocked by blocked_domains: ${host}`);
  if (net.isIP(host) && isLoopbackAddress(host)) {
    throw new BlockedError(`Blocked: ${host} is the add-on's own loopback address`);
  }
  if (net.isIP(host) && !config.allowPrivateNetworks && isPrivateAddress(host)) {
    throw new BlockedError(`Blocked: ${host} is a private address (allow_private_networks is off)`);
  }
}

// Drop-in replacement for dns.lookup that enforces the policy.
export function guardedLookup(hostname, options, callback) {
  if (typeof options === "function") { callback = options; options = {}; }
  if (typeof options === "number") options = { family: options };
  const host = hostname.replace(/^\[|\]$/g, "");
  if (isBlockedDomain(host)) {
    return process.nextTick(callback, new BlockedError(`Blocked by blocked_domains: ${host}`));
  }
  dns.lookup(host, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const self = addresses.find((a) => isLoopbackAddress(a.address));
    if (self) return callback(new BlockedError(`Blocked: ${host} resolves to loopback address ${self.address}`));
    if (!config.allowPrivateNetworks) {
      const bad = addresses.find((a) => isPrivateAddress(a.address));
      if (bad) {
        return callback(new BlockedError(
          `Blocked: ${host} resolves to private address ${bad.address} (allow_private_networks is off)`));
      }
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

function parseHostPort(authority, defaultPort) {
  const m = authority.match(/^\[([^\]]+)\](?::(\d+))?$/) || authority.match(/^([^:]+)(?::(\d+))?$/);
  if (!m) return null;
  return { host: m[1], port: Number(m[2] || defaultPort) };
}

export async function startGuardProxy() {
  const server = http.createServer((req, res) => {
    // Plain-HTTP request in absolute-URI form.
    let url;
    try { url = new URL(req.url); } catch { res.writeHead(400).end("Bad request"); return; }
    if (url.protocol !== "http:") { res.writeHead(400).end("Only http:// is proxied directly"); return; }
    try { assertHostAllowed(url.hostname); } catch (e) {
      log.debug("proxy blocked", url.host);
      res.writeHead(403, { "content-type": "text/plain" }).end(e.message);
      return;
    }
    const upstream = http.request({
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port: url.port || 80,
      method: req.method,
      path: url.pathname + url.search,
      headers: { ...req.headers, host: url.host },
      lookup: guardedLookup,
    }, (up) => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    });
    upstream.on("error", (e) => {
      log.debug("proxy http error", url.host, e.message);
      if (!res.headersSent) res.writeHead(e.code === "EBLOCKED" ? 403 : 502, { "content-type": "text/plain" });
      res.end(e.message);
    });
    req.pipe(upstream);
  });

  // HTTPS and WebSocket-over-TLS arrive as CONNECT tunnels.
  server.on("connect", (req, clientSocket, head) => {
    const target = parseHostPort(req.url, 443);
    if (!target) { clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); return; }
    try { assertHostAllowed(target.host); } catch (e) {
      log.debug("proxy blocked", req.url);
      clientSocket.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\n${e.message}`);
      return;
    }
    const upstream = net.connect({ host: target.host, port: target.port, lookup: guardedLookup });
    upstream.once("connect", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", (e) => {
      log.debug("proxy connect error", req.url, e.message);
      const status = e.code === "EBLOCKED" ? "403 Forbidden" : "502 Bad Gateway";
      clientSocket.end(`HTTP/1.1 ${status}\r\ncontent-type: text/plain\r\n\r\n${e.message}`);
    });
    clientSocket.on("error", () => upstream.destroy());
  });
  server.on("clientError", (_e, socket) => socket.destroy());

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  log.info(`Network guard proxy on 127.0.0.1:${port} (private networks ${config.allowPrivateNetworks ? "ALLOWED" : "blocked"})`);
  return { server, url: `http://127.0.0.1:${port}` };
}

// Guarded HTTP GET for the web_fetch tool (follows redirects, re-checking each hop).
export function guardedFetch(rawUrl, { maxBytes = 2_000_000, timeoutMs = 20000, redirects = 5, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(rawUrl); } catch { return reject(new Error(`Invalid URL: ${rawUrl}`)); }
    if (!["http:", "https:"].includes(url.protocol)) return reject(new Error("Only http(s) URLs are allowed"));
    try { assertHostAllowed(url.hostname); } catch (e) { return reject(e); }
    const mod = url.protocol === "https:" ? https : http;
    const req = mod.get(url, { lookup: guardedLookup, timeout: timeoutMs, headers }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error("Too many redirects"));
        const next = new URL(res.headers.location, url).toString();
        return resolve(guardedFetch(next, { maxBytes, timeoutMs, redirects: redirects - 1, headers }));
      }
      const chunks = [];
      let size = 0, truncated = false;
      res.on("data", (c) => {
        if (truncated) return;
        size += c.length;
        if (size > maxBytes) { truncated = true; chunks.push(c.subarray(0, c.length - (size - maxBytes))); res.destroy(); return; }
        chunks.push(c);
      });
      const done = () => resolve({ url: url.toString(), status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), truncated });
      res.on("end", done);
      res.on("close", done);
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("Request timed out")));
    req.on("error", reject);
  });
}
