// MCP tool definitions for the browser.
import { z } from "zod";
import { config } from "./config.mjs";
import { guardedFetch } from "./netguard.mjs";
import { log } from "./log.mjs";
import { identity, acceptLanguageHeader } from "./identity.mjs";

// Runs in the page: tags visible interactive elements with data-mcp-ref and
// returns the page text plus a compact element list.
const SNAPSHOT_FN = ({ maxElements }) => {
  const SEL = [
    "a[href]", "button", "input:not([type=hidden])", "textarea", "select", "summary",
    "[role=button]", "[role=link]", "[role=tab]", "[role=menuitem]", "[role=checkbox]",
    "[role=radio]", "[role=switch]", "[role=option]", "[role=combobox]", "[role=textbox]",
    "[role=searchbox]", "[contenteditable='']", "[contenteditable=true]",
  ].join(",");
  document.querySelectorAll("[data-mcp-ref]").forEach((e) => e.removeAttribute("data-mcp-ref"));
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim().slice(0, 100);
  const visible = (e) => {
    const r = e.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const s = getComputedStyle(e);
    return s.visibility !== "hidden" && s.display !== "none" && parseFloat(s.opacity) > 0;
  };
  const out = [];
  let n = 0;
  for (const e of document.querySelectorAll(SEL)) {
    if (n >= maxElements) break;
    if (e.disabled || !visible(e)) continue;
    const ref = String(++n);
    e.setAttribute("data-mcp-ref", ref);
    const tag = e.tagName.toLowerCase();
    const role = e.getAttribute("role");
    const isField = tag === "input" || tag === "textarea" || tag === "select";
    const kind = role || (tag === "a" ? "link" : tag === "input" ? `input:${e.type || "text"}` : tag);
    const labelText = e.labels && e.labels[0] ? e.labels[0].innerText : "";
    const label = clean(isField
      ? labelText || e.getAttribute("aria-label") || e.placeholder || e.title || e.name || e.id
      : e.getAttribute("aria-label") || e.innerText || e.title || e.getAttribute("alt") ||
        (e.querySelector("img[alt]") || {}).alt || e.value || "");
    const item = { ref, kind, label };
    if (tag === "a") item.href = e.href;
    if (tag === "input" || tag === "textarea") {
      if (e.type === "checkbox" || e.type === "radio") item.checked = e.checked;
      else if (e.type !== "password") item.value = clean(e.value);
    }
    if (tag === "select") {
      item.value = clean(e.options[e.selectedIndex]?.text);
      item.options = [...e.options].slice(0, 25).map((o) => clean(o.text));
    }
    const r = e.getBoundingClientRect();
    if (r.bottom < 0 || r.top > innerHeight) item.offscreen = true;
    out.push(item);
  }
  const text = (document.body ? document.body.innerText : "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return {
    title: document.title,
    url: location.href,
    text,
    elements: out,
    scrollY: Math.round(scrollY),
    scrollHeight: document.documentElement.scrollHeight,
    viewportHeight: innerHeight,
  };
};

function formatSnapshot(s, { offset = 0, maxChars = 15000, includeElements = true } = {}) {
  const lines = [`Title: ${s.title || "(none)"}`, `URL: ${s.url}`,
    `Scroll: ${s.scrollY}px of ${s.scrollHeight}px (viewport ${s.viewportHeight}px)`, ""];
  const end = Math.min(s.text.length, offset + maxChars);
  const slice = s.text.slice(offset, end);
  lines.push(`--- Page text (chars ${offset}-${end} of ${s.text.length}) ---`);
  lines.push(slice || "(no text)");
  if (end < s.text.length) lines.push(`... [truncated: call browser_snapshot with offset=${end} for more]`);
  if (includeElements && s.elements.length) {
    lines.push("", "--- Interactive elements (pass ref to browser_click / browser_type / browser_select) ---");
    for (const e of s.elements) {
      let l = `[${e.ref}] ${e.kind} "${e.label}"`;
      if (e.href) l += ` -> ${e.href.length > 150 ? e.href.slice(0, 150) + "…" : e.href}`;
      if (e.value !== undefined && e.value !== "") l += ` value="${e.value}"`;
      if (e.checked !== undefined) l += e.checked ? " (checked)" : " (unchecked)";
      if (e.options) l += ` options=[${e.options.join(" | ")}]`;
      if (e.offscreen) l += " (offscreen)";
      lines.push(l);
    }
  }
  return lines.join("\n");
}

