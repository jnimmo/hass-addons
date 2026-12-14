# Browser MCP

Runs a headless Chromium on your Home Assistant host and exposes it as a
remote **MCP server**, so Claude can search and browse the web, and every
request leaves from **your home IP**.

## Endpoints

| Transport | URL |
|---|---|
| Streamable HTTP (use this) | `https://<public-host>/<token>/mcp` |
| SSE (legacy fallback) | `https://<public-host>/<token>/sse` |
| Health check (no auth) | `/health` |

The token can go in the URL path (claude.ai connectors can't send custom
headers) or in an `Authorization: Bearer <token>` header.

## Setup with a Cloudflare tunnel (recommended)

1. Install and start the add-on. If you left `auth_token` empty, copy the
   generated token from the **Log** tab. Better: set your own 32+ character
   random token (`openssl rand -base64 32 | tr -d '/+='`).
2. Leave `ssl` **off** and the network port **empty**. Cloudflare provides the
   public HTTPS certificate, and `cloudflared` reaches the add-on over Home
   Assistant's internal network, so it isn't exposed on your LAN.
3. Add a public hostname to your tunnel that points to the add-on's internal hostname:
   - Add-on installed from a **local** folder (`/addons`): `http://local-browser-mcp:8787`
   - Installed from this repository (jnimmo/hass-addons): `http://<hash>-browser-mcp:8787`, where
     the hostname is shown on the add-on's **Info** page.

   With the Cloudflared add-on, that looks like:
   ```yaml
   additional_hosts:
     - hostname: browser.example.com
       service: http://local-browser-mcp:8787
   ```
   With a dashboard-managed tunnel, add the same thing under
   *Public Hostnames* (type `HTTP`).
4. Check it: `https://browser.example.com/health` should return `{"status":"ok",...}`.

### Cloudflare Access: important

Claude connects to your server **from Anthropic's cloud**, not from your device,
so it can't complete an interactive Cloudflare Access login. If an Access
application covers this hostname, Claude's connection will be blocked. Options:

- **Bypass Access for this hostname** and rely on the add-on's token, which is
  strong if it's long and random. This is the simplest option and the one that
  works with claude.ai.
- Bypass Access only for **Anthropic's published outbound IP ranges** (see Anthropic's
  docs on IP addresses) and keep Access for everyone else.
- **Claude Code only:** keep Access and use a *service token*. Claude Code can send
  the `CF-Access-Client-Id` / `CF-Access-Client-Secret` headers (see below).
  claude.ai connectors can't send custom headers.

Make sure Cloudflare doesn't cache or transform `/mcp` responses. Tunnels pass
streaming responses through by default.

## Connecting Claude

**claude.ai / Claude Desktop:** Settings → Connectors → *Add custom connector*.
URL: `https://browser.example.com/<token>/mcp`. Leave the OAuth fields empty.

**Claude Code:**
```bash
claude mcp add --transport http browser https://browser.example.com/mcp \
  --header "Authorization: Bearer <token>"
# behind Access with a service token, also add:
#   --header "CF-Access-Client-Id: <id>" --header "CF-Access-Client-Secret: <secret>"
```

## Tools

| Tool | What it does |
|---|---|
| `web_search` | DuckDuckGo search (falls back to Bing) |
| `browser_navigate` | Open a URL; returns page text + numbered interactive elements |
| `browser_snapshot` | Re-read the page (paginated with `offset`) |
| `browser_click` / `browser_type` / `browser_select` / `browser_hover` | Interact using `ref` numbers, a CSS selector, or visible text |
| `browser_press_key`, `browser_scroll`, `browser_history`, `browser_wait` | Navigation helpers |
| `browser_screenshot` | JPEG of the viewport, full page, or one element |
| `browser_tabs` | List / open / switch / close tabs |
| `browser_evaluate` | Run JavaScript in the page (disable with `enable_evaluate: false`) |
| `web_fetch` | Plain HTTP GET (no JS) for APIs/JSON/RSS |
| `browser_reset` | Close Chromium to free RAM |

## Options

