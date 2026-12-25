import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Transform } from "node:stream";
import fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { getConfig, getConfigForApplication, applyPreparedProxyConfig, getEditableConfig, getPersistedConfig, getPersistedConfigRevision, prepareConfigPreview, reloadConfig, rollbackConfig, saveConfig, getConfigPath, getConfigRuntimeInfo, isDistributionFeatureEnabled } from "./config.js";
import { initAuth, verifyUpstreamAuth } from "./auth.js";
import { proxyRequest } from "./proxy.js";
import { proxyMediaRequest } from "./proxy/media.js";
import { installRealtimeProxy } from "./proxy/realtime.js";
import { createRealtimeCallRegistry } from "./proxy/realtime-calls.js";
import { registerWebRtcRoutes } from "./proxy/webrtc.js";
import multipart from "@fastify/multipart";
import { getMediaHttpLimits } from "./proxy/media-body.js";
import { getStats } from "./stats.js";
import { drainRuntimeEvents, flushRuntimeEvents, getRuntimeStatsSnapshot, resetRuntimeModelStats } from "./runtime-store.js";
import { getDatabaseConnectionDefaults, readConfigHistory, readLatestPersistedConfigText, recordConfigHistoryApply, syncPersistenceState, testDatabaseConnection } from "./persistence.js";
import { CONFIG_HISTORY_LIMIT } from "./config-history.js";
import { applyConfigurationStages } from "./config-application.js";
import { queryChannelOperations, recordChannelConfigChanges } from "./channel-operations.js";
import { writeCaddyfile, reloadCaddy, scheduleCaddyStartupProbe, getCaddyStatus, setCaddyStatus } from "./caddy.js";
import { configureUpstreamHttp } from "./http.js";
import { appendStructuredLog, createPinoCaptureStream, flushLogAnalyticsSink, queryLogs, recordSuppressedAuthRejection, setLogConfig } from "./logs.js";
import { getConfiguredModelBindingIssues, getHarnessClientEligibility, getHarnessCatalogState, validateConfiguredModels, validateOneModel } from "./model-validation.js";
import { getInferenceRevision } from "./inference-binding.js";
import { compileModelCatalogPreview, createModelCatalogSyncTransaction, getModelCapabilityView, getModelCatalogRuntimeInfo, resolveModelDescriptor, withModelCatalogUpdateLock } from "./model-catalog.js";
import { getCodexModelMetadata } from "./codex-models.js";
import { resolveApiConsumer, filterModelsForConsumer, getGovernanceSnapshot } from "./governance.js";
import { getPricingLibraryStatus, listPricingDefinitions, syncPricingDefinitionsFromGitHub } from "./pricing-library.js";
import { getRequestNetworkContext } from "./request-network.js";
import { attachRequestContext, getRequestContext } from "./request-context.js";
import { MAX_CORRELATION_ID_LENGTH } from "./request-tracing.js";
import { closeSharedPostgresPools } from "./postgres.js";
import { closeChannelCredentials, copilotRuntime } from "./copilot-runtime.js";
import { registerCopilotAdmin } from "./copilot-admin.js";
import { discoverOrdinaryChannel } from "./channel-discovery.js";
import { redactConfigSecrets, restoreConfigSecrets } from "./admin-config.js";
import { initializeLogAnalytics } from "./log-analytics-admin.js";
import { getBuildInfo } from "./build-info.js";
import { resolveRestartTargetPid } from "./restart.js";

const { LogController } = fastify;

// Fastify server entry
const defaultBodyLimit = 50 * 1024 * 1024;
const bodyLimit = [process.env.BODY_LIMIT, process.env.SERVER_BODY_LIMIT]
  .map((value) => Number(value))
  .find((value) => Number.isSafeInteger(value) && value > 0) || defaultBodyLimit;
const STATIC_ADMIN_PATH = "/admin";
const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30000;

let shutdownPromise = null;
let logAnalyticsInitializationPromise = null;
let configMutation = Promise.resolve();
let configApplication = {};

const app = fastify({
  logger: {
    level: process.env.LOG_LEVEL || "info",
    stream: createPinoCaptureStream()
  },
  logController: new LogController({ disableRequestLogging: true }),
  bodyLimit,
  rewriteUrl: (req) => rewriteAdminUrl(req.url)
});

const realtimeCalls = createRealtimeCallRegistry({ log: app.log });
const realtimeProxy = installRealtimeProxy({ server: app.server, getConfig, extractApiKey, log: app.log, callRegistry: realtimeCalls });

function normalizeAdminPath(adminPath) {
  const text = typeof adminPath === "string" ? adminPath.trim() : "";
  const withLeadingSlash = text.startsWith("/") ? text : `/${text}`;
  const normalized = withLeadingSlash.replace(/\/+$/, "");
  return normalized && normalized !== "/" ? normalized : STATIC_ADMIN_PATH;
}

function getConfiguredAdminPath() {
  try {
    return normalizeAdminPath(getConfig()?.server?.adminPath);
  } catch {
    return STATIC_ADMIN_PATH;
  }
}

function rewriteAdminUrl(url) {
  if (!url || typeof url !== "string") return url;
  const configuredAdminPath = getConfiguredAdminPath();
  if (configuredAdminPath === STATIC_ADMIN_PATH) return url;

  const queryStart = url.indexOf("?");
  const pathOnly = queryStart >= 0 ? url.slice(0, queryStart) : url;
  const query = queryStart >= 0 ? url.slice(queryStart) : "";
  const normalizedUrl = pathOnly.startsWith("/") ? pathOnly : `/${pathOnly}`;
  if (normalizedUrl !== configuredAdminPath && !normalizedUrl.startsWith(`${configuredAdminPath}/`)) {
    return url;
  }
  return `${STATIC_ADMIN_PATH}${normalizedUrl.slice(configuredAdminPath.length)}${query}`;
}

// Check if a request targets the admin area
function isAdminRoute(url, adminPath) {
  if (!url) return false;
  const adminPaths = new Set([STATIC_ADMIN_PATH, normalizeAdminPath(adminPath)]);
  const pathOnly = url.split("?")[0];
  const normalizedUrl = pathOnly.startsWith("/") ? pathOnly : `/${pathOnly}`;
  for (const normalized of adminPaths) {
    if (normalizedUrl === normalized || normalizedUrl.startsWith(`${normalized}/`)) {
      return true;
    }
  }
  return false;
}

// Authorize the matched route, not just the raw URL: the router decodes static
// path segments (e.g. /%61dmin), and custom admin paths are rewritten to /admin.
function isAdminRequest(req, config) {
  return isAdminRoute(req.routeOptions?.url, STATIC_ADMIN_PATH)
    || isAdminRoute(req.raw?.url || req.url, config.server.adminPath);
}

function shouldSkipSuccessfulAccessLog(url, method, status, adminPath) {
  if (status >= 400) return false;
  const pathOnly = String(url || "").split("?")[0];
  if (pathOnly === "/healthz" || pathOnly === "/version" || pathOnly === "/robots.txt" || pathOnly === "/favicon.ico") return true;
  return ["GET", "HEAD", "OPTIONS"].includes(String(method || "").toUpperCase())
    && isAdminRoute(url, adminPath);
}

