# Changelog

## 1.1.0
- Control panel in the Home Assistant sidebar: browser status, open tabs, open a URL, clear cookies.
- Remote debugging for `chrome://inspect`, switched on from the control panel for a set time (`debug_minutes`, default 15) and off again automatically. No restart needed.
- The browser can no longer reach the add-on's own loopback ports, even with `allow_private_networks` on.
- The "Presenting as" user-agent line is now only logged at debug level.

## 1.0.0
- Initial release: headless Chromium + MCP server (Streamable HTTP and SSE), HTTPS, token auth, private-network guard.
- Presents as regular desktop Chrome (User-Agent, Client Hints, `navigator.webdriver`), matching the installed Chromium version.
