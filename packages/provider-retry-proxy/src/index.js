// @bun
// src/index.ts
import * as path2 from "path";
import * as fs2 from "fs";

// src/proxy.ts
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

// src/retryClassifier.ts
var MAX_RETRY_ERROR_DEPTH = 3;
var RATE_LIMIT_STATUS_CODES = new Set([429, 529]);
var RATE_LIMIT_ERROR_CODES = new Set([
  "429",
  "529",
  "rate_limit_exceeded",
  "rate_limited",
  "too_many_requests",
  "quota_exceeded",
  "resource_exhausted",
  "throttled",
  "throttling"
]);
var RATE_LIMIT_ERROR_TYPES = new Set(["rate_limit_error", "throttling_error"]);
var RATE_LIMIT_MESSAGE_PATTERNS = [
  "rate limit",
  "rate-limited",
  "rate_limited",
  "too many requests",
  "limit exceeded",
  "quota exceeded",
  "resource exhausted",
  "temporarily overloaded",
  "throttled",
  "throttling"
];
var RATE_LIMIT_MESSAGE_PATTERNS_ZH = ["\u8BF7\u6C42\u8FC7\u4E8E\u9891\u7E41", "\u8BBF\u95EE\u91CF\u8FC7\u5927", "\u9650\u6D41"];
var PERMANENT_ERROR_MESSAGE_PATTERNS = [
  "per day",
  "daily quota",
  "per month",
  "monthly quota",
  "billing",
  "upgrade your plan",
  "context length",
  "maximum context",
  "prompt too long"
];
var PERMANENT_ERROR_MESSAGE_PATTERNS_ZH = ["\u6BCF\u65E5\u914D\u989D", "\u6708\u5EA6\u914D\u989D", "\u8D26\u5355", "\u5347\u7EA7\u5957\u9910", "\u4E0A\u4E0B\u6587\u957F\u5EA6", "\u63D0\u793A\u8BCD\u8FC7\u957F"];
function isRecord(value) {
  return typeof value === "object" && value !== null;
}
function hasPermanentErrorSignal(error, deep = 0) {
  if (!isRecord(error) || deep > MAX_RETRY_ERROR_DEPTH) {
    return false;
  }
  const message = typeof error.message === "string" ? error.message : "";
  if (message) {
    const normalizedMessage = message.toLowerCase();
    if (PERMANENT_ERROR_MESSAGE_PATTERNS.some((p) => normalizedMessage.includes(p)) || PERMANENT_ERROR_MESSAGE_PATTERNS_ZH.some((p) => message.includes(p))) {
      return true;
    }
  }
  return isRecord(error.error) && hasPermanentErrorSignal(error.error, deep + 1) || isRecord(error.cause) && hasPermanentErrorSignal(error.cause, deep + 1);
}
function isRateLimitLikeError(error, deep = 0) {
  if (!isRecord(error) || deep > MAX_RETRY_ERROR_DEPTH) {
    return false;
  }
  if (hasPermanentErrorSignal(error, deep)) {
    return false;
  }
  if (RATE_LIMIT_STATUS_CODES.has(error.status)) {
    return true;
  }
  if (RATE_LIMIT_STATUS_CODES.has(error.statusCode)) {
    return true;
  }
  const code = typeof error.code === "string" || typeof error.code === "number" ? String(error.code).toLowerCase() : "";
  if (code && RATE_LIMIT_ERROR_CODES.has(code)) {
    return true;
  }
  const type = typeof error.type === "string" ? error.type.toLowerCase() : "";
  if (type && RATE_LIMIT_ERROR_TYPES.has(type)) {
    return true;
  }
  const message = typeof error.message === "string" ? error.message : "";
  if (message) {
    const normalizedMessage = message.toLowerCase();
    if (normalizedMessage.includes("429") || normalizedMessage.includes("529")) {
      return true;
    }
    if (RATE_LIMIT_MESSAGE_PATTERNS.some((p) => normalizedMessage.includes(p))) {
      return true;
    }
    if (RATE_LIMIT_MESSAGE_PATTERNS_ZH.some((p) => message.includes(p))) {
      return true;
    }
    if (normalizedMessage.includes("codex.rate_limits")) {
      return true;
    }
    if (normalizedMessage.includes("when snapshot hasn't been set yet") && normalizedMessage.includes("expected 'response.created' event") && normalizedMessage.includes("got response.failed")) {
      return true;
    }
  }
  if (isRecord(error.error) && isRateLimitLikeError(error.error, deep + 1)) {
    return true;
  }
  if (isRecord(error.cause) && isRateLimitLikeError(error.cause, deep + 1)) {
    return true;
  }
  return false;
}
function isNetworkError(error) {
  if (!error.message || typeof error.message !== "string") {
    return false;
  }
  const msg = error.message.toLowerCase();
  if (msg === "terminated") {
    return true;
  }
  const networkErrorPatterns = [
    /^terminated$/,
    /\betimedout\b/,
    /\beconnrefused\b/,
    /\beconnreset\b/,
    /\behostunreach\b/,
    /\benotfound\b/,
    /\bfetch failed\b/,
    /\bsocket hang up\b/,
    /\bsocket hangup\b/,
    /\bproxy\s+error\b/,
    /\beof\b/,
    /\bend of file\b/
  ];
  for (const pattern of networkErrorPatterns) {
    if (pattern.test(msg)) {
      return true;
    }
  }
  return false;
}
function isServerError(error) {
  const isRetriableStatus = (code) => code === 502 || code === 503 || code === 504;
  if (isRetriableStatus(error.status) || isRetriableStatus(error.statusCode)) {
    return true;
  }
  if (error.code !== undefined && error.code !== null) {
    const code = String(error.code);
    if (code === "10012" || code.toLowerCase() === "engineinternalerror") {
      return true;
    }
  }
  if (error.message && typeof error.message === "string") {
    const msg = error.message.toLowerCase();
    if (msg.includes("service unavailable") || msg.includes("system is busy") || msg.includes("bad gateway") || msg.includes("gateway timeout") || msg.includes("engineinternalerror") || msg.includes("please try again later") || msg.includes("\u670D\u52A1\u7E41\u5FD9") || msg.includes("\u7CFB\u7EDF\u7E41\u5FD9") || msg.includes("\u670D\u52A1\u6682\u65F6\u4E0D\u53EF\u7528") || msg.includes("\u8BF7\u7A0D\u540E\u91CD\u8BD5")) {
      return true;
    }
  }
  return false;
}