// Extract API key from Authorization or x-api-key
function extractApiKey(config, headers) {
  const auth = headers.authorization || headers.Authorization;
  if (auth && typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }

  const configuredHeaderNames = Array.isArray(config?.access?.defaults?.keyHeaderNames)
    ? config.access.defaults.keyHeaderNames.filter((item) => typeof item === "string" && item.trim())
    : ["x-api-key"];
  for (const headerName of configuredHeaderNames) {
    const normalizedHeaderName = headerName.toLowerCase();
    if (normalizedHeaderName === "authorization") continue;
    const candidate = headers[normalizedHeaderName] || headers[headerName] || headers[headerName.toUpperCase()];
    if (candidate && typeof candidate === "string") {
      return candidate.trim();
    }
  }
  return null;
}

function secureEqual(a, b) {
  const aBuf = Buffer.from(String(a ?? ""));
  const bBuf = Buffer.from(String(b ?? ""));
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function normalizeIp(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (text.startsWith("::ffff:")) return text.slice(7);
  return text;
}

function verifyAdminIpAccess(config, req) {
  const allowedIps = Array.isArray(config?.admin?.security?.allowedIps)
    ? config.admin.security.allowedIps.map(normalizeIp).filter(Boolean)
    : [];
  if (!allowedIps.length) return true;
  const networkContext = getRequestNetworkContext(config, req);
  const clientIp = normalizeIp(networkContext.clientIp);
  return allowedIps.includes(clientIp);
}

function verifyAdminCsrf(config, req) {
  if (config?.admin?.security?.csrfProtection !== true) return true;
  if (!UNSAFE_METHODS.has(String(req.method || "").toUpperCase())) return true;
  const header = req.headers["x-aoai-admin-csrf"];
  return typeof header === "string" && header.trim() === "1";
}

function getPositiveInteger(value) {
  return Number.isInteger(value) && value > 0 ? value : 0;
}

function createPayloadTooLargeError(limit) {
  const error = new Error(`Request body exceeds ${limit} bytes`);
  error.code = "FST_ERR_CTP_BODY_TOO_LARGE";
  error.statusCode = 413;
  return error;
}

function limitRequestBodyStream(payload, limit) {
  let receivedEncodedLength = 0;
  const limiter = new Transform({
    transform(chunk, encoding, callback) {
      receivedEncodedLength += typeof chunk === "string"
        ? Buffer.byteLength(chunk, encoding)
        : chunk.byteLength;
      limiter.receivedEncodedLength = receivedEncodedLength;
      if (receivedEncodedLength > limit) {
        callback(createPayloadTooLargeError(limit));
        return;
      }
      callback(null, chunk);
    }
  });
  limiter.receivedEncodedLength = 0;
  payload.pipe(limiter);
  return limiter;
}

function parseBasicAuthHeader(headerValue) {
  if (!headerValue || typeof headerValue !== "string") return null;
  if (!headerValue.toLowerCase().startsWith("basic ")) return null;
  const b64 = headerValue.slice(6).trim();
  if (!b64) return null;
  let decoded;
  try {
    decoded = Buffer.from(b64, "base64").toString("utf8");
  } catch {
    return null;
  }
  const idx = decoded.indexOf(":");
  if (idx < 0) return null;
  return {
    username: decoded.slice(0, idx),
    password: decoded.slice(idx + 1)
  };
}

// Validate admin Basic Auth when enabled
function verifyAdminBasicAuth(config, headers) {
  const authCfg = config?.server?.adminAuth;
  if (!authCfg?.enabled) return true;
  const username = authCfg.username;
  const password = authCfg.password;
  if (!username || !password) return false;

  const header = headers.authorization || headers.Authorization;
  const parsed = parseBasicAuthHeader(header);
  if (!parsed) return false;
  return secureEqual(parsed.username, username) && secureEqual(parsed.password, password);
}

function buildModelList(config, consumer) {
  const created = Math.floor(Date.now() / 1000);
  return {
    object: "list",
    data: filterModelsForConsumer(config.models, consumer).map((m) => ({
      id: m.id,
      object: "model",
      created,
      owned_by: "proxy"
    }))
  };
}

function buildAnthropicModelList(config, consumer, { claudeCodeOnly = false } = {}) {
  const createdAt = new Date().toISOString();
  const data = filterModelsForConsumer(config.models, consumer)
    .filter((model) => (
      !claudeCodeOnly
      || (
        model?.clientCompatibility?.claudeCode === true
        && getHarnessClientEligibility(config, model, "claudeCode").eligible
      )
    ))
    .map((model) => ({
      type: "model",
      id: model.id,
      display_name: model.displayName || model.id,
      created_at: createdAt
    }));
  return {
    data,
    has_more: false,
    ...(data.length ? { first_id: data[0].id, last_id: data.at(-1).id } : {})
  };
}

function getCodexDiscoveryEligibility(config, model) {
  if (model?.clientCompatibility?.codex !== true) {
    return { eligible: false };
  }
  return getHarnessClientEligibility(config, model, "codex");
}

function buildCodexModelList(config, consumer) {
  return {
    models: filterModelsForConsumer(config.models, consumer)
      .map((model) => ({ model, eligibility: getCodexDiscoveryEligibility(config, model) }))
      .filter(({ eligibility }) => eligibility.eligible)
      .map(({ model, eligibility }, index) => getCodexModelMetadata(
        model,
        index,
        resolveModelDescriptor(model.id),
        { converted: eligibility.mode === "conversion" }
      ).info)
  };
}

const MODEL_CATALOG_FORMATS = new Map([
  ["openai", "openai"],
  ["standard", "openai"],
  ["anthropic", "anthropic"],
  ["messages", "anthropic"],
  ["anthropic_messages", "anthropic"],
  ["claude-code", "claudeCode"],
  ["claude_code", "claudeCode"],
  ["claude-cli", "claudeCode"],
  ["codex", "codex"],
  ["codex_cli", "codex"],
  ["codex-cli", "codex"]
]);

function getUserAgentKeywords(value) {
  return new Set(String(value || "").toLowerCase().match(/[a-z0-9]+/g) || []);
}

function resolveHarnessClientFromUserAgent(keywords) {
  if (keywords.has("codex") || keywords.has("codexcli")) return "codex";
  if (
    keywords.has("claudecode")
    || keywords.has("claudecli")
    || (keywords.has("claude") && (keywords.has("code") || keywords.has("cli")))
  ) {
    return "claudeCode";
  }
  return "";
}

function resolveModelCatalogRequest(req, config) {
  const format = String(req.query?.format || "").trim().toLowerCase();
  if (format) {
    const catalog = MODEL_CATALOG_FORMATS.get(format);
    if (!catalog) return { catalog: "unsupported", format };
    if (["claudeCode", "codex"].includes(catalog) && config?.compatibility?.[catalog]?.enabled === false) {
      return { catalog: "disabled", client: catalog, format };
    }
    return { catalog, format };
  }

  const clientVersion = String(req.query?.client_version || "").trim();
  if (clientVersion) {
    return config?.compatibility?.codex?.enabled === false
      ? { catalog: "disabled", client: "codex", clientVersion }
      : { catalog: "codex", clientVersion };
  }

  const userAgentKeywords = getUserAgentKeywords(req.headers["user-agent"]);
  const client = resolveHarnessClientFromUserAgent(userAgentKeywords);
  if (client) {
    return config?.compatibility?.[client]?.enabled === false
      ? { catalog: "disabled", client }
      : { catalog: client };
  }
  if (
    String(req.headers["anthropic-version"] || "").trim()
    || userAgentKeywords.has("claude")
    || userAgentKeywords.has("claudecode")
    || userAgentKeywords.has("claudecli")
    || userAgentKeywords.has("anthropic")
  ) {
    return { catalog: "anthropic" };
  }
  return { catalog: "openai" };
}

function attachAuth(config) {
  initAuth(config);
}

function applyLogConfig(config) {
  setLogConfig(config);
  const deprecatedFlags = getConfigRuntimeInfo().configuration.deprecatedFlags;
  if (deprecatedFlags.length) {
    appendStructuredLog("warn", {
      source: "config",
      event: "config.deprecated_flags",
      message: "Legacy configuration flags were normalized or ignored; review and save the canonical configuration",
      deprecatedFlags
    });
  }
  if (process.env.LOG_LEVEL) return;
  const configuredLevel = String(config?.observability?.logs?.level || "info").trim().toLowerCase();
  if (["trace", "debug", "info", "warn", "error", "fatal", "silent"].includes(configuredLevel)) {
    app.log.level = configuredLevel;
  }
}

async function primeAuth(config) {
  try {
    const result = await verifyUpstreamAuth(config.auth.scope);
    emitStartupLog("auth_warm", { mode: result.mode, scope: config.auth.scope });
  } catch (error) {
    emitStartupError("auth_warm_failed", error, { scope: config.auth.scope });
  }
}

// Compressing reverse proxies rewrite the ETag they forward: Caddy's `encode` appends
// "-<coding>" and nginx gzip weakens it with "W/". Neither changes the configuration revision.
const CONFIG_REVISION_PATTERN = /^(?:W\/)?("?)([a-f0-9]{64})(?:-(?:gzip|zstd|br|deflate))?\1$/;

function expectedConfigRevision(req, required = false) {
  const ifMatch = req.headers["if-match"];
  if (required && !ifMatch) {
    throw Object.assign(new Error("If-Match is required for this configuration operation."), { status: 428, code: "CONFIG_REVISION_REQUIRED" });
  }
  if (ifMatch === undefined) return "";
  const match = typeof ifMatch === "string" ? CONFIG_REVISION_PATTERN.exec(ifMatch.trim()) : null;
  if (!match) {
    throw Object.assign(new Error("If-Match must contain a configuration ETag."), { status: 400, code: "CONFIG_REVISION_INVALID" });
  }
  return match[2];
}

function mutateConfiguration(req, reply, operation) {
  const next = configMutation.catch(() => {}).then(async () => {
    try {
      return await operation();
    } catch (error) {
      logAdminApiError("admin.config_mutation_failed", error, { route: req.url });
      return reply.code(error.status || 400).send({
        error: error.message || "Configuration operation failed",
        code: error.code || (req.method === "PUT" ? "CONFIG_SAVE_FAILED" : "CONFIG_OPERATION_FAILED"),
        message: error.message
      });
    }
  });
  configMutation = next.catch(() => {});
  return next;
}

function configActor() {
  const auth = getConfig().server?.adminAuth;
  return auth?.enabled ? auth.username : "admin";
}

async function applySavedConfiguration(config, reply, { stages = ["proxy", "caddy"], historyId = null, previousPersisted, persistedOutcome = "persisted" } = {}) {
  const revision = getPersistedConfigRevision();
  const previousActive = getConfig();
  const context = { operationId: crypto.randomUUID(), configRevision: revision, historyId, trigger: "manual", actor: "admin" };
  if (previousPersisted) recordChannelConfigChanges(previousActive, previousPersisted, getPersistedConfig(), {
    ...context, outcome: persistedOutcome
  });
  const applied = await applyConfigurationStages(config, revision, {
    async proxy(saved) {
      await applyPreparedProxyConfig(candidate => {
        applyLogConfig(candidate);
        configureUpstreamHttp(candidate);
        attachAuth(candidate);
      });
      void primeAuth(saved);
      return { scope: "hot-reloadable" };
    },
    async caddy(saved) {
      try {
        writeCaddyfile(saved);
        const result = await reloadCaddy(saved);
        if (!result.reloaded && result.reason !== "disabled") throw new Error(result.error || result.reason || "Caddy reload failed");
        return { status: result.reason === "disabled" ? "disabled" : "applied" };
      } catch (error) {
        setCaddyStatus({
          enabled: saved.server?.caddy?.enabled === true, state: "error",
          message: error.message, lastError: error.message
        });
        throw error;
      }
    }
  }, stages);
  if (applied.proxy) recordChannelConfigChanges(getConfig(), previousActive, config, {
    ...context, outcome: applied.proxy.ok ? "applied" : "apply_failed",
    errorCode: applied.proxy.ok ? undefined : "CONFIG_PROXY_APPLY_FAILED"
  });
  configApplication = { ...configApplication, ...applied };
  const persistence = getConfigRuntimeInfo().persistence;
  const apply = {
    ...configApplication,
    persistence: {
      pendingDatabaseSync: persistence.pendingDatabaseSync,
      error: persistence.lastDatabaseError,
      cacheError: persistence.lastCacheError,
      historyError: persistence.historyError
    }
  };
  if (historyId) {
    try {
      await recordConfigHistoryApply(historyId, configApplication);
    } catch (error) {
      apply.persistence.historyError = { message: error.message };
      logAdminApiError("admin.config_history_apply_failed", error, { historyId });
    }
  }
  reply.header("ETag", `"${revision}"`);
  return { ok: true, config: redactConfigSecrets(getEditableConfig()), apply };
}

function emitStartupLog(stage, fields = {}) {
  const payload = {
    ts: new Date().toISOString(),
    source: "proxy",
    event: `startup.${stage}`,
    ...fields
  };
  const shutdownAudit = stage.startsWith("shutdown_");
  appendStructuredLog("info", payload, {
    bypassLevel: shutdownAudit,
    forceConsole: shutdownAudit
  });
}

function emitStartupError(stage, error, fields = {}) {
  const payload = {
    ts: new Date().toISOString(),
    source: "proxy",
    event: `startup.${stage}`,
    message: error?.message || String(error),
    failureReason: error?.message || String(error),
    ...fields
  };
  const shutdownAudit = stage.startsWith("shutdown_");
  appendStructuredLog("error", payload, { forceConsole: shutdownAudit });
}

function resolveShutdownTimeoutMs() {
  const environmentValue = Number(process.env.SHUTDOWN_TIMEOUT_MS);
  if (Number.isInteger(environmentValue) && environmentValue > 0) {
    return environmentValue;
  }
  try {
    const configuredValue = Number(getConfig()?.server?.gracefulShutdownMs);
    if (Number.isInteger(configuredValue) && configuredValue > 0) {
      return configuredValue;
    }
  } catch {
  }
  return DEFAULT_SHUTDOWN_TIMEOUT_MS;
}

async function drainRuntimeState() {
  try {
    await copilotRuntime.close();
    await closeChannelCredentials();
    const result = await drainRuntimeEvents();
    if (result.pendingMemoryEvents > 0) {
      app.log.error({ source: "runtime-store", event: "runtime_store.shutdown_drain_incomplete", ...result },
        "runtime events remain in memory after shutdown drain");
    }
  } finally {
    await closeSharedPostgresPools();
  }
}

function shutdown(reason, exitCode) {
  if (shutdownPromise) {
    return shutdownPromise;
  }

  const timeoutMs = resolveShutdownTimeoutMs();
  shutdownPromise = (async () => {
    emitStartupLog("shutdown_started", { reason, exitCode, timeoutMs });
    const forceExitTimer = setTimeout(() => {
      emitStartupError("shutdown_timeout", new Error(`Shutdown exceeded ${timeoutMs} ms`), {
        reason,
        exitCode: 1,
        timeoutMs
      });
      process.exit(1);
    }, timeoutMs);

    realtimeProxy.close();
    await realtimeCalls.close();
    const httpResults = await Promise.allSettled([app.close()]);
    const resourceResults = await Promise.allSettled([
      drainRuntimeState(),
      flushLogAnalyticsSink({ force: true })
    ]);
    const results = [...httpResults, ...resourceResults];
    clearTimeout(forceExitTimer);

    const failures = results
      .map((result, index) => ({ result, component: ["http", "runtime", "logs"][index] }))
      .filter(({ result }) => result.status === "rejected");
    for (const { result, component } of failures) {
      emitStartupError("shutdown_component_failed", result.reason, { reason, component });
    }

    emitStartupLog("shutdown_complete", {
      reason,
      exitCode,
      failedComponents: failures.map(({ component }) => component)
    });
    process.exit(exitCode);
  })();

  return shutdownPromise;
}

function requestShutdown(reason, exitCode) {
  void shutdown(reason, exitCode);
}

function logAdminApiError(event, error, fields = {}) {
  const { status = 400, ...rest } = fields;
  const failureReason = error?.message || String(error);
  app.log.error({
    source: "admin",
    event,
    status,
    failureReason,
    err: error,
    ...rest
  }, failureReason);
}

app.addHook("onRequest", async (req) => {
  attachRequestContext(req);
});

app.addHook("preParsing", async (req, reply, payload) => {
  const config = getConfig();
  if (isAdminRequest(req, config)) return payload;
  if (req.routeOptions.config.httpMediaUpload) return payload;

  const configuredLimit = getPositiveInteger(config?.proxy?.guards?.maxRequestBodyBytes);
  if (!configuredLimit || configuredLimit >= bodyLimit) return payload;

  const contentLength = Number(req.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > configuredLimit) {
    throw createPayloadTooLargeError(configuredLimit);
  }
  return limitRequestBodyStream(payload, configuredLimit);
});

app.addHook("onRequest", async (req, reply) => {
  const config = getConfig();
  const rawUrl = req.raw?.url || req.url;
  const pathOnly = (rawUrl || "").split("?")[0];
  if (pathOnly === "/healthz" || pathOnly === "/version" || pathOnly === "/robots.txt") {
    return;
  }
  if (pathOnly === "/favicon.ico") {
    return reply.code(204).send();
  }
  if (isAdminRequest(req, config)) {
    reply.header("X-Robots-Tag", "noindex, nofollow");
    if (!verifyAdminIpAccess(config, req)) {
      req.authRejection = "ADMIN_IP_FORBIDDEN";
      return reply.code(403).send({ error: "AdminForbidden", message: "Admin access is not allowed from this IP address" });
    }
    if (!verifyAdminBasicAuth(config, req.headers)) {
      req.authRejection = "ADMIN_UNAUTHORIZED";
      reply.header("WWW-Authenticate", 'Basic realm="AOAI Proxy Admin"');
      return reply.code(401).send({ error: "AdminUnauthorized" });
    }
    if (!verifyAdminCsrf(config, req)) {
      return reply.code(403).send({ error: "AdminCsrfRejected", message: "Missing admin CSRF header" });
    }
    return;
  }
  const key = extractApiKey(config, req.headers);
  const consumerResult = resolveApiConsumer(config, key);
  if (!consumerResult.ok) {
    req.authRejection = key ? "API_KEY_INVALID" : "API_KEY_MISSING";
    return reply.code(consumerResult.status || 401).send({ error: consumerResult.error || "Unauthorized", message: consumerResult.message || "Unauthorized" });
  }
  req.proxyAccess = { key, consumer: consumerResult.consumer };
});

// Record why Fastify rejected a request (e.g. body parsing) so the access log carries the cause.
app.addHook("onError", async (req, _reply, error) => {
  const code = typeof error?.code === "string" ? error.code : "";
  req.accessLogFailure = {
    errorCode: code || (error instanceof SyntaxError ? "INVALID_REQUEST_BODY" : "REQUEST_FAILED"),
    // Parser messages can quote request body fragments, so only Fastify's fixed messages are kept.
    failureReason: code.startsWith("FST_") && !(error instanceof SyntaxError) ? String(error.message || "") : ""
  };
});

app.addHook("onResponse", async (req, reply) => {
  const status = reply.statusCode;
  const config = getConfig();
  const rawUrl = req.raw?.url || req.url;
  if (shouldSkipSuccessfulAccessLog(rawUrl, req.method, status, config.server.adminPath)) {
    return;
  }
  if (req.authRejection && config?.observability?.logs?.includeAuthRejected !== true) {
    recordSuppressedAuthRejection();
    return;
  }

  const level = status >= 500 ? "error" : status >= 400 ? "warn" : "info";
  const networkContext = getRequestNetworkContext(config, req);
  const payload = {
    source: isAdminRequest(req, config) ? "http.admin" : "http",
    event: req.authRejection ? "http.auth_rejected" : "http.request_completed",
    message: req.authRejection
      ? "request rejected by authentication"
      : status >= 400 ? "request completed with error" : "request completed",
    ...getRequestContext(req),
    ...req.upstreamAttempt?.snapshot(),
    method: req.method,
    url: rawUrl,
    status,
    latencyMs: Math.round(reply.elapsedTime || 0),
    ...(req.authRejection ? { errorCode: req.authRejection } : {}),
    ...(!req.authRejection && status >= 400 && req.accessLogFailure ? req.accessLogFailure : {}),
    ...networkContext
  };
  if (level === "info") {
    appendStructuredLog("info", payload);
    return;
  }
  req.log[level](payload, payload.message);
});

app.get("/healthz", async () => ({ status: "ok" }));

app.get("/robots.txt", async (_req, reply) => {
  reply.header("Cache-Control", "public, max-age=86400");
  return reply.type("text/plain; charset=utf-8").send("User-agent: *\nDisallow: /\n");
});

app.get("/version", async (_req, reply) => {
  reply.header("Cache-Control", "no-store");
  reply.header("X-AOAI-Proxy-Profile", getConfig().distribution.profile);
  return getBuildInfo();
});

function rejectDisabledDistributionFeature(reply, feature) {
  const config = getConfig();
  if (isDistributionFeatureEnabled(config, feature)) return null;
  return reply.code(404).send({
    error: "DistributionFeatureDisabled",
    code: "DISTRIBUTION_FEATURE_DISABLED",
    feature,
    profile: config.distribution.profile
  });
}

app.get("/v1/models", async (req, reply) => {
  const config = getConfig();
  const requestedCatalog = resolveModelCatalogRequest(req, config);
  if (requestedCatalog.catalog === "disabled") {
    const clientLabel = requestedCatalog.client === "claudeCode" ? "Claude Code" : "Codex";
    return reply.code(400).send({
      error: {
        type: "invalid_request_error",
        code: "ClientCatalogDisabled",
        message: `${clientLabel} model catalog is disabled`,
        param: requestedCatalog.format
          ? "format"
          : requestedCatalog.clientVersion
            ? "client_version"
            : null
      }
    });
  }
  if (requestedCatalog.catalog === "unsupported") {
    return reply.code(400).send({
      error: {
        type: "invalid_request_error",
        code: "UnsupportedModelCatalogFormat",
        message: `Unsupported model catalog format: ${requestedCatalog.format}`,
        param: "format"
      }
    });
  }
  if (requestedCatalog.catalog === "codex") {
    return buildCodexModelList(config, req.proxyAccess?.consumer);
  }
  if (requestedCatalog.catalog === "claudeCode") {
    return buildAnthropicModelList(config, req.proxyAccess?.consumer, { claudeCodeOnly: true });
  }
  return requestedCatalog.catalog === "anthropic"
    ? buildAnthropicModelList(config, req.proxyAccess?.consumer)
    : buildModelList(config, req.proxyAccess?.consumer);
});

app.post("/v1/chat/completions", async (req, reply) => {
  const config = getConfig();
  await proxyRequest({ config, routeKey: "chat/completions", req, reply });
});

app.post("/v1/responses", async (req, reply) => {
  const config = getConfig();
  await proxyRequest({ config, routeKey: "responses", req, reply });
});

app.post("/v1/responses/compact", async (req, reply) => {
  const config = getConfig();
  await proxyRequest({ config, routeKey: "responses/compact", req, reply });
});

app.post("/v1/messages", async (req, reply) => {
  const config = getConfig();
  await proxyRequest({ config, routeKey: "messages", req, reply });
});

app.post("/v1/messages/count_tokens", async (req, reply) => {
  const config = getConfig();
  await proxyRequest({ config, routeKey: "messages/count_tokens", req, reply });
});

app.post("/v1/images/generations", async (req, reply) => {
  const config = getConfig();
  await proxyRequest({ config, routeKey: "images/generations", req, reply });
});

await app.register(async mediaApp => {
  await mediaApp.register(multipart);
  mediaApp.addContentTypeParser("application/ssml+xml", { parseAs: "string" }, (req, body, done) => done(null, body));
  mediaApp.addHook("onRequest", async (req, reply) => {
    const config = getConfig();
    const consumerResult = resolveApiConsumer(config, extractApiKey(config, req.headers));
    if (!consumerResult.ok) return reply.code(consumerResult.status || 401).send({ error: consumerResult.error || "Unauthorized" });
    if (!getMediaHttpLimits(config).enabled) return reply.code(404).send({ error: "MEDIA_HTTP_DISABLED" });
  });
  mediaApp.addHook("preParsing", async (req, reply, payload) => {
    if (!req.routeOptions.config.httpMediaUpload) return payload;
    const limit = getMediaHttpLimits(getConfig()).maxUploadBytes;
    if (Number(req.headers["content-length"]) > limit) throw createPayloadTooLargeError(limit);
    // Multipart reads req.raw directly; its reader enforces streamed byte limits.
    return payload;
  });
  for (const routeKey of ["audio/speech", "audio/transcriptions", "audio/translations", "images/edits"]) {
    mediaApp.post(`/v1/${routeKey}`, { config: { httpMediaUpload: routeKey !== "audio/speech" } }, async (req, reply) => {
      await proxyMediaRequest({ config: getConfig(), routeKey, req, reply });
    });
  }
  for (const operation of ["speech", "transcriptions"]) {
    mediaApp.post(`/v1/providers/azure-speech/:model/${operation}`, { config: { httpMediaUpload: operation === "transcriptions" } }, async (req, reply) => {
      await proxyMediaRequest({ config: getConfig(), routeKey: `audio/${operation}`, req, reply, nativeSpeech: true });
    });
  }
});

await registerWebRtcRoutes(app, { getConfig, extractApiKey, callRegistry: realtimeCalls, limitRequestBodyStream });

app.get("/admin/api/config", async (_req, reply) => {
  const config = getEditableConfig();
  reply.header("ETag", `"${getPersistedConfigRevision()}"`);
  reply.header("Cache-Control", "no-store");
  return redactConfigSecrets(config);
});

app.get("/admin/api/config/latest", async (_req, reply) => {
  try {
    const stored = JSON.parse(await readLatestPersistedConfigText());
    reply.header("Cache-Control", "no-store");
    reply.header("X-AOAI-Active-Config-Revision", `"${getPersistedConfigRevision()}"`);
    return redactConfigSecrets(prepareConfigPreview(stored, { resolveBindings: false }));
  } catch (error) {
    logAdminApiError("admin.config_latest_failed", error, { route: "/admin/api/config/latest", status: 503 });
    return reply.code(503).send({ error: error.message || "Latest configuration is unavailable" });
  }
});

registerCopilotAdmin(app, copilotRuntime, { getConfig, getPersistedConfig, mutateConfiguration });

app.post("/admin/api/channels/:channelId/discover", async (req, reply) => {
  reply.header("Cache-Control", "no-store");
  try { return await discoverOrdinaryChannel(getConfig(), req.params.channelId); }
  catch (error) { return reply.code(error.status || 502).send({ code: error.code, error: error.message }); }
});

app.post("/admin/api/keys/reveal", async (req, reply) => {
  reply.header("Cache-Control", "no-store, private");
  reply.header("Pragma", "no-cache");

  const config = getConfig();
  const keyId = typeof req.body?.id === "string" ? req.body.id.trim() : "";
  if (!keyId || keyId.length > 256) {
    return reply.code(400).send({ error: "ApiKeyIdRequired", message: "A valid API key ID is required" });
  }

  const apiKey = (Array.isArray(config.apiKeys) ? config.apiKeys : [])
    .find((candidate) => candidate?.id === keyId);
  if (!apiKey || typeof apiKey.key !== "string" || !apiKey.key) {
    return reply.code(404).send({ error: "ApiKeyNotFound", message: "API key was not found" });
  }

  appendStructuredLog("info", {
    source: "admin",
    event: "admin.api_key_secret_accessed",
    message: "API key copied by administrator",
    requestId: req.id,
    keyRecordId: apiKey.id,
    ...getRequestNetworkContext(config, req)
  });
  return reply.send({ ok: true, id: apiKey.id, key: apiKey.key });
});

app.put("/admin/api/config", (req, reply) => mutateConfiguration(req, reply, async () => {
  const expectedRevision = expectedConfigRevision(req, getConfig().server.requireConfigRevision);
  const previousPersisted = getPersistedConfig();
  const saved = await saveConfig(restoreConfigSecrets(req.body, previousPersisted), { expectedRevision, actor: configActor(), deferApplication: true });
  const historyId = getConfigRuntimeInfo().persistence.historyEntryId;
  app.log.info({ source: "admin", event: "admin.config_saved" }, "admin config saved");
  return applySavedConfiguration(saved, reply, { historyId, previousPersisted });
}));

app.post("/admin/api/reload", (req, reply) => mutateConfiguration(req, reply, async () => {
  const discardPending = req.body?.discardPendingDatabaseSync;
  if (discardPending !== undefined && typeof discardPending !== "boolean") {
    throw Object.assign(new Error("discardPendingDatabaseSync must be a boolean"), { status: 400 });
  }
  const previousPersisted = getPersistedConfig();
  const config = await reloadConfig({
    deferApplication: true,
    discardPendingDatabaseSync: discardPending === true,
    expectedRevision: expectedConfigRevision(req, discardPending === true)
  });
  app.log.info({ source: "admin", event: "admin.config_reloaded" }, "admin config reloaded");
  return applySavedConfiguration(config, reply, { previousPersisted, persistedOutcome: "loaded" });
}));

app.post("/admin/api/config/apply", (req, reply) => mutateConfiguration(req, reply, async () => {
  const revision = expectedConfigRevision(req, true);
  if (revision !== getPersistedConfigRevision()) {
    throw Object.assign(new Error("Configuration changed before application retry."), { status: 409, code: "CONFIG_REVISION_CONFLICT" });
  }
  if (!["proxy", "caddy"].includes(req.body?.stage)) {
    throw Object.assign(new Error("stage must be proxy or caddy"), { status: 400 });
  }
  return applySavedConfiguration(getConfigForApplication(), reply, {
    stages: [req.body.stage], historyId: getConfigRuntimeInfo().persistence.historyEntryId
  });
}));

app.get("/admin/api/config/history", async (_req, reply) => {
  reply.header("Cache-Control", "no-store");
  try {
    const items = (await readConfigHistory()).map(({ config, ...entry }) => entry).reverse();
    return { items, limit: CONFIG_HISTORY_LIMIT };
  } catch (error) {
    logAdminApiError("admin.config_history_failed", error);
    return reply.code(503).send({ error: error.message });
  }
});

app.get("/admin/api/config/history/:id", async (req, reply) => {
  reply.header("Cache-Control", "no-store");
  try {
    const entry = (await readConfigHistory()).find(item => item.id === req.params.id);
    if (!entry) return reply.code(404).send({ error: "Configuration history entry was not found or has expired." });
    return { entry };
  } catch (error) {
    logAdminApiError("admin.config_history_failed", error);
    return reply.code(503).send({ error: error.message });
  }
});

app.post("/admin/api/config/history/:id/rollback", (req, reply) => mutateConfiguration(req, reply, async () => {
  const expectedRevision = expectedConfigRevision(req, true);
  const previousPersisted = getPersistedConfig();
  const restored = await rollbackConfig(req.params.id, { expectedRevision, actor: configActor(), deferApplication: true });
  return applySavedConfiguration(restored, reply, { previousPersisted, historyId: getConfigRuntimeInfo().persistence.historyEntryId });
}));

app.post("/admin/api/verify-aad", async (req, reply) => {
  const config = getConfig();
  try {
    const result = await verifyUpstreamAuth(config.auth.scope);
    reply.send({ ok: true, mode: result.mode, preview: result.preview });
  } catch (error) {
    logAdminApiError("admin.verify_aad_failed", error, {
      route: "/admin/api/verify-aad",
      scope: config.auth.scope
    });
    reply.code(400).send({ ok: false, error: error.message });
  }
});

app.get("/admin/api/runtime", async () => {
  const runtime = getConfigRuntimeInfo();
  runtime.configuration.application = configApplication;
  return { ok: true, runtime };
});

app.post("/admin/api/runtime/sync", async (req, reply) => {
  const config = getConfig();
  try {
    const persistence = await syncPersistenceState(config);
    const runtimeStore = await flushRuntimeEvents();
    reply.send({
      ok: true,
      persistence,
      runtimeStore,
      runtime: getConfigRuntimeInfo()
    });
  } catch (error) {
    logAdminApiError("admin.runtime_sync_failed", error, {
      route: "/admin/api/runtime/sync",
      status: 502
    });
    reply.code(502).send({ ok: false, error: error.message || "Runtime sync failed" });
  }
});

app.get("/admin/api/database/config", async (_req, reply) => {
  const rejection = rejectDisabledDistributionFeature(reply, "databaseAdmin");
  if (rejection) return rejection;
  const config = getConfig();
  return { ok: true, config: getDatabaseConnectionDefaults(config) };
});

app.post("/admin/api/database/test", async (req, reply) => {
  const rejection = rejectDisabledDistributionFeature(reply, "databaseAdmin");
  if (rejection) return rejection;
  const config = getConfig();
  const body = req.body && typeof req.body === "object" ? req.body : {};
  try {
    const result = await testDatabaseConnection(body, config);
    reply.send({ ok: true, result });
  } catch (error) {
    logAdminApiError("admin.database_test_failed", error, {
      route: "/admin/api/database/test",
      provider: typeof body.provider === "string" ? body.provider : undefined,
      status: 400
    });
    reply.code(400).send({ ok: false, error: error.message || "Database connection test failed" });
  }
});

app.post("/admin/api/log-analytics/initialize", async (req, reply) => {
  const rejection = rejectDisabledDistributionFeature(reply, "logAnalytics");
  if (rejection) return rejection;
  if (logAnalyticsInitializationPromise) {
    return reply.code(409).send({
      ok: false,
      status: "busy",
      error: { code: "LOG_ANALYTICS_INITIALIZATION_BUSY", message: "Log Analytics initialization is already running" }
    });
  }

  const body = req.body && typeof req.body === "object" ? req.body : {};
  logAnalyticsInitializationPromise = initializeLogAnalytics({
    workspaceResourceId: body.workspaceResourceId,
    dataCollectionEndpointResourceId: body.dataCollectionEndpointResourceId,
    dataCollectionRuleName: body.dataCollectionRuleName,
    tableName: body.tableName,
    streamName: body.streamName,
    audience: body.audience,
    credentialRef: body.credentialRef
  });
  try {
    const result = await logAnalyticsInitializationPromise;
    appendStructuredLog(result.ok ? "info" : "warn", {
      source: "admin",
      event: result.ok ? "admin.log_analytics_initialized" : "admin.log_analytics_initialization_failed",
      message: result.ok ? "Log Analytics initialized and tested" : "Log Analytics initialization did not complete",
      ...getRequestContext(req),
      status: result.ok ? 200 : result.error?.statusCode || 400,
      initializationStatus: result.status,
      probeRequestId: result.probe?.requestId || "",
      errorCode: result.error?.code || "",
      failureReason: result.error?.message || ""
    });
    if (result.ok || result.status === "needs_ingestion_permission" || result.status === "probe_failed") {
      return reply.send(result);
    }
    const requestedStatus = Number(result.error?.statusCode) || 500;
    const status = [400, 401, 403, 404, 409, 429].includes(requestedStatus) ? requestedStatus : 502;
    return reply.code(status).send(result);
  } finally {
    logAnalyticsInitializationPromise = null;
  }
});

app.get("/admin/api/pricing-library", async () => {
  return {
    ok: true,
    items: listPricingDefinitions(),
    status: getPricingLibraryStatus()
  };
});

function diagnosticRevision(config) {
  return `${getInferenceRevision(config)}:${getModelCatalogRuntimeInfo().sourceDigest}`;
}

app.post("/admin/api/models/validate", async (req, reply) => {
  const config = getConfig();
  const body = req.body && typeof req.body === "object" ? req.body : {};
  try {
    const revision = diagnosticRevision(config);
    const result = await validateConfiguredModels(config, {
      probe: body.probe !== false
    });
    if (body.probe === false) result.diagnostics = { version: 1, singleModel: true, revision };
    reply.send(result);
  } catch (error) {
    logAdminApiError("admin.model_validation_failed", error, {
      route: "/admin/api/models/validate",
      status: 502
    });
    reply.code(502).send({ ok: false, error: error.message || "Model validation failed" });
  }
});

app.post("/admin/api/models/validate/one", async (req, reply) => {
  const { modelId, revision } = req.body || {};
  if (typeof modelId !== "string" || !modelId.trim() || Object.keys(req.body).some(key => !["modelId", "revision"].includes(key))) {
    return reply.code(400).send({ error: "A single modelId is required", code: "INVALID_DIAGNOSTIC_MODEL" });
  }
  const config = getConfig();
  const active = diagnosticRevision(config);
  const stale = () => reply.code(409).send({ error: "The active configuration changed. Refresh the model list.", code: "DIAGNOSTICS_STALE" });
  if (revision !== undefined && revision !== active) return stale();
  const model = config.models.find(candidate => candidate.id === modelId);
  if (!model) return reply.code(404).send({ error: "Unknown model", code: "MODEL_NOT_FOUND" });
  const controller = new AbortController();
  const abort = () => controller.abort();
  reply.raw.once("close", abort);
  try {
    const item = await validateOneModel(config, model, controller.signal);
    if (controller.signal.aborted) return;
    if (active !== diagnosticRevision(getConfig())) return stale();
    return reply.send({ ok: true, mode: "static+probe", item });
  } catch (error) {
    if (controller.signal.aborted) return;
    logAdminApiError("admin.model_validation_failed", error, { route: "/admin/api/models/validate/one", status: 502 });
    return reply.code(502).send({ error: "Model diagnostic failed", code: "MODEL_DIAGNOSTIC_FAILED" });
  } finally {
    reply.raw.off("close", abort);
  }
});

app.post("/admin/api/harness/eligibility", async (req, reply) => {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  try {
    const result = await withModelCatalogUpdateLock(() => {
      const sourceConfig = body.config && typeof body.config === "object"
        ? restoreConfigSecrets(body.config, getPersistedConfig())
        : getPersistedConfig();
      const config = prepareConfigPreview(sourceConfig);
      const snapshot = compileModelCatalogPreview(config);
      return {
        ok: true,
        ...getHarnessCatalogState(config, snapshot),
        active: getHarnessCatalogState(getConfig()),
        capabilities: {
          active: getModelCapabilityView(getConfig()),
          preview: getModelCapabilityView(config, snapshot)
        }
      };
    });
    reply.send(result);
  } catch (error) {
    logAdminApiError("admin.harness_eligibility_failed", error, {
      route: "/admin/api/harness/eligibility",
      status: 400
    });
    reply.code(400).send({ ok: false, error: error.message || "Harness eligibility failed" });
  }
});

app.post("/admin/api/pricing-library/sync", async (req, reply) => {
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const overrides = {
      owner: typeof body.owner === "string" ? body.owner : undefined,
      repo: typeof body.repo === "string" ? body.repo : undefined,
      path: typeof body.path === "string" ? body.path : undefined,
      ref: typeof body.ref === "string" ? body.ref : undefined
    };
    const result = await syncPricingDefinitionsFromGitHub(
      overrides,
      createModelCatalogSyncTransaction(getConfig, getConfiguredModelBindingIssues)
    );
    app.log.info({
      source: "admin",
      event: "admin.pricing_library_synced",
      syncedFiles: result.syncedFiles,
      definitionCount: result.status?.definitionCount || 0,
      activeSource: result.status?.activeSource || "persisted"
    }, "pricing library synced from GitHub");
    reply.send({ ok: true, ...result });
  } catch (error) {
    logAdminApiError("admin.pricing_library_sync_failed", error, {
      route: "/admin/api/pricing-library/sync",
      status: 502
    });
    reply.code(502).send({ ok: false, error: error.message });
  }
});

app.get("/admin/api/stats", async (req, reply) => {
  const config = getConfig();
  const query = req.query || {};
  const resetAt = getStats().modelsResetAt;
  try {
    const [stats, governance] = await Promise.all([
      getRuntimeStatsSnapshot(config, getStats(), {
        readOnly: true,
        keyId: typeof query.keyId === "string" ? query.keyId : "",
        timeRange: typeof query.timeRange === "string" ? query.timeRange : "all"
      }),
      getGovernanceSnapshot(config, { readOnly: true })
    ]);
    if (getStats().modelsResetAt !== resetAt) {
      throw Object.assign(new Error("Model statistics changed during this snapshot; refresh again."), { code: "RUNTIME_STATS_SNAPSHOT_STALE" });
    }
    reply.header("Cache-Control", "no-store");
    return { ...stats, governance };
  } catch (error) {
    logAdminApiError("admin.stats_snapshot_failed", error, { route: "/admin/api/stats" });
    return reply.code(error.code === "RUNTIME_STATS_SNAPSHOT_STALE" ? 409 : 503).send({ ok: false, code: error.code, error: error.message });
  }
});

app.post("/admin/api/stats/models/reset", async (_req, reply) => {
  try {
    const result = await resetRuntimeModelStats(getConfig());
    app.log.warn({
      source: "admin",
      event: "admin.model_stats_reset",
      modelsResetAt: result.modelsResetAt
    }, "model statistics reset; global, key and governance counters retained");
    reply.header("Cache-Control", "no-store");
    return { ok: true, ...result };
  } catch (error) {
    logAdminApiError("admin.model_stats_reset_failed", error, {
      route: "/admin/api/stats/models/reset",
      status: 503
    });
    return reply.code(503).send({ ok: false, error: error.message || "Model statistics reset failed" });
  }
});

app.get("/admin/api/logs", async (req, reply) => {
  reply.header("Cache-Control", "no-store");
  const lookupId = req.query?.lookupId;
  if (lookupId != null && (typeof lookupId !== "string" || !lookupId.trim() || lookupId.trim().length > MAX_CORRELATION_ID_LENGTH)) {
    return reply.code(400).send({ error: `Provide a single non-empty lookupId of at most ${MAX_CORRELATION_ID_LENGTH} characters.` });
  }
  if (req.query?.view === "operations" && lookupId) {
    return reply.code(400).send({ error: "Correlation ID lookup does not apply to channel operations." });
  }
  if (req.query?.view === "operations" && req.query?.keyId) {
    return reply.code(400).send({ error: "Key filters apply to request, event and access logs, not channel operations." });
  }
  if (req.query?.view === "operations") return queryChannelOperations(getConfig(), req.query);
  return queryLogs(req.query || {});
});

app.get("/admin/api/caddy/status", async () => {
  return { ok: true, status: getCaddyStatus() };
});

app.post("/admin/api/restart", async (req, reply) => {
  const restartingContainer = fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv");
  const restartTargetPid = resolveRestartTargetPid(restartingContainer, process.pid, {
    supervisorPid: process.env.AOAI_PROXY_SUPERVISOR_PID,
    parentPid: process.ppid
  });
  if (restartTargetPid === null) {
    return reply.code(501).send({ ok: false, error: "RESTART_UNSUPPORTED", message: "Restart this service using its process manager." });
  }
  setCaddyStatus({ state: "restart-requested", message: "restart requested", lastError: null });
  app.log.warn({ source: "admin", event: "admin.restart_requested" }, "admin restart requested");
  reply.send({ ok: true });
  setTimeout(() => {
    try {
      process.kill(restartTargetPid, "SIGTERM");
    } catch {
      process.exit(0);
    }
  }, 500);
});

const publicRoot = path.resolve(process.cwd(), "public");
const adminAppRoot = path.resolve(publicRoot, "admin-app");
const adminAppAssetsRoot = path.resolve(adminAppRoot, "assets");
const hasBuiltAdminApp = fs.existsSync(adminAppRoot) && fs.existsSync(adminAppAssetsRoot);

if (hasBuiltAdminApp) {
  const adminIndex = fs.readFileSync(path.join(adminAppRoot, "index.html"), "utf8");
  const sendAdminIndex = (req, reply) => {
    const configuredBase = getConfiguredAdminPath();
    const originalUrl = req.originalUrl;
    if (configuredBase !== STATIC_ADMIN_PATH && originalUrl.startsWith(`${STATIC_ADMIN_PATH}/`)
      && !originalUrl.startsWith(`${configuredBase}/`) && !originalUrl.startsWith(`${configuredBase}?`)) {
      return reply.redirect(`${configuredBase}${originalUrl.slice(STATIC_ADMIN_PATH.length)}`);
    }
    const base = configuredBase.replace(/[&<>"']/g, character => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[character]));
    return reply.header("cache-control", "no-cache").type("text/html; charset=utf-8")
      .send(adminIndex.replace("</head>", `<meta name="aoai-admin-base" content="${base}"></head>`));
  };
  app.register(fastifyStatic, {
    root: adminAppAssetsRoot,
    prefix: "/admin/assets/",
    index: false
  });

  app.get("/admin", async (req, reply) => {
    return reply.redirect(`${getConfiguredAdminPath()}/`);
  });

  app.get("/admin/", async (req, reply) => {
    return sendAdminIndex(req, reply);
  });

  app.get("/admin/*", async (req, reply) => {
    const requestPath = rewriteAdminUrl(req.raw?.url || req.url).split("?")[0];
    if (requestPath.startsWith("/admin/api/")) {
      return reply.callNotFound();
    }
    if (requestPath.startsWith("/admin/legacy/")) {
      return reply.redirect(`${getConfiguredAdminPath()}/`);
    }
    return sendAdminIndex(req, reply);
  });
} else {
  app.get("/admin", async (req, reply) => {
    return reply.redirect(`${getConfiguredAdminPath()}/`);
  });

  app.get("/admin/", async (req, reply) => {
    return reply.code(503).type("text/plain; charset=utf-8").send("Admin UI is not built. Run npm run build:admin.");
  });
}

app.get("/admin/legacy", async (req, reply) => {
  return reply.redirect(`${getConfiguredAdminPath()}/`);
});

app.get("/admin/legacy/", async (req, reply) => {
  return reply.redirect(`${getConfiguredAdminPath()}/`);
});

async function start() {
  emitStartupLog("init", {
    pid: process.pid,
    node: process.version,
    cwd: process.cwd(),
    configPath: getConfigPath(),
    bodyLimit,
    logLevel: process.env.LOG_LEVEL || "info"
  });
  const config = await reloadConfig();
  applyLogConfig(config);
  const upstreamHttp = configureUpstreamHttp(config);
  attachAuth(config);
  await primeAuth(config);
  const caddyfileWrite = writeCaddyfile(config);
  const revision = getPersistedConfigRevision();
  const caddyReload = config.server?.caddy?.enabled
    ? scheduleCaddyStartupProbe(config, {
      onComplete(result) {
        if (getPersistedConfigRevision() !== revision || configApplication.caddy?.status !== "pending") return;
        configApplication.caddy = { ok: result.reloaded, revision, status: result.reloaded ? "applied" : "failed",
          ...(result.reloaded ? { appliedAt: new Date().toISOString() } : { error: result.error }) };
      }
    })
    : await reloadCaddy(config);
  configApplication = {
    proxy: { ok: true, revision, scope: "hot-reloadable", appliedAt: new Date().toISOString() },
    caddy: { ok: caddyReload.scheduled ? null : caddyReload.reason === "disabled" || caddyReload.reloaded === true,
      revision, status: caddyReload.scheduled ? "pending" : caddyReload.reason || "applied" }
  };
  const { host, port } = config.server;
  emitStartupLog("config_loaded", {
    host,
    port,
    adminPath: config.server?.adminPath,
    adminAuthEnabled: !!config.server?.adminAuth?.enabled,
    caddyEnabled: !!config.server?.caddy?.enabled,
    trustProxy: config.server?.trustProxy === true,
    models: Array.isArray(config.models) ? config.models.length : 0,
    upstreams: Array.isArray(config.upstreams) ? config.upstreams.length : 0,
    upstreamHttp,
    caddyfileWrite,
    caddyReload
  });
  await app.listen({ host, port });
  emitStartupLog("ready", {
    host,
    port
  });
  app.log.info({ source: "proxy", configPath: getConfigPath() }, "config loaded");
}

process.once("SIGTERM", () => requestShutdown("SIGTERM", 0));
process.once("SIGINT", () => requestShutdown("SIGINT", 0));
process.once("uncaughtException", (error) => {
  emitStartupError("uncaught_exception", error);
  requestShutdown("uncaughtException", 1);
});
process.once("unhandledRejection", (reason) => {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  emitStartupError("unhandled_rejection", error);
  requestShutdown("unhandledRejection", 1);
});

start().catch((error) => {
  emitStartupError("fatal", error, { configPath: getConfigPath() });
  app.log.error(error);
  requestShutdown("startupFailure", 1);
});
