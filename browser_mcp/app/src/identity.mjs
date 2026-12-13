// Makes the headless browser present itself like regular desktop Chrome.
//
// Out of the box the headless shell gives itself away in three places:
//   - User-Agent header / navigator.userAgent contain "HeadlessChrome"
//   - Client Hints (Sec-CH-UA headers, navigator.userAgentData) list a
//     "HeadlessChrome" brand
//   - navigator.webdriver is true (fixed by a launch flag in browser.mjs)
// On a Pi it would also report "Linux aarch64", while desktop Chrome on Linux
// always reports "X11; Linux x86_64" (Chrome's reduced user agent).
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.mjs";

const require = createRequire(import.meta.url);

// The Chromium build Playwright installs for this playwright-core version.
// Used until the real version is read from the running browser.
function bundledVersion() {
  try {
    // browsers.json isn't in the package's exports map, so read it from disk.
    const file = path.join(path.dirname(require.resolve("playwright-core")), "browsers.json");
    const { browsers } = JSON.parse(fs.readFileSync(file, "utf8"));
    return browsers.find((b) => b.name === "chromium")?.browserVersion || "140.0.0.0";
  } catch {
    return "140.0.0.0";
  }
}

let fullVersion = bundledVersion();

// Returns true if the version changed.
export function setBrowserVersion(product) {
  // product looks like "HeadlessChrome/158.0.8127.88" or "158.0.8127.88"
  const m = String(product || "").match(/(\d+\.\d+\.\d+\.\d+)/);
  if (!m || m[1] === fullVersion) return false;
  fullVersion = m[1];
  return true;
}

function languages() {
  const locale = config.locale || "en-US";
  return [...new Set([locale, locale.split("-")[0], "en"])];
}

// Accept-Language with q-values, as Chrome sends it (for plain HTTP fetches).
export function acceptLanguageHeader() {
  return languages().map((l, i) => (i ? `${l};q=${(1 - i * 0.1).toFixed(1)}` : l)).join(",");
}

// The low-entropy Client Hints Chrome sends on every secure request. Set at
// context level so they apply even to a popup's very first request, before
// the per-page override is in place.
export function clientHintHeaders() {
  const { brands } = identity().userAgentMetadata;
  return {
    "sec-ch-ua": brands.map((b) => `"${b.brand}";v="${b.version}"`).join(", "),
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Linux"',
    "accept-language": acceptLanguageHeader(),
  };
}

export function identity() {
  const major = fullVersion.split(".")[0];
  const userAgent = config.userAgent ||
    `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  const brands = [
    { brand: "Google Chrome", version: major },
    { brand: "Chromium", version: major },
    { brand: "Not.A/Brand", version: "24" },
  ];
  return {
    userAgent,
    platform: "Linux x86_64", // navigator.platform
    // Plain list: Chromium adds the q-values itself.
    acceptLanguage: languages().join(","),
    userAgentMetadata: {
      brands,
      fullVersionList: brands.map((b) => ({
        brand: b.brand,
        version: b.brand === "Not.A/Brand" ? "24.0.0.0" : fullVersion,
      })),
      fullVersion,
      platform: "Linux",
      platformVersion: "",
      architecture: "x86",
      bitness: "64",
      model: "",
      mobile: false,
      wow64: false,
    },
  };
}

// Apply the full identity (including Client Hints) to one page via CDP.
export async function applyIdentity(page) {
  const session = await page.context().newCDPSession(page);
  const id = identity();
  await session.send("Emulation.setUserAgentOverride", {
    userAgent: id.userAgent,
    acceptLanguage: id.acceptLanguage,
    platform: id.platform,
    userAgentMetadata: id.userAgentMetadata,
  });
  // Keep the session attached: Chromium drops Emulation overrides when the
  // DevTools session that set them detaches.
  return session;
}