// src/retryManager.ts
var DEFAULT_RETRY_CONFIG = {
  enabled: true,
  maxAttempts: 3,
  initialDelayMs: 1000,
  maxDelayMs: 15000
};
var noopLogger = {
  trace: () => {},
  info: () => {},
  warn: () => {},
  error: () => {}
};

class RetryManager {
  config;
  logger;
  static UNLIMITED_RETRY_MAX_ELAPSED_MS = 30 * 60 * 1000;
  constructor(config, logger) {
    this.config = { ...DEFAULT_RETRY_CONFIG, ...config };
    this.logger = logger ?? noopLogger;
  }
  async executeWithRetry(operation, isRetryable, providerName, options) {
    let lastError;
    let attempt = 0;
    this.logger.trace(`[${providerName}] Starting initial request`);
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!isRetryable(lastError)) {
        this.logger.warn(`[${providerName}] Initial request failed (non-retryable): ${lastError.message}`);
        throw lastError;
      }
      this.logger.warn(`[${providerName}] Initial request failed: ${lastError.message}`);
      if (!this.config.enabled) {
        this.logger.warn(`[${providerName}] Retry disabled, propagating error`);
        throw lastError;
      }
      this.logger.warn(`[${providerName}] Starting retry flow`);
    }
    this.throwIfCancelled(providerName, options?.shouldCancel);
    const isUnlimited = this.config.maxAttempts === -1;
    const unlimitedRetryStartMs = Date.now();
    while (isUnlimited || attempt < this.config.maxAttempts) {
      if (isUnlimited && Date.now() - unlimitedRetryStartMs > RetryManager.UNLIMITED_RETRY_MAX_ELAPSED_MS) {
        this.logger.error(`[${providerName}] Infinite retry exceeded max elapsed time (${RetryManager.UNLIMITED_RETRY_MAX_ELAPSED_MS / 60000}min), aborting`);
        break;
      }
      attempt++;
      const actualDelayMs = this.calculateDelayMs(attempt);
      this.logger.info(`[${providerName}] Retrying in ${actualDelayMs}ms...`);
      options?.onRetryScheduled?.(attempt, this.config.maxAttempts, actualDelayMs);
      await this.delay(actualDelayMs, providerName, options?.shouldCancel);
      this.throwIfCancelled(providerName, options?.shouldCancel);
      const totalLabel = isUnlimited ? "\u221E" : `${this.config.maxAttempts}`;
      this.logger.info(`[${providerName}] Retry attempt #${attempt}/${totalLabel}`);
      options?.onRetryAttempt?.(attempt, this.config.maxAttempts);
      try {
        const result = await operation();
        this.logger.info(`[${providerName}] Retry succeeded after attempt ${attempt}`);
        return result;
      } catch (error) {
        lastError = error;
        if (!isRetryable(lastError)) {
          this.logger.warn(`[${providerName}] Retry attempt ${attempt} failed (non-retryable): ${lastError.message}`);
          throw lastError;
        }
        this.logger.warn(`[${providerName}] Retry attempt ${attempt} failed, preparing next retry: ${lastError.message}`);
      }
    }
    if (lastError) {
      this.logger.error(`[${providerName}] All retry attempts failed: ${lastError.message}`);
      throw lastError;
    }
    throw new Error(`[${providerName}] Unknown error after retry exhaustion`);
  }
  async delay(ms, providerName, shouldCancel) {
    const pollIntervalMs = 100;
    let remainingMs = ms;
    while (remainingMs > 0) {
      this.throwIfCancelled(providerName, shouldCancel);
      const waitMs = Math.min(pollIntervalMs, remainingMs);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      remainingMs -= waitMs;
    }
  }
  throwIfCancelled(providerName, shouldCancel) {
    if (!shouldCancel?.())
      return;
    this.logger.info(`[${providerName}] Retry flow cancelled`);
    const error = new Error(`[${providerName}] Request cancelled`);
    error.name = "Canceled";
    throw error;
  }
  calculateDelayMs(attempt) {
    const triangularMultiplier = attempt * (attempt + 1) / 2;
    return Math.min(this.config.initialDelayMs * triangularMultiplier, this.config.maxDelayMs);
  }
}
function isRetryableError(error) {
  return isRateLimitLikeError(error) || isNetworkError(error) || isServerError(error);
}

