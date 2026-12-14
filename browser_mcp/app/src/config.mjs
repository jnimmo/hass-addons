// Loads add-on options. In Home Assistant the Supervisor writes the user's
// options to /data/options.json; outside HA (local dev) env vars are used.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const DATA_DIR = process.env.DATA_DIR || "/data";
const OPTIONS_FILE = path.join(DATA_DIR, "options.json");

function readOptions() {
  try {
    return JSON.parse(fs.readFileSync(OPTIONS_FILE, "utf8"));
  } catch {
    return {};
  }
}

const o = readOptions();
const env = process.env;

const pick = (key, envKey, fallback) => {
  if (o[key] !== undefined && o[key] !== null && o[key] !== "") return o[key];
  if (env[envKey] !== undefined && env[envKey] !== "") return env[envKey];
  return fallback;
};
const bool = (v) => v === true || v === "true" || v === "1";
const list = (v) =>
  Array.isArray(v) ? v : typeof v === "string" && v ? v.split(",").map((s) => s.trim()).filter(Boolean) : [];

function resolveToken() {
  const configured = String(pick("auth_token", "AUTH_TOKEN", "")).trim();
  if (configured) return { token: configured, generated: false };
  // No token configured: generate one and persist it so it survives restarts.
  const file = path.join(DATA_DIR, "auth_token");
  try {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (existing) return { token: existing, generated: true };
  } catch {}
  const token = crypto.randomBytes(24).toString("base64url");
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(file, token, { mode: 0o600 });
  } catch {}
  return { token, generated: true };
}

const { token, generated } = resolveToken();

export const config = {
  dataDir: DATA_DIR,
  port: Number(pick("port", "PORT", 8787)),
  authToken: token,
  tokenGenerated: generated,
  ssl: bool(pick("ssl", "SSL", false)),
  certfile: path.resolve("/ssl", String(pick("certfile", "CERTFILE", "fullchain.pem"))),
  keyfile: path.resolve("/ssl", String(pick("keyfile", "KEYFILE", "privkey.pem"))),
  allowPrivateNetworks: bool(pick("allow_private_networks", "ALLOW_PRIVATE_NETWORKS", false)),
  blockedDomains: list(pick("blocked_domains", "BLOCKED_DOMAINS", [])).map((d) => d.toLowerCase()),
  persistProfile: bool(pick("persist_profile", "PERSIST_PROFILE", true)),
  idleTimeoutMinutes: Number(pick("idle_timeout_minutes", "IDLE_TIMEOUT_MINUTES", 10)),
  maxTabs: Number(pick("max_tabs", "MAX_TABS", 6)),
  navigationTimeoutMs: Number(pick("navigation_timeout_seconds", "NAVIGATION_TIMEOUT_SECONDS", 30)) * 1000,
  userAgent: String(pick("user_agent", "USER_AGENT", "")),
  locale: String(pick("locale", "LOCALE", "")),
  timezone: String(pick("timezone", "TZ_OVERRIDE", "")),
  debugPort: Number(pick("debug_port", "DEBUG_PORT", 9222)),
  debugMinutes: Number(pick("debug_minutes", "DEBUG_MINUTES", 15)),
  cdpInternalPort: Number(env.CDP_INTERNAL_PORT || 9223),
  ingressPort: Number(env.INGRESS_PORT || 8099),
  // Outside Home Assistant (local dev) there is no Supervisor to proxy ingress.
  ingressAllowAll: env.INGRESS_ALLOW_ALL === "1",
  enableEvaluate: bool(pick("enable_evaluate", "ENABLE_EVALUATE", true)),
  logLevel: String(pick("log_level", "LOG_LEVEL", "info")),
  executablePath: env.CHROMIUM_PATH || undefined,
};