async function snapshot(page, opts = {}) {
  const s = await page.evaluate(SNAPSHOT_FN, { maxElements: opts.maxElements ?? 250 });
  return formatSnapshot(s, opts);
}

async function settle(page) {
  await page.waitForLoadState("domcontentloaded", { timeout: 10000 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 2500 }).catch(() => {});
}

function assertNavigable(url) {
  let u;
  try { u = new URL(url); } catch { u = new URL("https://" + url); }
  if (!["http:", "https:"].includes(u.protocol)) throw new Error("Only http:// and https:// URLs are allowed");
  return u.toString();
}

function locate(page, { ref, selector, text }) {
  if (ref !== undefined) return page.locator(`[data-mcp-ref="${String(ref).replace(/"/g, "")}"]`).first();
  if (selector) return page.locator(selector).first();
  if (text) return page.getByText(text, { exact: false }).first();
  throw new Error("Provide one of: ref, selector or text");
}

const text = (t) => ({ content: [{ type: "text", text: t }] });

function cleanError(e) {
  const msg = String(e?.message || e).split("\n").filter((l) => !l.startsWith("Call log") && !l.trim().startsWith("-")).slice(0, 4).join("\n");
  if (/net::ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED|403/.test(msg) && !config.allowPrivateNetworks) {
    return msg + "\n(The target may be on a private network, which this server blocks, or the site is unreachable.)";
  }
  return msg;
}