// src/utils/rotating-log.ts
import { appendFileSync, statSync, renameSync, unlinkSync, readdirSync } from "fs";
import { dirname, join, basename } from "path";
var DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
var DEFAULT_MAX_FILES = 3;
var DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

class RotatingLog {
  filePath;
  maxBytes;
  maxFiles;
  maxAgeMs;
  baseName;
  dir;
  activeFileName;
  constructor(opts) {
    this.filePath = opts.filePath;
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
    this.maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    this.dir = dirname(this.filePath);
    this.activeFileName = basename(this.filePath);
    this.baseName = basename(this.filePath, ".log");
  }
  write(line) {
    try {
      this.maybeRotate();
      appendFileSync(this.filePath, line, "utf-8");
    } catch {}
  }
  cleanStale() {
    const cutoff = Date.now() - this.maxAgeMs;
    try {
      for (const name of readdirSync(this.dir)) {
        if (name === this.activeFileName)
          continue;
        if (!name.startsWith(this.baseName) || !name.endsWith(".log"))
          continue;
        const fullPath = join(this.dir, name);
        try {
          const stat = statSync(fullPath);
          if (stat.mtimeMs < cutoff)
            unlinkSync(fullPath);
        } catch {}
      }
    } catch {}
  }
  maybeRotate() {
    let size;
    try {
      size = statSync(this.filePath).size;
    } catch {
      return;
    }
    if (size < this.maxBytes)
      return;
    const oldest = this.rotatedPath(this.maxFiles);
    try {
      unlinkSync(oldest);
    } catch {}
    for (let i = this.maxFiles - 1;i >= 1; i--) {
      const src = this.rotatedPath(i);
      const dst = this.rotatedPath(i + 1);
      try {
        renameSync(src, dst);
      } catch {}
    }
    try {
      renameSync(this.filePath, this.rotatedPath(1));
    } catch {}
  }
  rotatedPath(index) {
    return join(this.dir, `${this.baseName}.${index}.log`);
  }
}

