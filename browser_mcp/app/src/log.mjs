import { config } from "./config.mjs";

const LEVELS = { debug: 10, info: 20, warning: 30, error: 40 };
const threshold = LEVELS[config.logLevel] ?? LEVELS.info;

function emit(level, args) {
  if (LEVELS[level] < threshold) return;
  const ts = new Date().toISOString().replace("T", " ").slice(0, 19);
  const fn = level === "error" ? console.error : console.log;
  fn(`[${ts}] ${level.toUpperCase().padEnd(7)}`, ...args);
}

export const log = {
  debug: (...a) => emit("debug", a),
  info: (...a) => emit("info", a),
  warn: (...a) => emit("warning", a),
  error: (...a) => emit("error", a),
};
