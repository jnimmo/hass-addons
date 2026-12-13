// Owns the single Chromium instance: lazy launch, tab bookkeeping, idle shutdown.
import path from "node:path";
import fs from "node:fs";
import { chromium } from "playwright-core";
import { config } from "./config.mjs";
import { log } from "./log.mjs";

export class BrowserManager {
  constructor(proxyUrl) {
    this.proxyUrl = proxyUrl;
    this.browser = null;
    this.context = null;
    this.launching = null;
    this.tabs = new Map(); // id -> Page
    this.pageIds = new WeakMap(); // Page -> id
    this.nextId = 1;
    this.currentId = null;
    this.idleTimer = null;
  }

  touch() {
    clearTimeout(this.idleTimer);
    if (config.idleTimeoutMinutes > 0) {
      this.idleTimer = setTimeout(() => {
        log.info(`Browser idle for ${config.idleTimeoutMinutes} min, closing to free memory`);
        this.close().catch(() => {});
      }, config.idleTimeoutMinutes * 60_000);
      this.idleTimer.unref();
    }
  }

  async ensure() {
    this.touch();
    if (this.context) return this.context;
    if (!this.launching) this.launching = this.#launch().finally(() => { this.launching = null; });
    return this.launching;
  }

  async #launch() {
    const args = [
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=Translate,MediaRouter,OptimizationHints",
      // Chromium bypasses the proxy for localhost by default. Remove that
      // exception so the guard proxy also polices loopback.
      "--proxy-bypass-list=<-loopback>",
    ];
    const contextOptions = {
      viewport: { width: 1280, height: 800 },
      proxy: { server: this.proxyUrl },
      acceptDownloads: false,
      serviceWorkers: "allow",
      ...(config.userAgent && { userAgent: config.userAgent }),
      ...(config.locale && { locale: config.locale }),
      ...(config.timezone && { timezoneId: config.timezone }),
    };
    const launchOptions = {
      headless: true,
      chromiumSandbox: false, // the add-on container is the sandbox; Chrome's needs user namespaces
      executablePath: config.executablePath,
      args,
    };
    log.info("Launching Chromium...");
    if (config.persistProfile) {
      const dir = path.join(config.dataDir, "chromium-profile");
      fs.mkdirSync(dir, { recursive: true });
      // A crash can leave a stale lock that stops the next launch.
      for (const f of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
        try { fs.rmSync(path.join(dir, f), { force: true }); } catch {}
      }
      this.context = await chromium.launchPersistentContext(dir, { ...launchOptions, ...contextOptions });
      this.browser = this.context.browser();
    } else {
      this.browser = await chromium.launch(launchOptions);
      this.context = await this.browser.newContext(contextOptions);
    }
    this.context.setDefaultNavigationTimeout(config.navigationTimeoutMs);
    this.context.setDefaultTimeout(Math.min(config.navigationTimeoutMs, 15000));
    this.context.on("page", (page) => this.#register(page, true));
    this.context.on("close", () => this.#reset());
    for (const page of this.context.pages()) this.#register(page, false);
    log.info("Chromium ready");
    return this.context;
  }

  #register(page, makeCurrent) {
    if (this.pageIds.has(page)) return;
    const id = this.nextId++;
    this.tabs.set(id, page);
    this.pageIds.set(page, id);
    if (makeCurrent || this.currentId === null) this.currentId = id;
    page.on("close", () => {
      this.tabs.delete(id);
      if (this.currentId === id) this.currentId = [...this.tabs.keys()].pop() ?? null;
    });
    page.on("dialog", (d) => d.dismiss().catch(() => {})); // never block on alert()/confirm()
    this.#enforceTabLimit();
  }

  #enforceTabLimit() {
    while (this.tabs.size > Math.max(1, config.maxTabs)) {
      const oldest = [...this.tabs.keys()].find((id) => id !== this.currentId);
      if (oldest === undefined) break;
      const p = this.tabs.get(oldest);
      this.tabs.delete(oldest);
      p.close().catch(() => {});
    }
  }

  #reset() {
    this.browser = null;
    this.context = null;
    this.tabs.clear();
    this.currentId = null;
  }

  idOf(page) { return this.pageIds.get(page); }

  async page(tabId) {
    const ctx = await this.ensure();
    if (tabId !== undefined && tabId !== null) {
      const p = this.tabs.get(Number(tabId));
      if (!p) throw new Error(`No tab with id ${tabId}. Use browser_tabs to list open tabs.`);
      this.currentId = Number(tabId);
      return p;
    }
    const cur = this.currentId !== null && this.tabs.get(this.currentId);
    if (cur && !cur.isClosed()) return cur;
    return this.newPage();
  }

  async newPage() {
    const ctx = await this.ensure();
    const p = await ctx.newPage();
    this.#register(p, true); // no-op if the "page" event already did it
    this.currentId = this.pageIds.get(p);
    return p;
  }

  async close() {
    clearTimeout(this.idleTimer);
    const ctx = this.context, br = this.browser;
    this.#reset();
    if (ctx) await ctx.close().catch(() => {});
    if (br) await br.close().catch(() => {});
  }
}