// src/proxy.ts
var DEFAULT_CONFIG = {
  listen: { host: "127.0.0.1", port: 7878 },
  idleTimeoutMs: 30 * 60 * 1000,
  targets: {}
};
var LOG_DIR = path.join(os.homedir(), ".omp", "logs");
var LOG_FILE = path.join(LOG_DIR, "retry-proxy.log");
try {
  fs.mkdirSync(LOG_DIR, { recursive: true });
} catch {}
var rotatingLog = new RotatingLog({
  filePath: LOG_FILE,
  maxBytes: 5 * 1024 * 1024,
  maxFiles: 3,
  maxAgeMs: 30 * 24 * 60 * 60 * 1000
});
rotatingLog.cleanStale();
function fileLog(level, msg) {
  const line = `${new Date().toISOString()} [${level}] ${msg}
`;
  rotatingLog.write(line);
}
var defaultLogger = {
  trace: (msg) => fileLog("TRACE", msg),
  info: (msg) => fileLog("INFO", msg),
  warn: (msg) => fileLog("WARN", msg),
  error: (msg) => fileLog("ERROR", msg)
};
function findConfigPath() {
  const candidates = [
    process.env.RETRY_PROXY_CONFIG,
    path.join(process.env.HOME ?? "", ".omp", "agent", "retry-proxy.json"),
    path.join(process.cwd(), "retry-proxy.json")
  ];
  for (const candidate of candidates) {
    if (!candidate)
      continue;
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {}
  }
  return;
}
async function loadConfig() {
  const configPath = findConfigPath();
  if (!configPath) {
    defaultLogger.warn("No config file found, using defaults (no targets configured)");
    return DEFAULT_CONFIG;
  }
  try {
    const raw = await Bun.file(configPath).text();
    const userConfig = JSON.parse(raw);
    return {
      listen: { ...DEFAULT_CONFIG.listen, ...userConfig.listen },
      idleTimeoutMs: userConfig.idleTimeoutMs ?? DEFAULT_CONFIG.idleTimeoutMs,
      targets: userConfig.targets ?? {}
    };
  } catch (err) {
    defaultLogger.error(`Failed to load config from ${configPath}: ${err.message}`);
    return DEFAULT_CONFIG;
  }
}
var retryManagers = new Map;
function getRetryManager(targetKey, target) {
  let mgr = retryManagers.get(targetKey);
  if (!mgr) {
    mgr = new RetryManager(target.retry, defaultLogger);
    retryManagers.set(targetKey, mgr);
  }
  return mgr;
}
function makeUpstreamError(status, body) {
  const error = new Error(`Upstream returned ${status}`);
  error.status = status;
  error.body = body;
  error.retryable = true;
  return error;
}
async function fetchUpstream(target, method, path2, headers, body) {
  const upstreamUrl = target.upstream.replace(/\/+$/, "") + path2;
  const resp = await fetch(upstreamUrl, {
    method,
    headers,
    body: body ?? undefined,
    redirect: "manual"
  });
  if ([429, 502, 503, 504, 529].includes(resp.status)) {
    const bodyText = await resp.text().catch(() => "");
    throw makeUpstreamError(resp.status, bodyText);
  }
  return resp;
}
async function handleRequest(req) {
  const url = new URL(req.url);
  if (url.pathname === "/health") {
    return new Response("ok", { status: 200 });
  }
  const pathParts = url.pathname.split("/").filter(Boolean);
  if (pathParts.length === 0) {
    return new Response("Missing provider key in path", { status: 400 });
  }
  const providerKey = pathParts[0];
  const upstreamPath = "/" + pathParts.slice(1).join("/");
  const target = config.targets[providerKey];
  if (!target) {
    return new Response(`Unknown provider: ${providerKey}`, { status: 404 });
  }
  const method = req.method;
  const headers = {};
  const hopByHop = new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
    "host"
  ]);
  for (const [key, value] of req.headers.entries()) {
    if (!hopByHop.has(key.toLowerCase())) {
      headers[key] = value;
    }
  }
  const body = method !== "GET" && method !== "HEAD" ? await req.arrayBuffer() : null;
  const fullUpstreamPath = upstreamPath + url.search;
  const manager = getRetryManager(providerKey, target);
  try {
    const resp = await manager.executeWithRetry(() => fetchUpstream(target, method, fullUpstreamPath, headers, body), (err) => isRetryableError(err), providerKey);
    const responseHeaders = new Headers;
    for (const [key, value] of resp.headers.entries()) {
      if (!hopByHop.has(key.toLowerCase())) {
        responseHeaders.set(key, value);
      }
    }
    return new Response(resp.body, {
      status: resp.status,
      statusText: resp.statusText,
      headers: responseHeaders
    });
  } catch (err) {
    const error = err;
    const status = error.status ?? 502;
    return new Response(JSON.stringify({
      error: "retry_proxy_exhausted",
      message: error.message,
      status
    }), {
      status,
      headers: { "content-type": "application/json" }
    });
  }
}
var server;
var config;
var lastRequestTime = Date.now();
async function startProxy(logger) {
  const log = logger ?? defaultLogger;
  const loaded = await loadConfig();
  config = loaded;
  if (server) {
    try {
      const probe = await fetch(`http://${loaded.listen.host}:${loaded.listen.port}/health`, { signal: AbortSignal.timeout(500) });
      if (probe.ok)
        return;
    } catch {
      log.warn("Proxy server handle stale (socket dead), re-binding...");
      try {
        server.stop();
      } catch {}
      server = undefined;
    }
  }
  server = Bun.serve({
    port: loaded.listen.port,
    hostname: loaded.listen.host,
    fetch(req) {
      lastRequestTime = Date.now();
      return handleRequest(req);
    }
  });
  log.info(`Retry proxy listening on http://${loaded.listen.host}:${loaded.listen.port}`);
  log.info(`Targets: ${Object.keys(loaded.targets).map((k) => `${k} \u2192 ${loaded.targets[k].upstream}`).join(", ") || "(none)"}`);
}

