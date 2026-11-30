export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

const SENSITIVE_KEYS = /(x-goog-api-key|x-api-key|authorization|api[_-]?key)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi;
const URL_USERINFO = /(https?:\/\/)[^/@\s]+@/gi;
const URL_QUERY = /(https?:\/\/[^\s?"']*)\?[^\s"']*/gi;
const GENERIC_SECRETS = [
  /sk-[A-Za-z0-9_-]{6,}/g,
  /AIza[0-9A-Za-z_-]{10,}/g,
  /Bearer\s+\S+/gi,
  /os[aqrtcdkw]_[A-Za-z0-9_-]{10,}/g,
];

export function redact(text: string): string {
  let out = text;
  for (const re of GENERIC_SECRETS) {
    out = out.replace(re, "[redacted]");
  }
  out = out.replace(SENSITIVE_KEYS, (_m, k: string, sep: string) => `${k}${sep}[redacted]`);
  out = out.replace(URL_USERINFO, (_m, scheme: string) => `${scheme}[redacted]@`);
  out = out.replace(URL_QUERY, (_m, base: string) => `${base}?[redacted]`);
  return out;
}

export interface LogRecord {
  level: LogLevel;
  msg: string;
  [key: string]: unknown;
}

export type LogSink = (line: string) => void;

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export function createLogger(level: LogLevel, sink: LogSink = (l) => console.log(l)): Logger {
  function write(lv: LogLevel, msg: string, fields?: Record<string, unknown>): void {
    if (LEVEL_ORDER[lv] < LEVEL_ORDER[level]) return;
    const rec: Record<string, unknown> = { level: lv, msg, time: new Date().toISOString(), ...fields };
    sink(redact(JSON.stringify(rec)));
  }
  return {
    debug: (m, f) => write("debug", m, f),
    info: (m, f) => write("info", m, f),
    warn: (m, f) => write("warn", m, f),
    error: (m, f) => write("error", m, f),
  };
}
