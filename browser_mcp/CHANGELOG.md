# Changelog

## 1.1.1
- IPv6: the MCP server, control panel and debug port listen on IPv6 as well as IPv4 (falling back to IPv4 when IPv6 is off).
- IPv6: NAT64 (`64:ff9b::/96`) addresses are checked by the IPv4 address they carry, so IPv4-only sites work on IPv6-only networks with DNS64. 6to4 and IPv4-compatible addresses that wrap a private IPv4 address, and site-local `fec0::/10`, are now blocked.

## 1.1.0
- Control panel in the Home Assistant sidebar: browser status, open tabs, open a URL, clear cookies.
- Remote debugging for `chrome://inspect`, switched on from the control panel for a set time (`debug_minutes`, default 15) and off again automatically. No restart needed.
- The browser can no longer reach the add-on's own loopback ports, even with `allow_private_networks` on.
- The "Presenting as" user-agent line is now only logged at debug level.

## 1.0.0
- Initial release: headless Chromium + MCP server (Streamable HTTP and SSE), HTTPS, token auth, private-network guard.
- Presents as regular desktop Chrome (User-Agent, Client Hints, `navigator.webdriver`), matching the installed Chromium version.