// src/index.ts
function findConfigPath2() {
  const candidates = [
    process.env.RETRY_PROXY_CONFIG,
    path2.join(process.env.HOME ?? "", ".omp", "agent", "retry-proxy.json"),
    path2.join(process.cwd(), "retry-proxy.json")
  ].filter((c) => c !== undefined && c !== "");
  for (const candidate of candidates) {
    try {
      if (fs2.existsSync(candidate))
        return candidate;
    } catch {}
  }
  return;
}
function loadListenConfig() {
  const configPath = findConfigPath2();
  if (!configPath)
    return { host: "127.0.0.1", port: 7878 };
  try {
    const raw = fs2.readFileSync(configPath, "utf-8");
    const config2 = JSON.parse(raw);
    return {
      host: config2.listen?.host ?? "127.0.0.1",
      port: config2.listen?.port ?? 7878
    };
  } catch {
    return { host: "127.0.0.1", port: 7878 };
  }
}
var ownsProxy = false;
async function isProxyAlive(host, port) {
  try {
    const resp = await fetch(`http://${host}:${port}/health`, {
      signal: AbortSignal.timeout(2000)
    });
    return resp.ok;
  } catch {
    return false;
  }
}
async function ensureProxyRunning(ctx) {
  const { host, port } = loadListenConfig();
  if (await isProxyAlive(host, port))
    return;
  ctx.ui.notify(`Starting retry proxy on ${host}:${port}...`, "info");
  try {
    await startProxy();
    ownsProxy = true;
    ctx.ui.notify(`Retry proxy ready on ${host}:${port}`, "info");
  } catch (err) {
    ctx.ui.notify(`Retry proxy failed to start on ${host}:${port}: ${err.message}`, "error");
  }
}
var healthMonitor;
function startHealthMonitor(ctx) {
  const { host, port } = loadListenConfig();
  healthMonitor = setInterval(async () => {
    if (await isProxyAlive(host, port))
      return;
    ctx.ui.notify(`Retry proxy gone, restarting on ${host}:${port}...`, "warn");
    try {
      await startProxy();
      ownsProxy = true;
      ctx.ui.notify(`Retry proxy restarted on ${host}:${port}`, "info");
    } catch (err) {
      ctx.ui.notify(`Retry proxy restart failed: ${err.message}`, "error");
    }
  }, 2000);
  healthMonitor.unref?.();
}
function retryProxyExtension(pi) {
  if (pi.pi && typeof pi.setLabel === "function") {
    pi.setLabel("Provider Retry Proxy");
  }
  pi.on("session_start", async (_event, ctx) => {
    await ensureProxyRunning(ctx);
    startHealthMonitor(ctx);
  });
  pi.on("before_provider_request", async (_event, ctx) => {
    await ensureProxyRunning(ctx);
  });
  pi.on("session_shutdown", () => {
    if (healthMonitor) {
      clearInterval(healthMonitor);
      healthMonitor = void 0;
    }
  });
}
export {
  retryProxyExtension as default
};
