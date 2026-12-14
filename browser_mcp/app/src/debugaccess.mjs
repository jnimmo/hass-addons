// Timed remote-debugging access, toggled at runtime (no add-on restart).
//
// Chromium always listens for DevTools on the container's loopback
// (config.cdpInternalPort). Nothing outside the container can reach that, and
// web pages can't either: the network guard always refuses loopback. Enabling
// debug access starts a TCP forwarder on config.debugPort, which Home
// Assistant maps to a LAN port, so desktop Chrome's chrome://inspect can attach
// to the headless browser, e.g. to log in to websites by hand. The forwarder
// stops itself after the chosen number of minutes.
import net from "node:net";
import { config } from "./config.mjs";
import { log } from "./log.mjs";

const MAX_MINUTES = 240;

export class DebugAccess {
  constructor(browser) {
    this.browser = browser;
    this.server = null;
    this.sockets = new Set(); // every socket, for teardown
    this.clients = new Set(); // inbound DevTools connections
    this.timer = null;
    this.expiresAt = null;
  }

  get enabled() { return this.server !== null; }

  status() {
    return {
      enabled: this.enabled,
      expires_at: this.expiresAt ? new Date(this.expiresAt).toISOString() : null,
      seconds_left: this.expiresAt ? Math.max(0, Math.round((this.expiresAt - Date.now()) / 1000)) : 0,
      connections: this.clients.size,
      container_port: config.debugPort,
    };
  }

  async enable(minutes = config.debugMinutes) {
    const mins = Math.min(MAX_MINUTES, Math.max(1, Math.round(Number(minutes) || config.debugMinutes)));
    // Have a running browser with at least one tab, so there's something to inspect.
    await this.browser.ensure();
    if (this.browser.tabs.size === 0) await this.browser.newPage();
    this.browser.setKeepAlive(true);

    if (!this.server) {
      this.server = net.createServer((client) => this.#forward(client));
      await new Promise((resolve, reject) => {
        this.server.once("error", reject);
        this.server.listen(config.debugPort, "0.0.0.0", resolve);
      }).catch((e) => {
        this.server = null;
        this.browser.setKeepAlive(false);
        throw new Error(`Could not open debug port ${config.debugPort}: ${e.message}`);
      });
    }

    clearTimeout(this.timer);
    this.expiresAt = Date.now() + mins * 60_000;
    this.timer = setTimeout(() => this.disable("timer expired"), mins * 60_000);
    this.timer.unref();
    log.warn(`Remote debugging ENABLED for ${mins} min on container port ${config.debugPort}. ` +
      "Anyone who can reach that port controls the browser and its logged-in sessions.");
    return this.status();
  }

  disable(reason = "disabled") {
    clearTimeout(this.timer);
    this.timer = null;
    this.expiresAt = null;
    if (this.server) {
      this.server.close();
      for (const s of this.sockets) s.destroy();
      this.sockets.clear();
      this.clients.clear();
      this.server = null;
      log.info(`Remote debugging disabled (${reason})`);
    }
    this.browser.setKeepAlive(false);
    return this.status();
  }

  async #forward(client) {
    const from = client.remoteAddress;
    this.sockets.add(client);
    this.clients.add(client);
    client.on("close", () => { this.sockets.delete(client); this.clients.delete(client); });
    client.on("error", () => {});
    try {
      await this.browser.ensure(); // relaunch if it was closed (e.g. browser_reset)
    } catch (e) {
      log.warn(`Debug connection from ${from} failed: ${e.message}`);
      client.destroy();
      return;
    }
    const upstream = net.connect(config.cdpInternalPort, "127.0.0.1");
    this.sockets.add(upstream);
    upstream.on("close", () => { this.sockets.delete(upstream); client.destroy(); });
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
    client.pipe(upstream).pipe(client);
    log.debug(`Debug connection from ${from}`);
  }
}
