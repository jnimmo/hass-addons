// Control panel shown in the Home Assistant sidebar (via ingress).
//
// Home Assistant authenticates the user and the Supervisor proxies the
// request from 172.30.32.2, so this server answers only that address. It is
// never reachable through the MCP port or the Cloudflare tunnel.
import http from "node:http";
import { config } from "./config.mjs";
import { log } from "./log.mjs";
import { listenAll } from "./listen.mjs";

const SUPERVISOR_IP = "172.30.32.2";

function allowed(req) {
  if (config.ingressAllowAll) return true;
  const ip = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
  return ip === SUPERVISOR_IP;
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 10_000) req.destroy(); });
    req.on("end", () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error("Invalid JSON")); } });
    req.on("error", reject);
  });
}

export function startIngress({ browser, debug, sessionCount }) {
  async function status() {
    const tabs = [];
    for (const [id, page] of browser.tabs) {
      tabs.push({ id, url: page.url(), title: await page.title().catch(() => ""), current: id === browser.currentId });
    }
    return {
      browser: browser.context ? "running" : "idle",
      tabs,
      mcp_sessions: sessionCount(),
      debug: debug.status(),
      debug_default_minutes: config.debugMinutes,
    };
  }

  const server = http.createServer(async (req, res) => {
    if (!allowed(req)) { res.writeHead(403).end("Forbidden"); return; }
    // Ingress forwards paths relative to the panel; match on the tail.
    const path = new URL(req.url, "http://x").pathname.replace(/\/+$/, "");
    try {
      if (req.method === "GET" && (path === "" || path === "/" || path.endsWith("/index.html"))) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(PAGE);
        return;
      }
      if (req.method === "GET" && path.endsWith("/api/status")) return json(res, 200, await status());

      if (req.method === "POST") {
        // Requiring a JSON body forces a CORS preflight for any cross-site
        // request, which this server never approves (CSRF protection).
        if (!String(req.headers["content-type"] || "").startsWith("application/json")) {
          return json(res, 415, { error: "Expected application/json" });
        }
        const body = await readJson(req);
        if (path.endsWith("/api/debug")) {
          if (body.enabled) await debug.enable(body.minutes);
          else debug.disable("switched off in control panel");
          return json(res, 200, await status());
        }
        if (path.endsWith("/api/open")) {
          let url;
          try { url = new URL(/^[a-z]+:\/\//i.test(body.url || "") ? body.url : `https://${body.url}`); } catch {}
          if (!url || !["http:", "https:"].includes(url.protocol)) return json(res, 400, { error: "Enter an http(s) URL" });
          const page = await browser.newPage();
          page.goto(url.toString()).catch((e) => log.info(`Control panel open failed: ${e.message.split("\n")[0]}`));
          return json(res, 200, await status());
        }
        if (path.endsWith("/api/clear-cookies")) {
          await browser.ensure();
          await browser.context.clearCookies();
          log.info("All cookies cleared from the control panel");
          return json(res, 200, { ...(await status()), message: "Cookies cleared: the browser is logged out of every site." });
        }
      }
      json(res, 404, { error: "not_found" });
    } catch (e) {
      log.warn(`Control panel error: ${e.message}`);
      json(res, 500, { error: e.message });
    }
  });

  listenAll(server, config.ingressPort)
    .then((host) => log.info(`Control panel (ingress) on port ${config.ingressPort}${host === "::" ? "" : " (IPv4 only)"}`))
    .catch((e) => log.error(`Control panel could not listen on port ${config.ingressPort}: ${e.message}`));
  return server;
}

const PAGE = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Browser MCP</title>
<style>
  :root { color-scheme: light dark; --bg:#f6f7f9; --card:#fff; --text:#1c1f23; --muted:#5f6670; --line:#dde1e6;
          --accent:#0b6bcb; --warn-bg:#fff4e5; --warn:#8a4b00; --ok:#1e7a3c; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#111315; --card:#1b1e21; --text:#e6e8eb; --muted:#9aa2ab; --line:#2c3136;
            --accent:#5aa9f0; --warn-bg:#3a2a12; --warn:#f4c27a; --ok:#6fd28f; }
    button.primary { color:#0b1a2a; }
  }
  * { box-sizing: border-box; }
  body { margin:0; font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--text); }
  main { max-width: 760px; margin: 0 auto; padding: 24px 16px 48px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  h2 { font-size: 16px; margin: 0 0 12px; }
  p { margin: 0 0 10px; }
  .muted { color: var(--muted); }
  section { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:18px; margin-top:16px; }
  .row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
  button, input { font:inherit; border-radius:8px; border:1px solid var(--line); padding:8px 12px; background:var(--card); color:var(--text); }
  button { cursor:pointer; }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  button:disabled { opacity:.5; cursor:default; }
  input[type=number] { width: 80px; }
  input[type=text] { flex:1; min-width: 220px; }
  .pill { display:inline-block; padding:2px 10px; border-radius:999px; font-size:13px; font-weight:600; border:1px solid var(--line); }
  .pill.on { color:var(--warn); background:var(--warn-bg); border-color:transparent; }
  .pill.off { color:var(--muted); }
  .warn { background:var(--warn-bg); color:var(--warn); border-radius:8px; padding:10px 12px; margin:12px 0 0; }
  ol { margin: 8px 0 0; padding-left: 20px; }
  code { font: 13px ui-monospace,SFMono-Regular,Menlo,monospace; background: var(--bg); padding: 1px 5px; border-radius: 5px; }
  ul.tabs { list-style:none; padding:0; margin:0; }
  ul.tabs li { padding:6px 0; border-top:1px solid var(--line); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  ul.tabs li:first-child { border-top:0; }
  #msg { min-height: 1.5em; margin-top: 10px; }
</style>
</head>
<body>
<main>
  <h1>Browser MCP</h1>
  <p class="muted" id="summary">Loading…</p>

  <section>
    <div class="row" style="justify-content:space-between">
      <h2 style="margin:0">Remote debugging</h2>
      <span id="dbg-pill" class="pill off">Off</span>
    </div>
    <p class="muted" style="margin-top:8px">Open the headless browser in desktop Chrome's DevTools to log in to websites by hand.
      Logins are kept in the browser profile after you switch this off.</p>
    <div class="row">
      <label for="minutes">Enable for</label>
      <input id="minutes" type="number" min="1" max="240">
      <span>minutes</span>
      <button class="primary" id="enable">Enable</button>
      <button id="disable">Disable now</button>
    </div>
    <div class="warn" id="dbg-warn" hidden>
      <strong>Debugging is on.</strong> Anyone on your network who can reach the debug port has full control of the browser
      and every site it's logged in to. It switches off automatically in <strong id="countdown"></strong>.
    </div>
    <ol>
      <li>In this add-on's <em>Configuration → Network</em>, set a host port for <code>9222/tcp</code> (once; needs a restart).</li>
      <li>Enable debugging above. Optionally open the site you want below.</li>
      <li>In desktop Chrome go to <code>chrome://inspect</code>, click <em>Configure…</em> and add <code><span id="host"></span>:&lt;host port&gt;</code>.
        Use the IP address, not a hostname.</li>
      <li>Under <em>Remote Target</em>, click <em>inspect</em> on a tab and log in using the live view.</li>
    </ol>
  </section>

  <section>
    <h2>Open a page</h2>
    <div class="row">
      <input id="url" type="text" placeholder="https://example.com/login" autocomplete="off">
      <button id="open">Open in new tab</button>
    </div>
  </section>

  <section>
    <h2>Open tabs</h2>
    <ul class="tabs" id="tabs"></ul>
  </section>

  <section>
    <h2>Logins</h2>
    <p class="muted">Cookies are saved in the browser profile, so Claude stays logged in to sites you sign in to.</p>
    <button id="clear">Log out of everything (clear cookies)</button>
  </section>

  <p id="msg" class="muted"></p>
</main>
<script>
  const $ = (id) => document.getElementById(id);
  let state = null, ticker = null;
  // DevTools only accepts an IP address, so don't suggest a hostname.
  $("host").textContent = /^\d+\.\d+\.\d+\.\d+$/.test(location.hostname) ? location.hostname : "<home-assistant-ip>";

  function fmt(s) { const m = Math.floor(s / 60); return m + ":" + String(s % 60).padStart(2, "0"); }

  function render(s) {
    state = s;
    const d = s.debug;
    $("summary").textContent = "Browser " + s.browser + " · " + s.tabs.length + " tab(s) · " + s.mcp_sessions + " MCP session(s)";
    if (!$("minutes").value) $("minutes").value = s.debug_default_minutes;
    $("dbg-pill").textContent = d.enabled ? "On" + (d.connections ? " · " + d.connections + " connected" : "") : "Off";
    $("dbg-pill").className = "pill " + (d.enabled ? "on" : "off");
    $("dbg-warn").hidden = !d.enabled;
    $("enable").textContent = d.enabled ? "Extend" : "Enable";
    $("disable").disabled = !d.enabled;
    const tabs = $("tabs"); tabs.innerHTML = "";
    if (!s.tabs.length) { const li = document.createElement("li"); li.className = "muted"; li.textContent = "No open tabs"; tabs.append(li); }
    for (const t of s.tabs) {
      const li = document.createElement("li");
      li.textContent = (t.current ? "● " : "") + (t.title || "(untitled)") + " — " + t.url;
      li.title = t.url;
      tabs.append(li);
    }
    clearInterval(ticker);
    if (d.enabled) {
      let left = d.seconds_left;
      $("countdown").textContent = fmt(left);
      ticker = setInterval(() => { left = Math.max(0, left - 1); $("countdown").textContent = fmt(left); if (!left) refresh(); }, 1000);
    }
  }

  async function call(path, body) {
    $("msg").textContent = "";
    try {
      const r = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || r.statusText);
      render(j);
      if (j.message) $("msg").textContent = j.message;
    } catch (e) { $("msg").textContent = "Error: " + e.message; }
  }
  const refresh = () => call("api/status");

  $("enable").onclick = () => call("api/debug", { enabled: true, minutes: Number($("minutes").value) });
  $("disable").onclick = () => call("api/debug", { enabled: false });
  $("open").onclick = () => { if ($("url").value.trim()) call("api/open", { url: $("url").value.trim() }).then(() => setTimeout(refresh, 1500)); };
  $("url").onkeydown = (e) => { if (e.key === "Enter") $("open").click(); };
  $("clear").onclick = () => { if (confirm("Log the browser out of every website?")) call("api/clear-cookies", {}); };
  refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, 10000);
</script>
</body>
</html>`;