| Option | Default | Notes |
|---|---|---|
| `auth_token` | *(generated)* | Secret for the URL / Bearer header |
| `ssl`, `certfile`, `keyfile` | off | Only for direct port-forwarding; certs come from `/ssl` |
| `allow_private_networks` | off | See *Security* |
| `blocked_domains` | `[]` | Domains (and subdomains) to refuse |
| `persist_profile` | on | Keeps cookies/logins in `/data` |
| `idle_timeout_minutes` | 10 | Close Chromium when idle (0 = never) |
| `max_tabs` | 6 | Oldest tabs are closed beyond this |
| `navigation_timeout_seconds` | 30 | |
| `enable_evaluate` | on | Expose `browser_evaluate` |
| `debug_minutes` | 15 | How long remote debugging stays on after you enable it |
| `user_agent`, `locale`, `timezone` | – | e.g. `en-NZ`, `Pacific/Auckland` |

## Security

- Everything except `/health` needs the token. Treat the connector URL like a password.
- **Private-network guard:** all browser and `web_fetch` traffic goes through a built-in
  filtering proxy that refuses loopback, LAN (10/8, 172.16/12, 192.168/16), CGNAT,
  link-local and IPv6 private ranges. It checks the resolved IP, so it also covers
  redirects, iframes, `fetch()` and WebSockets, and DNS-rebinding tricks. This stops
  a malicious page from steering Claude into your router, NAS or Home Assistant.
  Only enable `allow_private_networks` if you really want that.
- Logged-in sessions persist with `persist_profile`, so Claude can act as you on any
  site you log into. Use a dedicated browser profile mindset.

## Control panel

The add-on adds a **Browser MCP** page to the Home Assistant sidebar (behind your
Home Assistant login). It shows the browser's status and open tabs, can open a
URL in a new tab, can log the browser out of every site (clear cookies), and
switches remote debugging on and off.

## Logging in to websites (remote debugging)

To let Claude use a site that needs a login, sign in once yourself through
desktop Chrome's DevTools. The cookies are saved in the browser profile
(`persist_profile`), so the session survives restarts.

1. **One-time setup:** in *Configuration → Network*, set a host port for
   `9222/tcp` (e.g. `9222`) and restart the add-on. The port stays closed until
   you switch debugging on.
2. In the **Browser MCP** sidebar panel, click **Enable**. It switches itself off
   after `debug_minutes` (default 15). Click **Extend** for more time, or **Disable now**
   when you're done. No restart is needed either way.
3. Optionally type the login page's URL under *Open a page*.
4. In desktop Chrome on the same network, open `chrome://inspect`, click
   **Configure…** and add `<home-assistant-ip>:9222`. Use the IP address: Chrome's
   DevTools rejects hostnames.
5. Under **Remote Target**, click **inspect** on the tab, then log in using the live view.
6. Disable debugging, or let it time out.

**Security:** while debugging is on, anyone who can reach that port fully controls
the browser, including every site it's logged in to. Only map the port on your LAN,
never route it through the Cloudflare tunnel, and keep the time short. Claude can't
switch debugging on: only the control panel can. Some sites (notably Google) refuse
sign-in from automated browsers, and logins expire on the site's own schedule.

## Browser identity

By default the browser presents itself as regular desktop Chrome on Linux, not
as a headless/automated browser:

- `User-Agent` is `Mozilla/5.0 (X11; Linux x86_64) … Chrome/<version>.0.0.0 Safari/537.36`,
  using the real installed Chromium version, and the same string is sent by `web_fetch`.
- Client Hints (`Sec-CH-UA*` headers and `navigator.userAgentData`) list
  `Google Chrome` / `Chromium` instead of `HeadlessChrome`.
- `navigator.webdriver` is `false` and `navigator.platform` is `Linux x86_64`
  (desktop Chrome reports x86_64 on every Linux machine, so the Pi's ARM CPU isn't revealed).
- `Accept-Language` follows the `locale` option (e.g. `en-NZ,en;q=0.9`).

Known gap: the very first request of a tab opened by a link (`target=_blank`)
can still carry the `HeadlessChrome` brand in the extended Client Hints that
some sites ask for. Everything after that first request is correct.

This changes what the browser *says* it is, not how it behaves. Sites with
aggressive bot detection may still notice it.

## Resource use (Pi 4B)

Chromium headless shell uses about 150–400 MB of RAM with a few tabs open. It launches
on first use and shuts down after `idle_timeout_minutes`. The first build on the Pi
downloads Chromium and takes several minutes.