// Serialise all browser work: tools share one browser and Claude may call
// several tools in parallel.
let queue = Promise.resolve();
function serial(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

export function registerTools(server, browser) {
  const tool = (name, description, schema, handler, annotations = {}) => {
    server.registerTool(name, { description, inputSchema: schema, annotations: { openWorldHint: true, ...annotations } },
      (args) => serial(async () => {
        const started = Date.now();
        try {
          const result = await handler(args || {});
          log.debug(`tool ${name} ok in ${Date.now() - started}ms`);
          return result;
        } catch (e) {
          log.info(`tool ${name} failed: ${String(e?.message || e).split("\n")[0]}`);
          return { isError: true, content: [{ type: "text", text: `Error: ${cleanError(e)}` }] };
        } finally {
          browser.touch();
        }
      }));
  };

  const tabArg = z.number().int().optional().describe("Tab id (default: current tab)");
  const targetArgs = {
    ref: z.union([z.number(), z.string()]).optional().describe("Element ref number from the latest snapshot"),
    selector: z.string().optional().describe("CSS or Playwright selector (alternative to ref)"),
    text: z.string().optional().describe("Visible text to match (alternative to ref)"),
    tab_id: tabArg,
  };

  tool("browser_navigate",
    "Open a URL in the headless browser (traffic leaves from the Home Assistant host's IP) and return the page text and numbered interactive elements.",
    {
      url: z.string().describe("http(s) URL to open"),
      new_tab: z.boolean().optional().describe("Open in a new tab instead of the current one"),
      wait_until: z.enum(["load", "domcontentloaded", "networkidle", "commit"]).optional(),
      max_chars: z.number().int().positive().optional().describe("Max page text to return (default 15000)"),
    },
    async ({ url, new_tab, wait_until, max_chars }) => {
      const target = assertNavigable(url);
      const page = new_tab ? await browser.newPage() : await browser.page();
      const resp = await page.goto(target, { waitUntil: wait_until || "domcontentloaded" });
      await settle(page);
      const status = resp ? `HTTP ${resp.status()}` : "no response (same-document navigation)";
      return text(`Tab ${browser.idOf(page)} · ${status}\n` + await snapshot(page, { maxChars: max_chars ?? 15000 }));
    });

  tool("browser_snapshot",
    "Re-read the current page: text content (paginated with offset) and a numbered list of clickable/typeable elements. Refs change on every snapshot.",
    {
      tab_id: tabArg,
      offset: z.number().int().min(0).optional().describe("Character offset into the page text"),
      max_chars: z.number().int().positive().optional().describe("Max text to return (default 15000)"),
      include_elements: z.boolean().optional().describe("Include interactive element list (default true)"),
    },
    async ({ tab_id, offset, max_chars, include_elements }) => {
      const page = await browser.page(tab_id);
      return text(`Tab ${browser.idOf(page)}\n` + await snapshot(page, {
        offset: offset ?? 0, maxChars: max_chars ?? 15000, includeElements: include_elements ?? true,
      }));
    }, { readOnlyHint: true });

  tool("browser_click",
    "Click an element (by ref from the latest snapshot, selector, or visible text). Returns the resulting page.",
    {
      ...targetArgs,
      button: z.enum(["left", "right", "middle"]).optional(),
      double: z.boolean().optional(),
    },
    async ({ tab_id, button, double, ...target }) => {
      const page = await browser.page(tab_id);
      const before = browser.currentId;
      const loc = locate(page, target);
      await loc.scrollIntoViewIfNeeded().catch(() => {});
      if (double) await loc.dblclick({ button }); else await loc.click({ button });
      await page.waitForTimeout(300);
      let active = page;
      if (browser.currentId !== before) {
        active = await browser.page();
        await active.waitForLoadState("domcontentloaded").catch(() => {});
      }
      await settle(active);
      const note = active !== page ? `Click opened new tab ${browser.idOf(active)} (now current).\n` : "";
      return text(note + await snapshot(active, { maxChars: 8000 }));
    });

  tool("browser_type",
    "Type text into an input/textarea/contenteditable (by ref, selector or text). Replaces existing content unless clear=false.",
    {
      ...targetArgs,
      value: z.string().describe("Text to type"),
      clear: z.boolean().optional().describe("Replace existing content (default true)"),
      submit: z.boolean().optional().describe("Press Enter afterwards"),
    },
    async ({ tab_id, value, clear, submit, ...target }) => {
      const page = await browser.page(tab_id);
      const loc = locate(page, target);
      if (clear === false) { await loc.click(); await page.keyboard.type(value, { delay: 15 }); }
      else await loc.fill(value);
      if (submit) { await loc.press("Enter"); await settle(page); }
      return text(await snapshot(page, { maxChars: submit ? 8000 : 2000 }));
    });

  tool("browser_select",
    "Choose an option in a <select> element by its visible label (or value).",
    { ...targetArgs, option: z.string().describe("Option label or value") },
    async ({ tab_id, option, ...target }) => {
      const page = await browser.page(tab_id);
      const loc = locate(page, target);
      try { await loc.selectOption({ label: option }); } catch { await loc.selectOption(option); }
      await settle(page);
      return text(await snapshot(page, { maxChars: 4000 }));
    });

  tool("browser_hover", "Hover the mouse over an element (to reveal menus/tooltips).", targetArgs,
    async ({ tab_id, ...target }) => {
      const page = await browser.page(tab_id);
      await locate(page, target).hover();
      await page.waitForTimeout(400);
      return text(await snapshot(page, { maxChars: 4000 }));
    });

  tool("browser_press_key",
    "Press a keyboard key or chord on the focused element, e.g. Enter, Escape, Tab, ArrowDown, PageDown, Control+A.",
    { key: z.string(), tab_id: tabArg },
    async ({ key, tab_id }) => {
      const page = await browser.page(tab_id);
      await page.keyboard.press(key);
      await settle(page);
      return text(await snapshot(page, { maxChars: 4000 }));
    });

  tool("browser_scroll",
    "Scroll the page (or scroll an element into view with ref).",
    {
      direction: z.enum(["down", "up", "top", "bottom"]).optional(),
      pixels: z.number().int().positive().optional().describe("Default: one viewport"),
      ref: z.union([z.number(), z.string()]).optional(),
      tab_id: tabArg,
    },
    async ({ direction = "down", pixels, ref, tab_id }) => {
      const page = await browser.page(tab_id);
      if (ref !== undefined) await locate(page, { ref }).scrollIntoViewIfNeeded();
      else await page.evaluate(({ direction, pixels }) => {
        const step = pixels || Math.round(innerHeight * 0.9);
        if (direction === "top") scrollTo(0, 0);
        else if (direction === "bottom") scrollTo(0, document.documentElement.scrollHeight);
        else scrollBy(0, direction === "up" ? -step : step);
      }, { direction, pixels });
      await page.waitForTimeout(500); // allow lazy-loaded content
      return text(await snapshot(page, { maxChars: 6000 }));
    });

  tool("browser_history", "Go back, forward, or reload the current tab.",
    { action: z.enum(["back", "forward", "reload"]), tab_id: tabArg },
    async ({ action, tab_id }) => {
      const page = await browser.page(tab_id);
      if (action === "back") await page.goBack();
      else if (action === "forward") await page.goForward();
      else await page.reload();
      await settle(page);
      return text(await snapshot(page, { maxChars: 8000 }));
    });

  tool("browser_screenshot",
    "Take a JPEG screenshot of the current tab (viewport by default). Use when layout/visuals matter.",
    {
      tab_id: tabArg,
      full_page: z.boolean().optional().describe("Capture the whole page (capped at 6000px tall)"),
      ref: z.union([z.number(), z.string()]).optional().describe("Screenshot just this element"),
      quality: z.number().int().min(20).max(100).optional(),
    },
    async ({ tab_id, full_page, ref, quality }) => {
      const page = await browser.page(tab_id);
      const opts = { type: "jpeg", quality: quality ?? 70 };
      let buf;
      if (ref !== undefined) buf = await locate(page, { ref }).screenshot(opts);
      else if (full_page) {
        const h = await page.evaluate(() => document.documentElement.scrollHeight);
        const vw = page.viewportSize()?.width || 1280;
        buf = h > 6000
          ? await page.screenshot({ ...opts, fullPage: true, clip: { x: 0, y: 0, width: vw, height: 6000 } })
          : await page.screenshot({ ...opts, fullPage: true });
      } else buf = await page.screenshot(opts);
      return {
        content: [
          { type: "image", data: buf.toString("base64"), mimeType: "image/jpeg" },
          { type: "text", text: `Screenshot of ${page.url()}` },
        ],
      };
    }, { readOnlyHint: true });

  tool("browser_tabs", "List, open, switch to, or close tabs.",
    {
      action: z.enum(["list", "new", "switch", "close"]),
      tab_id: z.number().int().optional().describe("Tab for switch/close"),
      url: z.string().optional().describe("URL for new tab"),
    },
    async ({ action, tab_id, url }) => {
      if (action === "new") {
        const page = await browser.newPage();
        if (url) { await page.goto(assertNavigable(url)); await settle(page); }
        return text(`Opened tab ${browser.idOf(page)}\n` + (url ? await snapshot(page, { maxChars: 8000 }) : ""));
      }
      await browser.ensure();
      if (action === "switch") {
        const page = await browser.page(tab_id);
        await page.bringToFront().catch(() => {});
        return text(`Switched to tab ${tab_id}\n` + await snapshot(page, { maxChars: 8000 }));
      }
      if (action === "close") {
        const id = tab_id ?? browser.currentId;
        const page = browser.tabs.get(Number(id));
        if (!page) throw new Error(`No tab ${id}`);
        await page.close();
      }
      const rows = [];
      for (const [id, p] of browser.tabs) {
        const title = await p.title().catch(() => "");
        rows.push(`${id === browser.currentId ? "*" : " "} [${id}] ${title || "(untitled)"} — ${p.url()}`);
      }
      return text(rows.length ? rows.join("\n") : "No open tabs");
    });

  tool("browser_wait", "Wait for text or a selector to appear, or for a number of seconds.",
    {
      text: z.string().optional(),
      selector: z.string().optional(),
      seconds: z.number().min(0).max(60).optional(),
      tab_id: tabArg,
    },
    async ({ text: t, selector, seconds, tab_id }) => {
      const page = await browser.page(tab_id);
      if (t) await page.getByText(t).first().waitFor({ timeout: 30000 });
      if (selector) await page.locator(selector).first().waitFor({ timeout: 30000 });
      if (seconds) await page.waitForTimeout(seconds * 1000);
      return text(await snapshot(page, { maxChars: 6000 }));
    });

  if (config.enableEvaluate) {
    tool("browser_evaluate",
      "Run JavaScript in the page and return the JSON result. Pass an expression, or a function body using 'return'.",
      { script: z.string(), tab_id: tabArg },
      async ({ script, tab_id }) => {
        const page = await browser.page(tab_id);
        const src = /\breturn\b/.test(script) ? `(async () => { ${script} })()` : script;
        const result = await page.evaluate(src);
        let out;
        try { out = JSON.stringify(result, null, 2); } catch { out = String(result); }
        out = out === undefined ? "undefined" : out;
        return text(out.length > 50000 ? out.slice(0, 50000) + "\n…[truncated]" : out);
      });
  }

  tool("web_search",
    "Search the web from the Home Assistant host (DuckDuckGo, falling back to Bing). Returns titles, URLs and snippets.",
    {
      query: z.string(),
      engine: z.enum(["duckduckgo", "bing"]).optional(),
      max_results: z.number().int().min(1).max(30).optional(),
    },
    async ({ query, engine, max_results = 10 }) => {
      const page = await browser.newPage();
      try {
        const engines = engine ? [engine] : ["duckduckgo", "bing"];
        for (const eng of engines) {
          const url = eng === "bing"
            ? `https://www.bing.com/search?q=${encodeURIComponent(query)}`
            : `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
          try {
            await page.goto(url, { waitUntil: "domcontentloaded" });
          } catch (e) { log.debug(`search ${eng} failed`, e.message); continue; }
          const results = await page.evaluate((eng) => {
            const pick = eng === "bing"
              ? [...document.querySelectorAll("li.b_algo")].map((r) => ({
                  title: r.querySelector("h2")?.innerText, href: r.querySelector("h2 a")?.href,
                  snippet: r.querySelector(".b_caption p, .b_lineclamp2, .b_paractl")?.innerText }))
              : [...document.querySelectorAll(".result:not(.result--ad)")].map((r) => ({
                  title: r.querySelector(".result__a")?.innerText, href: r.querySelector(".result__a")?.href,
                  snippet: r.querySelector(".result__snippet")?.innerText }));
            return pick.filter((r) => r.title && r.href);
          }, eng);
          if (!results.length) continue;
          const decoded = results.slice(0, max_results).map((r, i) => {
            let href = r.href;
            try {
              const u = new URL(href);
              if (u.hostname.endsWith("duckduckgo.com") && u.searchParams.get("uddg")) href = u.searchParams.get("uddg");
            } catch {}
            return `${i + 1}. ${r.title.trim()}\n   ${href}\n   ${(r.snippet || "").replace(/\s+/g, " ").trim()}`;
          });
          return text(`Results from ${eng} for "${query}":\n\n${decoded.join("\n\n")}`);
        }
        throw new Error("No results (the search engine may be showing a CAPTCHA). Try browser_navigate to a search page instead.");
      } finally {
        await page.close().catch(() => {});
      }
    }, { readOnlyHint: true });

  tool("web_fetch",
    "Fetch a URL with a plain HTTP GET (no JavaScript) from the Home Assistant host. Good for APIs, JSON, RSS and simple pages.",
    {
      url: z.string(),
      max_chars: z.number().int().positive().optional().describe("Default 30000"),
      raw: z.boolean().optional().describe("Return HTML source instead of extracted text"),
    },
    async ({ url, max_chars = 30000, raw }) => {
      const r = await guardedFetch(assertNavigable(url), {
        headers: {
          "user-agent": identity().userAgent,
          "accept-language": acceptLanguageHeader(),
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,*/*;q=0.8",
        },
      });
      const type = String(r.headers["content-type"] || "");
      let body;
      if (/image|audio|video|octet-stream|pdf|zip/.test(type)) body = `[binary content: ${type}, ${r.body.length} bytes]`;
      else {
        body = r.body.toString("utf8");
        if (!raw && /html/.test(type)) {
          body = body
            .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, " ")
            .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr|section|article)>/gi, "\n")
            .replace(/<[^>]+>/g, " ")
            .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
            .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
            .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n\n").trim();
        }
      }
      const cut = body.length > max_chars ? body.slice(0, max_chars) + `\n…[truncated, ${body.length} chars total]` : body;
      return text(`HTTP ${r.status} ${type}\nFinal URL: ${r.url}${r.truncated ? "\n(download capped at 2 MB)" : ""}\n\n${cut}`);
    }, { readOnlyHint: true });

  tool("browser_reset",
    "Close the browser completely (frees memory on the Pi). Cookies persist if persist_profile is on. It relaunches on next use.",
    {},
    async () => { await browser.close(); return text("Browser closed."); });
}
