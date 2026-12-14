import { configurationRevision } from "./config-history.js";
import { registerInferenceRevision } from "./inference-binding.js";
import { getLogRuntimeInfo } from "./logs.js";
import {
  compileModelCatalog,
  getModelCatalogRuntimeInfo,
  installModelCatalogSnapshot,
  withModelCatalogUpdateLock
} from "./model-catalog.js";
import { getConfiguredModelBindingIssues } from "./model-validation.js";
import { readConfigHistory, readPersistedConfigText, writePersistedConfigText, getPersistenceSummary, setPersistenceConfig } from "./persistence.js";
import { restoreHistorySecrets } from "./admin-config.js";
import { findPricingDefinitionForModel, installPricingLibrary, listArchivedPricingDefinitions, listPricingDefinitions,
  preparePricingLibrary, resolveNativeModelCapabilities } from "./pricing-library.js";
import { derivedBindingFields, resolveChannelModels, sameBinding } from "./channel-bindings.js";
import { copilotRuntime } from "./copilot-runtime.js";
import { isCopilotOrigin } from "./copilot-provider.js";
import { compilePricingPolicy } from "./token-pricing.js";
import { getRuntimeStoreInfo, setRuntimeStoreConfig, validateRuntimeStoreTransition } from "./runtime-store.js";
import { isSupportedPersistenceMode } from "./persistence-mode.js";
import { DEFAULT_MEDIA_HTTP } from "./proxy/media-body.js";
import { DEFAULT_REALTIME } from "./proxy/realtime-policy.js";
import { DEFAULT_WEBRTC } from "./proxy/realtime-calls.js";

const CURRENT_CONFIG_VERSION = 3;
const DISTRIBUTION_PROFILES = new Set(["minimum", "nextgen"]);
const DISTRIBUTION_CAPABILITIES = Object.freeze({
  minimum: Object.freeze({
    databaseAdmin: false,
    logAnalytics: false,
    modelCatalog: true,
    modelCatalogSync: true,
    runtimeStore: false,
    budgets: false
  }),
  nextgen: Object.freeze({
    databaseAdmin: true,
    logAnalytics: true,
    modelCatalog: true,
    modelCatalogSync: true,
    runtimeStore: true,
    budgets: true
  })
});
const GPT_56_DUAL_PROTOCOL_MODELS = new Set([
  "gpt-5.6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra"
]);

// Default config values
const DEFAULTS = {
  distribution: {
    profile: "nextgen"
  },
  server: {
    host: "0.0.0.0",
    port: 3000,
    trustProxy: false,
    gracefulShutdownMs: 30000,
    requireConfigRevision: false,
    adminPath: "/admin",
    adminAuth: {
      enabled: false,
      username: "admin",
      password: "change-me"
    },
    caddy: {
      enabled: false,
      domain: "",
      email: "",
      httpsPort: 443,
      upstreamHost: "127.0.0.1",
      upstreamPort: 3000,
      transport: {
        dialTimeoutMs: 5000,
        responseHeaderTimeoutMs: 1260000,
        keepAliveTimeoutMs: 120000
      }
    },
    imageCompression: {
      enabled: false,
      maxSize: 1600,
      quality: 0.85,
      format: "jpeg"
    },
    upstream: {
      connectTimeoutMs: 10000,
      requestTimeoutMs: 900000,
      firstByteTimeoutMs: 300000,
      idleTimeoutMs: 300000,
      maxRetries: 0,
      retryBaseMs: 800,
      retryMaxMs: 8000,
      retryStatuses: [408, 409, 425, 429, 500, 502, 503, 504],
      pool: {
        connections: 32,
        keepAliveTimeoutMs: 60000,
        keepAliveMaxTimeoutMs: 300000,
        headersTimeoutMs: 330000,
        bodyTimeoutMs: 0,
        pipelining: 1
      }
    }
  },
  auth: {
    mode: "servicePrincipal",
    tenantId: "",
    clientId: "",
    clientSecret: "",
    managedIdentityClientId: "",
    scope: "https://cognitiveservices.azure.com/.default",
    apiKey: ""
  },
  admin: {
    basePath: "/admin",
    auth: {
      enabled: false,
      mode: "basic",
      username: "admin",
      password: "change-me",
      passwordRef: "",
      sessionTtlMs: 86400000
    },
    security: {
      allowedIps: [],
      csrfProtection: true
    },
    features: {
      enableLegacyJsonEditor: true
    }
  },
  proxy: {
    timeouts: {
      connectMs: 10000,
      requestMs: 900000,
      firstByteMs: 300000,
      idleMs: 300000,
      maxStreamDurationMs: 3600000,
      allowPerRequestOverride: false,
      requestOverrideFields: ["timeoutMs", "streamTimeoutMs", "idleTimeoutMs", "maxStreamDurationMs"],
      requestOverrideLimits: {
        requestMs: 900000,
        firstByteMs: 300000,
        idleMs: 900000,
        maxStreamDurationMs: 3600000,
        maxRetries: 0
      }
    },
    retries: {
      maxRetries: 0,
      baseDelayMs: 800,
      maxDelayMs: 8000,
      statuses: [408, 409, 425, 429, 500, 502, 503, 504],
      retryBeforeFirstChunkOnly: true,
      classifyNetworkErrorsAsRetryable: true
    },
    httpClient: {
      implementation: "undici",
      connections: 32,
      keepAliveTimeoutMs: 60000,
      keepAliveMaxTimeoutMs: 300000,
      headersTimeoutMs: 330000,
      bodyTimeoutMs: 0,
      pipelining: 1,
      dnsCacheTtlMs: 300000,
      forceIpv4: false
    },
    forwardHeaders: {
      mode: "denylist",
      allow: ["accept", "accept-encoding", "accept-language", "user-agent", "traceparent", "tracestate", "baggage", "x-request-id", "x-conversation-id", "x-session-id", "x-correlation-id", "anthropic-version", "anthropic-beta", "openai-organization"],
      deny: ["authorization", "x-api-key", "api-key", "ocp-apim-subscription-key", "cookie", "set-cookie", "content-length", "host", "connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer"],
      addRequestIdHeader: true
    },
    guards: {
      maxRequestBodyBytes: 50 * 1024 * 1024,
      maxResponseBodyBytes: 50 * 1024 * 1024,
      rejectUnknownProxyParams: false,
      dropUnsupportedOpenAiParams: false,
      sanitizeMeaninglessValues: true
    }
  },
  routing: {
    routeProfiles: {
      chatCompletions: {
        enabled: true,
        nativeErrorPassthrough: false,
        defaultParams: {},
        allowedRequestFields: []
      },
      responses: {
        enabled: true,
        nativeErrorPassthrough: false,
        defaultParams: {},
        allowedRequestFields: []
      },
      messages: {
        enabled: true,
        nativeErrorPassthrough: false,
        defaultParams: {},
        allowedRequestFields: []
      },
      imageGenerations: {
        enabled: true,
        nativeErrorPassthrough: false,
        defaultParams: {},
        allowedRequestFields: [],
        polling: {
          intervalMs: 2000,
          timeoutMs: 600000
        }
      }
    }
  },
  media: {
    http: { ...DEFAULT_MEDIA_HTTP },
    realtime: { ...DEFAULT_REALTIME },
    webrtc: { ...DEFAULT_WEBRTC },
    inputCompression: {
      enabled: false,
      mode: "legacy",
      minBytes: 256 * 1024,
      minSavingsRatio: 0.1,
      maxPixels: 40_000_000,
      maxConcurrent: 2,
      maxQueue: 8,
      timeoutMs: 5000,
      maxLongSidePx: 1600,
      quality: 0.85,
      webpQuality: 0.9,
      outputFormat: "jpeg",
      minQuality: 0.1,
      progressive: false,
      useMozJpeg: true
    },
    remoteImages: {
      allow: false,
      maxDownloadSizeMb: 50,
      allowedMimeTypes: ["image/jpeg", "image/png", "image/webp", "image/gif"],
      allowedHosts: [],
      timeoutMs: 10000
    },
    inlineImages: {
      maxBase64Bytes: 20 * 1024 * 1024,
      maxImages: 0,
      maxTotalBytes: 0,
      logPreviewChars: 64
    },
    generation: {
      defaultModel: "",
      requestTimeoutMs: 600000,
      pollIntervalMs: 2000,
      pollTimeoutMs: 600000,
      maxImages: 4,
      allowedSizes: [],
      allowedQualityModes: []
    }
  },
  observability: {
    logs: {
      level: "info",
      sinks: ["memory", "console"],
      bufferSize: 100,
      maxBufferBytes: 16777216,
      redactApiKeyInfo: true,
      messageContentMode: "summary",
      maxPayloadLogBytes: 102400,
      maxBase64LogChars: 64,
      includeClientIp: true,
      includeUsage: true,
      includeHeaders: false,
      includeAuthRejected: false
    },
    logAnalytics: {
      enabled: false,
      workspaceResourceId: "",
      dataCollectionEndpointResourceId: "",
      dataCollectionRuleName: "aoai-proxy-logs",
      dataCollectionRuleResourceId: "",
      workspaceId: "",
      endpoint: "",
      dcrImmutableId: "",
      streamName: "Custom-AOAIProxyLogs",
      audience: "",
      credentialRef: "",
      tableName: "AOAIProxyLogs_CL",
      flushIntervalMs: 10000,
      batchSize: 100,
      samplingRatio: 1,
      maxConcurrency: 1,
      maxQueueSize: 5000,
      maxQueueBytes: 67108864,
      uploadTimeoutMs: 30000,
      maxUploadRetries: 3,
      retryBaseDelayMs: 1000,
      retryMaxDelayMs: 30000,
      contentMode: "summary",
      fieldPolicies: {}
    },
    runtimeStore: {
      enabled: true,
      connectionRef: "",
      schema: "public",
      eventsTableName: "runtime_events",
      rollupsTableName: "runtime_rollups",
      metaTableName: "runtime_store_meta",
      localBufferPath: "",
      detailRetentionDays: 30,
      rollupRetentionDays: 365,
      rollupBatchSize: 5000,
      flushIntervalMs: 1000,
      batchSize: 100,
      maxQueueSize: 5000,
      maxPersistedEvents: 50000
    },
    audit: {
      retentionDays: 30
    }
  },
  persistence: {
    configStore: {
      mode: "file",
      filePath: "./config/config.json",
      database: {
        provider: "postgresql",
        connectionRef: "",
        schema: "public",
        tableName: "proxy_configs",
        configKey: "active",
        pool: {},
        readFallbackMode: "lastKnownGood"
      }
    },
    cache: {
      type: "memory",
      ttlMs: 60000
    },
    compatibilityExport: {
      enabled: true,
      legacyConfigPath: "./config/config.json"
    }
  },
  access: {
    defaults: {
      requireApiKey: true,
      keyHeaderNames: ["Authorization", "x-api-key"],
      defaultKeyStatus: "active"
    },
    rateLimits: {
      windowSeconds: 60,
      defaultRpm: 60,
      defaultTpm: 0,
      defaultConcurrency: 8
    },
    budgets: {
      enabled: false,
      defaultCurrency: "USD",
      defaultWindowType: "monthly",
      softLimitRatio: 0.8,
      hardLimitAction: "block"
    },
    pricingCatalog: {},
    keyStorage: {
      hashAlgorithm: "sha256",
      prefixLength: 8,
      rotationGracePeriodMs: 0
    }
  },
  compatibility: {
    claudeCode: {
      enabled: true
    },
    codex: {
      enabled: true
    },
    protocolShim: {
      rejectLossyRequests: false,
      rejectLossyResponses: false
    },
    anthropic: {
      forwardSdkMetadataHeaders: true,
      unknownBetaPolicy: "allow-direct-anthropic",
      betaAllowlist: [
        "fine-grained-tool-streaming-2025-05-14",
        "interleaved-thinking-2025-05-14",
        "context-management-2025-06-27"
      ],
      normalizeManualThinkingToolChoice: true,
      sanitizeCacheControl: true,
      validateThinkingByModel: true,
      thinkingTypesByModel: {},
      effortLevelsByModel: {}
    }
  },
  apiKeys: [],
  upstreams: [],
  models: []
};

let currentConfig = null;
let persistedConfig = null;
let pendingApplication = null;
let appliedRevision = "";
let currentDistributionProfile = null;
let configDeprecations = [];
let configCleanupRequired = false;
const DEPRECATED_FLAG_REPLACEMENTS = {
  "admin.auth.allowBasicAuth": null,
  "admin.auth.allowOidc": null,
  "admin.security.auditAllWrites": null,
  "admin.security.maskSecretsInUi": null,
  "admin.features.enableConfigImportExport": null,
  "admin.features.enableDangerousActions": null,
  "routing.fallbacks": null,
  "routing.cooldowns": null,
  "routing.healthChecks": null,
  "routing.preCallChecks": null,
  "media.inlineImages.redactInLogs": null,
  "media.generation.enabled": "routing.routeProfiles.imageGenerations.enabled",
  "observability.logs.redactSecrets": null,
  "observability.metrics": null,
  "observability.audit.enabled": null,
  "observability.audit.recordReadActions": null,
  "observability.audit.recordWriteActions": null,
  "persistence.configStore.database.enabled": "persistence.configStore.mode",
  "persistence.compatibilityExport.exportLegacyConfigOnChange": "persistence.compatibilityExport.enabled",
  "access.defaults.enforceUserField": null,
  "access.defaults.rejectClientSideMetadataTags": null,
  "compatibility.enableLegacyConfigRead": null,
  "compatibility.enableLegacyConfigWrite": null,
  "compatibility.mapServerAdminPathToAdminBasePath": null,
  "compatibility.mapImageCompressionToMediaInputCompression": null,
  "compatibility.mapServerUpstreamToProxyDefaults": null,
  "compatibility.warnOnDeprecatedFields": null,
  "compatibility.failOnDeprecatedFieldsAfterVersion": null,
  "compatibility.anthropic.betaAllowlistEnabled": "compatibility.anthropic.unknownBetaPolicy"
};
const INSECURE_SECRET_VALUES = new Set([
  "admin",
  "password",
  "change-me",
  "changeme"
]);

function getEnvironmentValue(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function getEnvironmentBoolean(...names) {
  const value = getEnvironmentValue(...names).toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  return null;
}

function isPublicListenHost(host) {
  const normalized = String(host || "").trim().toLowerCase();
  return !["127.0.0.1", "::1", "localhost"].includes(normalized);
}

function isKnownInsecureSecret(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return !normalized || INSECURE_SECRET_VALUES.has(normalized);
}

export function applyConfigEnvironmentOverrides(config) {
  const distributionProfile = getEnvironmentValue("AOAI_PROXY_PROFILE");
  const adminUsername = getEnvironmentValue("AOAI_PROXY_ADMIN_USERNAME", "ADMIN_USERNAME");
  const passwordRef = String(config?.admin?.auth?.passwordRef || "").trim();
  const adminPassword = getEnvironmentValue(
    "AOAI_PROXY_ADMIN_PASSWORD",
    "ADMIN_PASSWORD",
    ...(passwordRef ? [passwordRef] : [])
  );
  const adminAuthEnabled = getEnvironmentBoolean("AOAI_PROXY_ADMIN_AUTH_ENABLED", "ADMIN_AUTH_ENABLED");
  const proxyApiKey = getEnvironmentValue("AOAI_PROXY_API_KEY", "PROXY_API_KEY");
  const upstreamApiKey = getEnvironmentValue("AOAI_PROXY_UPSTREAM_API_KEY", "UPSTREAM_API_KEY");
  const caddyEnabled = getEnvironmentBoolean("AOAI_PROXY_CADDY_ENABLED", "CADDY_ENABLED");
  const caddyDomain = getEnvironmentValue("AOAI_PROXY_CADDY_DOMAIN", "CADDY_DOMAIN");
  const caddyEmail = getEnvironmentValue("AOAI_PROXY_CADDY_EMAIL", "CADDY_EMAIL");
  const trustProxy = getEnvironmentBoolean("AOAI_PROXY_TRUST_PROXY", "TRUST_PROXY");

  if (distributionProfile) config.distribution.profile = distributionProfile.toLowerCase();
  if (adminUsername) {
    config.admin.auth.username = adminUsername;
    config.server.adminAuth.username = adminUsername;
  }
  if (adminPassword) {
    config.admin.auth.password = adminPassword;
    config.server.adminAuth.password = adminPassword;
  }
  if (adminAuthEnabled !== null || adminPassword) {
    const enabled = adminAuthEnabled ?? true;
    config.admin.auth.enabled = enabled;
    config.server.adminAuth.enabled = enabled;
  }
  if (proxyApiKey) {
    if (!Array.isArray(config.apiKeys) || config.apiKeys.length === 0) {
      config.apiKeys = [{ id: "default", key: proxyApiKey, status: "active" }];
    } else {
      const defaultKey = config.apiKeys.find((item) => item?.id === "default");
      if (defaultKey) {
        defaultKey.key = proxyApiKey;
        defaultKey.status = "active";
      } else {
        config.apiKeys.push({ id: "default", key: proxyApiKey, status: "active" });
      }
    }
  }
  if (upstreamApiKey) {
    config.auth.apiKey = upstreamApiKey;
  }
  if (caddyDomain) config.server.caddy.domain = caddyDomain;
  if (caddyEmail) config.server.caddy.email = caddyEmail;
  if (caddyEnabled !== null || caddyDomain) {
    config.server.caddy.enabled = caddyEnabled ?? true;
  }
  if (trustProxy !== null) {
    config.server.trustProxy = trustProxy;
  }
  return config;
}

function cloneConfig(config) {
  return JSON.parse(JSON.stringify(config || {}));
}

function preserveEnvironmentManagedFields(config, previousPersistedConfig) {
  if (!previousPersistedConfig) return config;
  const previous = previousPersistedConfig;
  const adminUsername = getEnvironmentValue("AOAI_PROXY_ADMIN_USERNAME", "ADMIN_USERNAME");
  const passwordRef = String(previous?.admin?.auth?.passwordRef || config?.admin?.auth?.passwordRef || "").trim();
  const adminPassword = getEnvironmentValue(
    "AOAI_PROXY_ADMIN_PASSWORD",
    "ADMIN_PASSWORD",
    ...(passwordRef ? [passwordRef] : [])
  );
  const adminAuthEnabled = getEnvironmentBoolean("AOAI_PROXY_ADMIN_AUTH_ENABLED", "ADMIN_AUTH_ENABLED");
  const proxyApiKey = getEnvironmentValue("AOAI_PROXY_API_KEY", "PROXY_API_KEY");
  const upstreamApiKey = getEnvironmentValue("AOAI_PROXY_UPSTREAM_API_KEY", "UPSTREAM_API_KEY");
  const caddyEnabled = getEnvironmentBoolean("AOAI_PROXY_CADDY_ENABLED", "CADDY_ENABLED");
  const caddyDomain = getEnvironmentValue("AOAI_PROXY_CADDY_DOMAIN", "CADDY_DOMAIN");
  const caddyEmail = getEnvironmentValue("AOAI_PROXY_CADDY_EMAIL", "CADDY_EMAIL");
  const trustProxy = getEnvironmentBoolean("AOAI_PROXY_TRUST_PROXY", "TRUST_PROXY");
  const distributionProfile = getEnvironmentValue("AOAI_PROXY_PROFILE");

  if (distributionProfile) config.distribution.profile = previous.distribution.profile;
  if (adminUsername) {
    config.admin.auth.username = previous.admin.auth.username;
    config.server.adminAuth.username = previous.server.adminAuth.username;
  }
  if (adminPassword) {
    config.admin.auth.password = previous.admin.auth.password;
    config.server.adminAuth.password = previous.server.adminAuth.password;
  }
  if (adminAuthEnabled !== null || adminPassword) {
    config.admin.auth.enabled = previous.admin.auth.enabled;
    config.server.adminAuth.enabled = previous.server.adminAuth.enabled;
  }
  if (proxyApiKey) {
    const candidateKeys = Array.isArray(config.apiKeys) ? config.apiKeys : [];
    const previousKeys = Array.isArray(previous.apiKeys) ? previous.apiKeys : [];
    const candidateDefault = candidateKeys.find((item) => item?.id === "default");
    const previousDefault = previousKeys.find((item) => item?.id === "default");
    if (candidateDefault && previousDefault) {
      candidateDefault.key = previousDefault.key;
      candidateDefault.status = previousDefault.status;
    } else if (candidateDefault && !previousDefault && candidateDefault.key === proxyApiKey) {
      config.apiKeys = candidateKeys.filter((item) => item !== candidateDefault);
    }
  }
  if (upstreamApiKey) config.auth.apiKey = previous.auth.apiKey;
  if (caddyEnabled !== null || caddyDomain) config.server.caddy.enabled = previous.server.caddy.enabled;
  if (caddyDomain) config.server.caddy.domain = previous.server.caddy.domain;
  if (caddyEmail) config.server.caddy.email = previous.server.caddy.email;
  if (trustProxy !== null) config.server.trustProxy = previous.server.trustProxy;
  return config;
}

function resolveDistributionProfile(config) {
  return String(config?.distribution?.profile || "nextgen").trim().toLowerCase();
}

export function getDistributionCapabilities(config = currentConfig) {
  const profile = resolveDistributionProfile(config);
  return { ...(DISTRIBUTION_CAPABILITIES[profile] || DISTRIBUTION_CAPABILITIES.nextgen) };
}

export function isDistributionFeatureEnabled(config, feature) {
  return getDistributionCapabilities(config)[feature] === true;
}

function applyDistributionProfile(config) {
  if (resolveDistributionProfile(config) !== "minimum") return config;
  config.observability.logAnalytics.enabled = false;
  config.observability.runtimeStore.enabled = false;
  config.access.budgets.enabled = false;
  return config;
}

function preserveDistributionManagedFields(config, previousPersistedConfig) {
  if (!previousPersistedConfig || currentDistributionProfile !== "minimum") {
    return config;
  }
  config.observability.logAnalytics = cloneConfig(previousPersistedConfig.observability.logAnalytics);
  config.observability.runtimeStore = cloneConfig(previousPersistedConfig.observability.runtimeStore);
  config.access.budgets = cloneConfig(previousPersistedConfig.access.budgets);
  return config;
}

function deepMerge(base, override) {
  if (Array.isArray(base)) {
    return Array.isArray(override) ? override : base;
  }
  if (typeof base === "object" && base !== null) {
    const out = { ...base };
    for (const [k, v] of Object.entries(override || {})) {
      if (k in base) {
        out[k] = deepMerge(base[k], v);
      } else {
        out[k] = v;
      }
    }
    return out;
  }
  return override ?? base;
}

function asPlainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function getConfigField(config, field) {
  return field.split(".").reduce((value, key) => value?.[key], config);
}

function collectConfigDeprecations(raw) {
  const warnings = Object.entries(DEPRECATED_FLAG_REPLACEMENTS)
    .filter(([field]) => getConfigField(raw, field) !== undefined)
    .map(([field, replacement]) => ({
      path: field, kind: replacement ? "migrated" : "ignored", replacement
    }));
  for (const [index, upstream] of (Array.isArray(raw?.upstreams) ? raw.upstreams : []).entries()) {
    if (upstream?.healthCheck !== undefined) {
      warnings.push({ path: `upstreams[${index}].healthCheck`, kind: "ignored", replacement: null });
    }
  }
  return warnings;
}

function validateRawBooleanFlags(raw) {
  function validate(defaults, values, prefix = "") {
    if (!values || typeof values !== "object" || Array.isArray(values)) return;
    for (const [key, value] of Object.entries(defaults)) {
      if (!Object.hasOwn(values, key)) continue;
      const field = prefix ? `${prefix}.${key}` : key;
      if (typeof value === "boolean" && typeof values[key] !== "boolean") {
        throw new Error(`${field} must be a boolean`);
      }
      if (value && typeof value === "object" && !Array.isArray(value)) validate(value, values[key], field);
    }
  }
  validate(DEFAULTS, raw);
  for (const field of [
    "media.generation.enabled", "persistence.configStore.database.enabled",
    "persistence.compatibilityExport.exportLegacyConfigOnChange",
    "compatibility.anthropic.betaAllowlistEnabled",
    "routing.fallbacks.enabled", "routing.cooldowns.enabled", "routing.healthChecks.enabled"
  ]) {
    const value = getConfigField(raw, field);
    if (value !== undefined && typeof value !== "boolean") throw new Error(`${field} must be a boolean`);
  }
  for (const feature of ["fallbacks", "cooldowns", "healthChecks"]) {
    if (raw?.routing?.[feature]?.enabled === true) {
      throw new Error(`routing.${feature}.enabled is not supported by this proxy version`);
    }
  }
  const betaPolicy = raw?.compatibility?.anthropic?.unknownBetaPolicy;
  if (betaPolicy !== undefined && !["passthrough", "allow-direct-anthropic", "allowlist"].includes(betaPolicy)) {
    throw new Error("compatibility.anthropic.unknownBetaPolicy must be passthrough, allow-direct-anthropic, or allowlist");
  }
  for (const [index, model] of (Array.isArray(raw?.models) ? raw.models : []).entries()) {
    validate({
      clientCompatibility: { claudeCode: false, codex: false },
      clientNativeRoute: { claudeCode: false, codex: false },
      clientConversion: { claudeCode: false, codex: false }
    }, model, `models[${index}]`);
  }
}

function migrateConfigFlags(raw, merged) {
  const store = raw?.persistence?.configStore;
  if ((store?.mode == null || store.mode === "") && store?.database?.enabled !== undefined) {
    merged.persistence.configStore.mode = store.database.enabled ? "database" : "file";
  }
  if (raw?.persistence?.compatibilityExport?.exportLegacyConfigOnChange === false) {
    merged.persistence.compatibilityExport.enabled = false;
  }
  if (raw?.media?.generation?.enabled === false) {
    merged.routing.routeProfiles.imageGenerations.enabled = false;
  }
  if (raw?.compatibility?.anthropic?.betaAllowlistEnabled === false) {
    merged.compatibility.anthropic.unknownBetaPolicy = "passthrough";
  }
  for (const field of Object.keys(DEPRECATED_FLAG_REPLACEMENTS)) {
    const parts = field.split(".");
    const parent = getConfigField(merged, parts.slice(0, -1).join("."));
    if (parent && typeof parent === "object") delete parent[parts.at(-1)];
  }
  for (const upstream of merged.upstreams) delete upstream.healthCheck;
}

function validateRawCompatibilityShape(raw) {
  if (
    !raw
    || typeof raw !== "object"
    || !Object.prototype.hasOwnProperty.call(raw, "compatibility")
  ) return;
  const compatibility = raw?.compatibility;
  if (!compatibility || typeof compatibility !== "object" || Array.isArray(compatibility)) {
    throw new Error("compatibility must be an object");
  }
  for (const clientName of ["claudeCode", "codex", "protocolShim", "anthropic"]) {
    if (!Object.prototype.hasOwnProperty.call(compatibility, clientName)) continue;
    const clientCompatibility = compatibility[clientName];
    if (
      !clientCompatibility
      || typeof clientCompatibility !== "object"
      || Array.isArray(clientCompatibility)
    ) {
      throw new Error(`compatibility.${clientName} must be an object`);
    }
  }
}

function validateRawStringArray(value, path) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${path} must be an array of strings`);
  }
}

function validateRawRequestPolicy(value, path) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path} must be an object`);
  }
  for (const field of ["allowedParams", "blockedParams"]) {
    if (Object.prototype.hasOwnProperty.call(value, field)) {
      validateRawStringArray(value[field], `${path}.${field}`);
    }
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "dropUnsupportedParams")
    && typeof value.dropUnsupportedParams !== "boolean"
  ) {
    throw new Error(`${path}.dropUnsupportedParams must be a boolean`);
  }
}

function validateRawPolicyShape(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  for (const [collectionName, items] of [["models", raw.models], ["upstreams", raw.upstreams]]) {
    if (!Array.isArray(items)) continue;
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      if (Object.prototype.hasOwnProperty.call(item, "requestPolicy")) {
        validateRawRequestPolicy(item.requestPolicy, `${collectionName}[${index}].requestPolicy`);
      }
      if (collectionName === "upstreams" && Object.prototype.hasOwnProperty.call(item, "errorPolicy")) {
        const errorPolicy = item.errorPolicy;
        if (!errorPolicy || typeof errorPolicy !== "object" || Array.isArray(errorPolicy)) {
          throw new Error(`upstreams[${index}].errorPolicy must be an object`);
        }
        if (
          Object.prototype.hasOwnProperty.call(errorPolicy, "nativePassthrough")
          && typeof errorPolicy.nativePassthrough !== "boolean"
        ) {
          throw new Error(`upstreams[${index}].errorPolicy.nativePassthrough must be a boolean`);
        }
      }
    }
  }

  const routeProfiles = raw?.routing?.routeProfiles;
  if (!routeProfiles || typeof routeProfiles !== "object" || Array.isArray(routeProfiles)) return;
  for (const routeKey of ["chatCompletions", "responses", "messages", "imageGenerations"]) {
    if (!Object.prototype.hasOwnProperty.call(routeProfiles, routeKey)) continue;
    const routeProfile = routeProfiles[routeKey];
    if (!routeProfile || typeof routeProfile !== "object" || Array.isArray(routeProfile)) {
      throw new Error(`routing.routeProfiles.${routeKey} must be an object`);
    }
    if (Object.prototype.hasOwnProperty.call(routeProfile, "allowedRequestFields")) {
      validateRawStringArray(
        routeProfile.allowedRequestFields,
        `routing.routeProfiles.${routeKey}.allowedRequestFields`
      );
    }
    if (
      Object.prototype.hasOwnProperty.call(routeProfile, "nativeErrorPassthrough")
      && typeof routeProfile.nativeErrorPassthrough !== "boolean"
    ) {
      throw new Error(`routing.routeProfiles.${routeKey}.nativeErrorPassthrough must be a boolean`);
    }
  }
}

function normalizeStringArray(value) {
  return Array.isArray(value)
    ? value.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim())
    : [];
}

function pickDefined(...values) {
  for (const value of values) {
    if (value !== undefined) return value;
  }
  return undefined;
}

function pickInteger(...values) {
  for (const value of values) {
    if (Number.isInteger(value)) return value;
  }
  return undefined;
}

function pickNumber(...values) {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function pickBoolean(...values) {
  for (const value of values) {
    if (typeof value === "boolean") return value;
  }
  return undefined;
}

function collectCapabilitiesForUpstream(models, upstreamName, channelId) {
  if (!upstreamName) return [];
  const unique = new Set();
  for (const model of Array.isArray(models) ? models : []) {
    if (model.selectedBinding ? model.selectedBinding.channelId !== channelId : model.upstream !== upstreamName) continue;
    for (const capability of normalizeStringArray(model.capabilities)) {
      unique.add(capability);
    }
  }
  return [...unique];
}

function normalizeRouteProfileKey(routeKey) {
  if (routeKey === "chat/completions") return "chatCompletions";
  if (routeKey === "responses") return "responses";
  if (routeKey === "images/generations") return "imageGenerations";
  return routeKey;
}

function migrateLegacyGpt56Routes(models, sourceVersion) {
  if (sourceVersion >= CURRENT_CONFIG_VERSION) return;
  for (const model of Array.isArray(models) ? models : []) {
    const modelKeys = [model?.pricingRef, model?.id, model?.targetModel]
      .map((value) => String(value || "").trim().toLowerCase());
    if (!modelKeys.some((value) => GPT_56_DUAL_PROTOCOL_MODELS.has(value))) continue;
    const routes = asPlainObject(model?.routes);
    if (Object.keys(routes).length === 1 && routes["*"] === "responses") {
      model.routes = {};
    }
  }
}

function isLegacyConfigVersion(raw) {
  return pickInteger(asPlainObject(raw).version, 2) < CURRENT_CONFIG_VERSION;
}

function hasLegacyZeroGuardValue(raw) {
  const guards = asPlainObject(asPlainObject(raw).proxy?.guards);
  return guards.maxRequestBodyBytes === 0 || guards.maxResponseBodyBytes === 0;
}

function resolvePositiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

export function optimizeV2Config(rawConfig) {
  const raw = cloneConfig(rawConfig);
  const upgradesVersion = isLegacyConfigVersion(raw);
  const repairsLegacyZeroGuard = hasLegacyZeroGuardValue(raw);
  if (!upgradesVersion && !repairsLegacyZeroGuard) {
    return { config: raw, upgraded: false };
  }

  if (upgradesVersion) {
    const legacyImageCompression = asPlainObject(raw.server?.imageCompression);
    const media = asPlainObject(raw.media);
    const inputCompression = asPlainObject(media.inputCompression);
    raw.media = {
      ...media,
      inputCompression: {
        ...inputCompression,
        ...(inputCompression.enabled == null && legacyImageCompression.enabled != null
          ? { enabled: legacyImageCompression.enabled }
          : {}),
        ...(inputCompression.maxLongSidePx == null && legacyImageCompression.maxSize != null
          ? { maxLongSidePx: legacyImageCompression.maxSize }
          : {}),
        ...(inputCompression.quality == null && legacyImageCompression.quality != null
          ? { quality: legacyImageCompression.quality }
          : {}),
        ...(inputCompression.outputFormat == null && legacyImageCompression.format != null
          ? { outputFormat: legacyImageCompression.format }
          : {})
      }
    };
  }
  const guards = asPlainObject(raw.proxy?.guards);
  const legacyUpstream = asPlainObject(raw.server?.upstream);
  raw.proxy = asPlainObject(raw.proxy);
  raw.proxy.guards = {
    ...guards,
    ...(upgradesVersion || guards.maxRequestBodyBytes === 0
      ? {
        maxRequestBodyBytes: resolvePositiveInteger(
          guards.maxRequestBodyBytes,
          DEFAULTS.proxy.guards.maxRequestBodyBytes
        )
      }
      : {}),
    ...(upgradesVersion || guards.maxResponseBodyBytes === 0
      ? {
        maxResponseBodyBytes: resolvePositiveInteger(
          guards.maxResponseBodyBytes,
          resolvePositiveInteger(
            legacyUpstream.maxResponseBytes,
            DEFAULTS.proxy.guards.maxResponseBodyBytes
          )
        )
      }
      : {})
  };
  if (upgradesVersion) {
    migrateLegacyGpt56Routes(raw.models, 2);
    raw.version = CURRENT_CONFIG_VERSION;
  }

  return { config: raw, upgraded: true };
}

function applySchemaCompatibility(rawConfig, merged, library) {
  const raw = asPlainObject(rawConfig);
  const rawServer = asPlainObject(raw.server);
  const rawAdmin = asPlainObject(raw.admin);
  const rawProxy = asPlainObject(raw.proxy);
  const rawMedia = asPlainObject(raw.media);

  const sourceVersion = pickInteger(raw.version, 2);
  migrateLegacyGpt56Routes(merged.models, sourceVersion);
  merged.version = Math.max(sourceVersion, CURRENT_CONFIG_VERSION);

  merged.admin = deepMerge(DEFAULTS.admin, asPlainObject(merged.admin));
  merged.admin.basePath = String(pickDefined(rawAdmin.basePath, rawServer.adminPath, merged.admin.basePath) || DEFAULTS.admin.basePath);
  merged.admin.auth = deepMerge(
    DEFAULTS.admin.auth,
    deepMerge(asPlainObject(rawServer.adminAuth), asPlainObject(rawAdmin.auth))
  );
  merged.server.adminPath = merged.admin.basePath;
  merged.server.adminAuth = {
    enabled: merged.admin.auth.enabled !== false,
    username: String(merged.admin.auth.username || DEFAULTS.server.adminAuth.username),
    password: String(merged.admin.auth.password || rawServer.adminAuth?.password || DEFAULTS.server.adminAuth.password)
  };

  merged.media = deepMerge(DEFAULTS.media, asPlainObject(merged.media));
  merged.media.inputCompression = deepMerge(
    DEFAULTS.media.inputCompression,
    deepMerge(asPlainObject(rawServer.imageCompression), asPlainObject(rawMedia.inputCompression))
  );
  merged.media.remoteImages = deepMerge(DEFAULTS.media.remoteImages, asPlainObject(merged.media.remoteImages));
  merged.media.remoteImages.allowedMimeTypes = normalizeStringArray(merged.media.remoteImages.allowedMimeTypes);
  merged.media.remoteImages.allowedHosts = normalizeStringArray(merged.media.remoteImages.allowedHosts);
  merged.media.inlineImages = deepMerge(DEFAULTS.media.inlineImages, asPlainObject(merged.media.inlineImages));
  merged.media.generation = deepMerge(DEFAULTS.media.generation, asPlainObject(merged.media.generation));
  merged.server.imageCompression = {
    enabled: merged.media.inputCompression.enabled !== false,
    maxSize: pickNumber(merged.media.inputCompression.maxLongSidePx, DEFAULTS.server.imageCompression.maxSize),
    quality: pickNumber(merged.media.inputCompression.quality, DEFAULTS.server.imageCompression.quality),
    format: merged.media.inputCompression.outputFormat === "webp" ? "webp" : "jpeg"
  };

  const rawLegacyUpstream = asPlainObject(rawServer.upstream);
  const rawProxyTimeouts = asPlainObject(rawProxy.timeouts);
  const rawProxyRetries = asPlainObject(rawProxy.retries);
  const rawProxyHttpClient = asPlainObject(rawProxy.httpClient);
  const rawProxyGuards = asPlainObject(rawProxy.guards);
  merged.proxy = deepMerge(DEFAULTS.proxy, asPlainObject(merged.proxy));
  merged.proxy.timeouts = deepMerge(DEFAULTS.proxy.timeouts, asPlainObject(merged.proxy.timeouts));
  merged.proxy.timeouts.connectMs = pickInteger(rawProxyTimeouts.connectMs, rawLegacyUpstream.connectTimeoutMs, merged.proxy.timeouts.connectMs, DEFAULTS.proxy.timeouts.connectMs);
  merged.proxy.timeouts.requestMs = pickInteger(rawProxyTimeouts.requestMs, rawLegacyUpstream.requestTimeoutMs, merged.proxy.timeouts.requestMs, DEFAULTS.proxy.timeouts.requestMs);
  merged.proxy.timeouts.firstByteMs = pickInteger(rawProxyTimeouts.firstByteMs, rawLegacyUpstream.firstByteTimeoutMs, merged.proxy.timeouts.firstByteMs, DEFAULTS.proxy.timeouts.firstByteMs);
  merged.proxy.timeouts.idleMs = pickInteger(rawProxyTimeouts.idleMs, rawLegacyUpstream.idleTimeoutMs, merged.proxy.timeouts.idleMs, DEFAULTS.proxy.timeouts.idleMs);
  merged.proxy.timeouts.maxStreamDurationMs = pickInteger(rawProxyTimeouts.maxStreamDurationMs, merged.proxy.timeouts.maxStreamDurationMs, DEFAULTS.proxy.timeouts.maxStreamDurationMs) ?? 0;
  merged.proxy.timeouts.allowPerRequestOverride = pickBoolean(rawProxyTimeouts.allowPerRequestOverride, merged.proxy.timeouts.allowPerRequestOverride, DEFAULTS.proxy.timeouts.allowPerRequestOverride) ?? false;
  merged.proxy.timeouts.requestOverrideFields = normalizeStringArray(
    pickDefined(rawProxyTimeouts.requestOverrideFields, merged.proxy.timeouts.requestOverrideFields, DEFAULTS.proxy.timeouts.requestOverrideFields)
  );

  merged.proxy.retries = deepMerge(DEFAULTS.proxy.retries, asPlainObject(merged.proxy.retries));
  merged.proxy.retries.maxRetries = pickInteger(rawProxyRetries.maxRetries, rawLegacyUpstream.maxRetries, merged.proxy.retries.maxRetries, DEFAULTS.proxy.retries.maxRetries);
  merged.proxy.retries.baseDelayMs = pickInteger(rawProxyRetries.baseDelayMs, rawLegacyUpstream.retryBaseMs, merged.proxy.retries.baseDelayMs, DEFAULTS.proxy.retries.baseDelayMs);
  merged.proxy.retries.maxDelayMs = pickInteger(rawProxyRetries.maxDelayMs, rawLegacyUpstream.retryMaxMs, merged.proxy.retries.maxDelayMs, DEFAULTS.proxy.retries.maxDelayMs);
  merged.proxy.retries.statuses = Array.isArray(rawProxyRetries.statuses)
    ? rawProxyRetries.statuses
    : (Array.isArray(rawLegacyUpstream.retryStatuses) ? rawLegacyUpstream.retryStatuses : merged.proxy.retries.statuses);

  merged.proxy.httpClient = deepMerge(DEFAULTS.proxy.httpClient, asPlainObject(merged.proxy.httpClient));
  const legacyPool = asPlainObject(rawLegacyUpstream.pool);
  merged.proxy.httpClient.connections = pickInteger(rawProxyHttpClient.connections, legacyPool.connections, merged.proxy.httpClient.connections, DEFAULTS.proxy.httpClient.connections);
  merged.proxy.httpClient.keepAliveTimeoutMs = pickInteger(rawProxyHttpClient.keepAliveTimeoutMs, legacyPool.keepAliveTimeoutMs, merged.proxy.httpClient.keepAliveTimeoutMs, DEFAULTS.proxy.httpClient.keepAliveTimeoutMs);
  merged.proxy.httpClient.keepAliveMaxTimeoutMs = pickInteger(rawProxyHttpClient.keepAliveMaxTimeoutMs, legacyPool.keepAliveMaxTimeoutMs, merged.proxy.httpClient.keepAliveMaxTimeoutMs, DEFAULTS.proxy.httpClient.keepAliveMaxTimeoutMs);
  merged.proxy.httpClient.headersTimeoutMs = pickInteger(rawProxyHttpClient.headersTimeoutMs, legacyPool.headersTimeoutMs, merged.proxy.httpClient.headersTimeoutMs, DEFAULTS.proxy.httpClient.headersTimeoutMs);
  merged.proxy.httpClient.bodyTimeoutMs = pickInteger(rawProxyHttpClient.bodyTimeoutMs, legacyPool.bodyTimeoutMs, merged.proxy.httpClient.bodyTimeoutMs, DEFAULTS.proxy.httpClient.bodyTimeoutMs);
  merged.proxy.httpClient.pipelining = pickInteger(rawProxyHttpClient.pipelining, legacyPool.pipelining, merged.proxy.httpClient.pipelining, DEFAULTS.proxy.httpClient.pipelining);
  merged.proxy.httpClient.forceIpv4 = pickBoolean(rawProxyHttpClient.forceIpv4, merged.proxy.httpClient.forceIpv4, DEFAULTS.proxy.httpClient.forceIpv4) ?? false;

  merged.proxy.forwardHeaders = deepMerge(DEFAULTS.proxy.forwardHeaders, asPlainObject(merged.proxy.forwardHeaders));
  merged.proxy.forwardHeaders.mode = merged.proxy.forwardHeaders.mode === "allowlist" ? "allowlist" : "denylist";
  merged.proxy.forwardHeaders.allow = normalizeStringArray(merged.proxy.forwardHeaders.allow);
  merged.proxy.forwardHeaders.deny = normalizeStringArray(merged.proxy.forwardHeaders.deny);

  merged.proxy.guards = deepMerge(DEFAULTS.proxy.guards, asPlainObject(merged.proxy.guards));
  merged.proxy.guards.maxRequestBodyBytes = pickInteger(
    rawProxyGuards.maxRequestBodyBytes,
    merged.proxy.guards.maxRequestBodyBytes,
    DEFAULTS.proxy.guards.maxRequestBodyBytes
  );
  merged.proxy.guards.maxResponseBodyBytes = pickInteger(
    rawProxyGuards.maxResponseBodyBytes,
    rawLegacyUpstream.maxResponseBytes,
    merged.proxy.guards.maxResponseBodyBytes,
    DEFAULTS.proxy.guards.maxResponseBodyBytes
  );
  merged.server.upstream = {
    connectTimeoutMs: merged.proxy.timeouts.connectMs,
    requestTimeoutMs: merged.proxy.timeouts.requestMs,
    firstByteTimeoutMs: merged.proxy.timeouts.firstByteMs,
    idleTimeoutMs: merged.proxy.timeouts.idleMs,
    maxRetries: merged.proxy.retries.maxRetries,
    retryBaseMs: merged.proxy.retries.baseDelayMs,
    retryMaxMs: merged.proxy.retries.maxDelayMs,
    retryStatuses: Array.isArray(merged.proxy.retries.statuses) ? merged.proxy.retries.statuses : DEFAULTS.server.upstream.retryStatuses,
    pool: {
      connections: merged.proxy.httpClient.connections,
      keepAliveTimeoutMs: merged.proxy.httpClient.keepAliveTimeoutMs,
      keepAliveMaxTimeoutMs: merged.proxy.httpClient.keepAliveMaxTimeoutMs,
      headersTimeoutMs: merged.proxy.httpClient.headersTimeoutMs,
      bodyTimeoutMs: merged.proxy.httpClient.bodyTimeoutMs,
      pipelining: merged.proxy.httpClient.pipelining
    }
  };

  merged.routing = deepMerge(DEFAULTS.routing, asPlainObject(merged.routing));
  merged.routing.routeProfiles = deepMerge(DEFAULTS.routing.routeProfiles, asPlainObject(merged.routing.routeProfiles));
  for (const routeKey of ["chatCompletions", "responses", "messages", "imageGenerations"]) {
    merged.routing.routeProfiles[routeKey] = deepMerge(DEFAULTS.routing.routeProfiles[routeKey], asPlainObject(merged.routing.routeProfiles[routeKey]));
    merged.routing.routeProfiles[routeKey].allowedRequestFields = normalizeStringArray(merged.routing.routeProfiles[routeKey].allowedRequestFields);
  }

  merged.observability = deepMerge(DEFAULTS.observability, asPlainObject(merged.observability));
  merged.persistence = deepMerge(DEFAULTS.persistence, asPlainObject(merged.persistence));
  merged.access = deepMerge(DEFAULTS.access, asPlainObject(merged.access));
  merged.access.defaults.keyHeaderNames = normalizeStringArray(merged.access.defaults.keyHeaderNames);
  merged.compatibility = deepMerge(DEFAULTS.compatibility, asPlainObject(merged.compatibility));
  merged.compatibility.claudeCode = deepMerge(
    DEFAULTS.compatibility.claudeCode,
    asPlainObject(merged.compatibility.claudeCode)
  );
  merged.compatibility.codex = deepMerge(
    DEFAULTS.compatibility.codex,
    asPlainObject(merged.compatibility.codex)
  );
  merged.compatibility.protocolShim = deepMerge(
    DEFAULTS.compatibility.protocolShim,
    asPlainObject(merged.compatibility.protocolShim)
  );
  merged.compatibility.anthropic = deepMerge(
    DEFAULTS.compatibility.anthropic,
    asPlainObject(merged.compatibility.anthropic)
  );
  merged.compatibility.anthropic.betaAllowlist = normalizeStringArray(
    merged.compatibility.anthropic.betaAllowlist
  );
  const thinkingTypesByModel = asPlainObject(merged.compatibility.anthropic.thinkingTypesByModel);
  merged.compatibility.anthropic.thinkingTypesByModel = Object.fromEntries(
    Object.entries(thinkingTypesByModel)
      .map(([modelName, types]) => [
        String(modelName).trim().toLowerCase(),
        normalizeStringArray(types).map((type) => type.toLowerCase())
      ])
      .filter(([modelName, types]) => modelName && types.length > 0)
  );
  const effortLevelsByModel = asPlainObject(merged.compatibility.anthropic.effortLevelsByModel);
  merged.compatibility.anthropic.effortLevelsByModel = Object.fromEntries(
    Object.entries(effortLevelsByModel)
      .map(([modelName, levels]) => [
        String(modelName).trim().toLowerCase(),
        normalizeStringArray(levels).map((level) => level.toLowerCase())
      ])
      .filter(([modelName, levels]) => modelName && levels.length > 0)
  );

  merged.models = Array.isArray(merged.models)
    ? merged.models.map((model) => {
      const next = deepMerge({
        displayName: "",
        status: "active",
        capabilities: [],
        timeoutProfile: {},
        retryProfile: {},
        defaultParams: {},
        requestPolicy: {
          allowedParams: [],
          blockedParams: [],
          dropUnsupportedParams: false
        },
        mediaPolicy: {},
        pricing: {},
        fallbackModels: [],
        pricingRef: "",
        hostingMode: "",
        accessTags: [],
        deprecatedAliasOf: "",
        clientCompatibility: {
          claudeCode: false,
          codex: false
        },
        codex: {}
      }, model || {});
      next.capabilities = normalizeStringArray(next.capabilities);
      next.hostingMode = String(next.hostingMode || "").trim().toLowerCase();
      next.fallbackModels = normalizeStringArray(next.fallbackModels);
      next.accessTags = normalizeStringArray(next.accessTags);
      if (Object.hasOwn(model || {}, "selectedBinding")) {
        for (const field of derivedBindingFields) {
          if (Object.hasOwn(model, field)) throw new Error(`model ${model.id}: ${field} conflicts with selectedBinding`);
          delete next[field];
        }
      }
      next.requestPolicy.allowedParams = normalizeStringArray(next.requestPolicy.allowedParams);
      next.requestPolicy.blockedParams = normalizeStringArray(next.requestPolicy.blockedParams);
      return next;
    })
    : [];

  merged.models = merged.models.map((model) => ({
    ...model,
    capabilities: resolveNativeModelCapabilities(model, merged.models, library)
  }));

  merged.upstreams = Array.isArray(merged.upstreams)
    ? merged.upstreams.map((upstream) => {
      const configuredRoutes = upstream?.routes;
      const next = deepMerge({
        provider: "azure-openai",
        apiVersion: "",
        resourceName: "",
        status: "active",
        priority: 100,
        auth: {
          mode: "",
          apiKey: ""
        },
        tags: [],
        capabilities: [],
        routes: {
          "chat/completions": "/openai/v1/chat/completions",
          responses: "/openai/v1/responses",
          messages: "/anthropic/v1/messages",
          "images/generations": "/openai/v1/images/generations",
          "openai-image": "/openai/deployments/{deployment}/images/generations?api-version=2025-04-01-preview",
          "blackforest-image": "/providers/blackforestlabs/v1/{deployment}?api-version=preview"
        },
        timeoutProfile: {},
        retryProfile: {},
        requestPolicy: {
          allowedParams: [],
          blockedParams: [],
          dropUnsupportedParams: false
        },
        errorPolicy: {
          nativePassthrough: false
        },
        headersTemplate: {}
      }, upstream || {});
      if (upstream?.provider === "github-copilot" || upstream?.provider === "azure-speech") {
        next.routes = configuredRoutes ?? {};
      }
      if (configuredRoutes != null && (typeof configuredRoutes !== "object" || Array.isArray(configuredRoutes))) {
        next.routes = configuredRoutes;
      }
      next.tags = normalizeStringArray(next.tags);
      next.capabilities = collectCapabilitiesForUpstream(merged.models, next.name, next.channelId);
      next.requestPolicy.allowedParams = normalizeStringArray(next.requestPolicy.allowedParams);
      next.requestPolicy.blockedParams = normalizeStringArray(next.requestPolicy.blockedParams);
      return next;
    })
    : [];

  merged.apiKeys = Array.isArray(merged.apiKeys)
    ? merged.apiKeys.map((apiKey) => {
      const next = deepMerge({
        displayName: "",
        owner: "",
        allowedModels: [],
        tags: [],
        rateLimit: {
          windowSeconds: 0,
          rpm: 0,
          tpm: 0,
          concurrency: 0
        },
        budget: {
          limitAmount: 0,
          currency: "",
          windowType: "",
          softLimitRatio: 0.8,
          hardLimitAction: "block"
        },
        notes: ""
      }, apiKey || {});
      if (apiKey?.allowedModels != null && (!Array.isArray(apiKey.allowedModels)
        || apiKey.allowedModels.some(id => typeof id !== "string"))) throw new Error(`key ${apiKey.id}: allowedModels must be an array of public IDs`);
      if (Object.hasOwn(apiKey || {}, "modelAccessMode")) {
        if (!["selected", "all"].includes(apiKey.modelAccessMode)) throw new Error(`key ${apiKey.id}: invalid modelAccessMode`);
        if (apiKey.allowedModels !== undefined && (!Array.isArray(apiKey.allowedModels)
          || apiKey.allowedModels.some(id => typeof id !== "string" || !id || id !== id.trim()))) {
          throw new Error(`key ${apiKey.id}: allowedModels must contain exact public IDs`);
        }
        if (apiKey.modelAccessMode === "all" && apiKey.allowedModels?.length) throw new Error(`key ${apiKey.id}: all conflicts with allowedModels`);
      }
      next.allowedModels = normalizeStringArray(next.allowedModels);
      next.tags = normalizeStringArray(next.tags);
      return next;
    })
    : [];
}

function normalizeConfig(raw, options = {}) {
  validateRawBooleanFlags(raw);
  validateRawCompatibilityShape(raw);
  validateRawPolicyShape(raw);
  const merged = deepMerge(DEFAULTS, raw || {});
  merged.apiKeys = Array.isArray(merged.apiKeys) ? merged.apiKeys : [];
  merged.upstreams = Array.isArray(merged.upstreams) ? merged.upstreams : [];
  merged.models = Array.isArray(merged.models) ? merged.models : [];
  applySchemaCompatibility(raw || {}, merged, options.library);
  migrateConfigFlags(raw, merged);
  if (options.applyEnvironment !== false) {
    applyConfigEnvironmentOverrides(merged);
  }
  merged.access.pricingCatalog = asPlainObject(merged.access.pricingCatalog);
  return merged;
}

// Validate config structure and types
function resolveConfiguredChannels(cfg, library) {
  if (!cfg.upstreams.some(up => "modelMappings" in up || "channelId" in up || up.provider === "github-copilot" || up.copilot != null || up.auth?.mode === "githubCopilot")
    && !cfg.models.some(model => "selectedBinding" in model || "canonicalModelId" in model || "bindingOverride" in model)) return cfg;
  const ids = new Set([...(library?.definitions ?? listPricingDefinitions()), ...(library?.archived ?? listArchivedPricingDefinitions())].map(card => card.id));
  cfg.models = resolveChannelModels(cfg, ids);
  return cfg;
}

function validateConfig(cfg, library) {
  resolveConfiguredChannels(cfg, library);
  const distributionProfile = resolveDistributionProfile(cfg);
  if (!DISTRIBUTION_PROFILES.has(distributionProfile)) {
    throw new Error("distribution.profile must be minimum or nextgen");
  }
  const publicServer = isPublicListenHost(cfg?.server?.host);
  const allowInsecurePublicAdmin = getEnvironmentBoolean("ALLOW_INSECURE_PUBLIC_ADMIN") === true;
  if (publicServer && !allowInsecurePublicAdmin) {
    if (cfg?.server?.adminAuth?.enabled !== true) {
      throw new Error("Admin authentication must be enabled for a non-loopback server. Set AOAI_PROXY_ADMIN_PASSWORD or explicitly set ALLOW_INSECURE_PUBLIC_ADMIN=true.");
    }
    if (isKnownInsecureSecret(cfg.server.adminAuth.password)) {
      throw new Error("Admin password for a non-loopback server is empty or uses a known placeholder. Set AOAI_PROXY_ADMIN_PASSWORD to a strong secret.");
    }
    if (cfg?.access?.defaults?.requireApiKey !== false) {
      const activeApiKeys = (Array.isArray(cfg.apiKeys) ? cfg.apiKeys : []).filter((item) => item?.status !== "disabled");
      if (!activeApiKeys.length || activeApiKeys.some((item) => isKnownInsecureSecret(item?.key))) {
        throw new Error("API keys for a non-loopback server must not be empty or use known placeholders. Set AOAI_PROXY_API_KEY to a strong secret.");
      }
    }
  }
  if (!cfg.server || !cfg.server.port) {
    throw new Error("server.port is required");
  }
  if (cfg.version != null && (!Number.isInteger(cfg.version) || cfg.version <= 0)) {
    throw new Error("version must be a positive integer");
  }
  if (!cfg.server.adminPath || typeof cfg.server.adminPath !== "string") {
    throw new Error("server.adminPath must be a string");
  }
  if (!/^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?$/.test(cfg.server.adminPath)) {
    throw new Error("server.adminPath must be an absolute URL path without query or fragment");
  }
  if (!Number.isInteger(cfg.server.gracefulShutdownMs) || cfg.server.gracefulShutdownMs <= 0) {
    throw new Error("server.gracefulShutdownMs must be a positive integer");
  }
  if (!cfg.admin || typeof cfg.admin !== "object") {
    throw new Error("admin must be an object");
  }
  if (!cfg.admin.basePath || typeof cfg.admin.basePath !== "string") {
    throw new Error("admin.basePath must be a string");
  }
  if (!/^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?$/.test(cfg.admin.basePath)) {
    throw new Error("admin.basePath must be an absolute URL path without query or fragment");
  }
  if (!Number.isInteger(cfg.proxy.guards.maxResponseBodyBytes) || cfg.proxy.guards.maxResponseBodyBytes <= 0) {
    throw new Error("proxy.guards.maxResponseBodyBytes must be a positive integer");
  }
  if (!Number.isInteger(cfg.proxy.guards.maxRequestBodyBytes) || cfg.proxy.guards.maxRequestBodyBytes <= 0) {
    throw new Error("proxy.guards.maxRequestBodyBytes must be a positive integer");
  }
  if (cfg.server.caddy != null) {
    if (typeof cfg.server.caddy !== "object") {
      throw new Error("server.caddy must be an object");
    }
    const { enabled, domain, email, httpsPort, upstreamHost, upstreamPort, transport } = cfg.server.caddy;
    if (enabled != null && typeof enabled !== "boolean") {
      throw new Error("server.caddy.enabled must be a boolean");
    }
    if (enabled) {
      if (!domain || typeof domain !== "string") {
        throw new Error("server.caddy.domain must be a non-empty string when enabled");
      }
      if (!email || typeof email !== "string") {
        throw new Error("server.caddy.email must be a non-empty string when enabled");
      }
    }
    if (httpsPort != null && (typeof httpsPort !== "number" || httpsPort <= 0 || httpsPort > 65535)) {
      throw new Error("server.caddy.httpsPort must be a valid port number");
    }
    if (upstreamPort != null && (typeof upstreamPort !== "number" || upstreamPort <= 0 || upstreamPort > 65535)) {
      throw new Error("server.caddy.upstreamPort must be a valid port number");
    }
    if (upstreamHost != null && typeof upstreamHost !== "string") {
      throw new Error("server.caddy.upstreamHost must be a string");
    }
    if (transport != null) {
      if (typeof transport !== "object") {
        throw new Error("server.caddy.transport must be an object");
      }
      const { dialTimeoutMs, responseHeaderTimeoutMs, keepAliveTimeoutMs } = transport;
      const positiveInt = (v) => Number.isInteger(v) && v > 0;
      if (dialTimeoutMs != null && !positiveInt(dialTimeoutMs)) {
        throw new Error("server.caddy.transport.dialTimeoutMs must be a positive integer");
      }
      if (responseHeaderTimeoutMs != null && !positiveInt(responseHeaderTimeoutMs)) {
        throw new Error("server.caddy.transport.responseHeaderTimeoutMs must be a positive integer");
      }
      if (keepAliveTimeoutMs != null && !positiveInt(keepAliveTimeoutMs)) {
        throw new Error("server.caddy.transport.keepAliveTimeoutMs must be a positive integer");
      }
    }
  }
  if (cfg.server.adminAuth != null) {
    if (typeof cfg.server.adminAuth !== "object") {
      throw new Error("server.adminAuth must be an object");
    }
    const { enabled, username, password } = cfg.server.adminAuth;
    if (enabled != null && typeof enabled !== "boolean") {
      throw new Error("server.adminAuth.enabled must be a boolean");
    }
    if (enabled) {
      if (!username || typeof username !== "string") {
        throw new Error("server.adminAuth.username must be a non-empty string when enabled");
      }
      if (!password || typeof password !== "string") {
        throw new Error("server.adminAuth.password must be a non-empty string when enabled");
      }
    }
  }
  if (cfg.server.imageCompression != null) {
    if (typeof cfg.server.imageCompression !== "object") {
      throw new Error("server.imageCompression must be an object");
    }
    const { enabled, maxSize, quality, format } = cfg.server.imageCompression;
    if (enabled != null && typeof enabled !== "boolean") {
      throw new Error("server.imageCompression.enabled must be a boolean");
    }
    if (maxSize != null && (typeof maxSize !== "number" || maxSize <= 0)) {
      throw new Error("server.imageCompression.maxSize must be a positive number");
    }
    if (quality != null && (typeof quality !== "number" || quality <= 0 || quality > 1)) {
      throw new Error("server.imageCompression.quality must be between 0 and 1");
    }
    if (format != null && typeof format !== "string") {
      throw new Error("server.imageCompression.format must be a string");
    }
    if (format && !["jpeg", "webp"].includes(format)) {
      throw new Error("server.imageCompression.format must be jpeg or webp");
    }
  }
  if (cfg.media != null) {
    if (typeof cfg.media !== "object") {
      throw new Error("media must be an object");
    }
    if (cfg.media.http != null) {
      const http = cfg.media.http;
      if (typeof http !== "object" || Array.isArray(http)) throw new Error("media.http must be an object");
      if (typeof http.enabled !== "boolean") throw new Error("media.http.enabled must be a boolean");
      for (const field of Object.keys(DEFAULT_MEDIA_HTTP).filter(name => name !== "enabled")) {
        if (!Number.isSafeInteger(http[field]) || http[field] <= 0) {
          throw new Error(`media.http.${field} must be a positive safe integer`);
        }
      }
      if (!Number.isSafeInteger(http.maxUploadBytes * 3)) throw new Error("media.http.maxUploadBytes is too large");
    }
    if (cfg.media.webrtc != null) {
      const webrtc = cfg.media.webrtc;
      if (typeof webrtc !== "object" || Array.isArray(webrtc)) throw new Error("media.webrtc must be an object");
      for (const [field, fallback] of Object.entries(DEFAULT_WEBRTC)) {
        if (typeof fallback === "boolean") {
          if (typeof webrtc[field] !== "boolean") throw new Error(`media.webrtc.${field} must be a boolean`);
        } else if (!Number.isSafeInteger(webrtc[field]) || webrtc[field] <= 0 || webrtc[field] > 2147483647) {
          throw new Error(`media.webrtc.${field} must be a positive integer up to 2147483647`);
        }
      }
      if (webrtc.clientSecretTtlSeconds < 10 || webrtc.clientSecretTtlSeconds > 7200) throw new Error("media.webrtc.clientSecretTtlSeconds must be between 10 and 7200");
    }
    if (cfg.media.realtime != null) {
      const realtime = cfg.media.realtime;
      if (typeof realtime !== "object" || Array.isArray(realtime)) throw new Error("media.realtime must be an object");
      if (typeof realtime.enabled !== "boolean") throw new Error("media.realtime.enabled must be a boolean");
      for (const field of Object.keys(DEFAULT_REALTIME).filter(name => name !== "enabled")) {
        if (!Number.isSafeInteger(realtime[field]) || realtime[field] <= 0 || realtime[field] > 2147483647) {
          throw new Error(`media.realtime.${field} must be a positive integer up to 2147483647`);
        }
      }
      if (realtime.maxInitialConfigBytes > realtime.maxMessageBytes || realtime.maxMessageBytes > realtime.maxBufferedBytes) {
        throw new Error("media.realtime byte limits must satisfy initial config <= message <= buffer");
      }
    }
    if (cfg.media.inputCompression != null) {
      const compression = cfg.media.inputCompression;
      if (typeof compression !== "object" || Array.isArray(compression)) {
        throw new Error("media.inputCompression must be an object");
      }
      if (!["legacy", "preserve", "adaptive", "webp"].includes(compression.mode)) {
        throw new Error("media.inputCompression.mode must be legacy, preserve, adaptive or webp");
      }
      for (const field of ["enabled", "progressive", "useMozJpeg"]) {
        if (typeof compression[field] !== "boolean") throw new Error(`media.inputCompression.${field} must be a boolean`);
      }
      for (const [field, minimum, maximum] of [
        ["minBytes", 0, Number.MAX_SAFE_INTEGER], ["maxPixels", 1, 268402689],
        ["maxConcurrent", 1, 32], ["maxQueue", 0, 256], ["timeoutMs", 1, 60000],
        ["maxLongSidePx", 1, 65535]
      ]) {
        if (!Number.isInteger(compression[field]) || compression[field] < minimum || compression[field] > maximum) {
          throw new Error(`media.inputCompression.${field} must be an integer between ${minimum} and ${maximum}`);
        }
      }
      for (const field of ["quality", "webpQuality", "minQuality", "minSavingsRatio"]) {
        const value = compression[field];
        if (!Number.isFinite(value) || value < 0 || value > 1 || (field !== "minSavingsRatio" && value === 0)) {
          throw new Error(`media.inputCompression.${field} must be ${field === "minSavingsRatio" ? "between 0 and 1" : "greater than 0 and at most 1"}`);
        }
      }
      if (!["jpeg", "webp"].includes(compression.outputFormat)) {
        throw new Error("media.inputCompression.outputFormat must be jpeg or webp");
      }
    }
    if (cfg.media.remoteImages != null) {
      const remoteImages = cfg.media.remoteImages;
      if (typeof remoteImages !== "object") {
        throw new Error("media.remoteImages must be an object");
      }
      if (remoteImages.allow != null && typeof remoteImages.allow !== "boolean") {
        throw new Error("media.remoteImages.allow must be a boolean");
      }
      if (remoteImages.maxDownloadSizeMb != null && (!Number.isInteger(remoteImages.maxDownloadSizeMb) || remoteImages.maxDownloadSizeMb <= 0)) {
        throw new Error("media.remoteImages.maxDownloadSizeMb must be a positive integer");
      }
      if (remoteImages.allowedMimeTypes != null && (!Array.isArray(remoteImages.allowedMimeTypes) || remoteImages.allowedMimeTypes.some((value) => typeof value !== "string"))) {
        throw new Error("media.remoteImages.allowedMimeTypes must be an array of strings");
      }
      if (remoteImages.allowedHosts != null && (!Array.isArray(remoteImages.allowedHosts) || remoteImages.allowedHosts.some((value) => typeof value !== "string"))) {
        throw new Error("media.remoteImages.allowedHosts must be an array of strings");
      }
    }
    if (cfg.media.inlineImages != null) {
      const inlineImages = cfg.media.inlineImages;
      if (typeof inlineImages !== "object") {
        throw new Error("media.inlineImages must be an object");
      }
      if (inlineImages.maxBase64Bytes != null && (!Number.isInteger(inlineImages.maxBase64Bytes) || inlineImages.maxBase64Bytes <= 0)) {
        throw new Error("media.inlineImages.maxBase64Bytes must be a positive integer");
      }
      for (const field of ["maxImages", "maxTotalBytes"]) {
        if (inlineImages[field] != null && (!Number.isSafeInteger(inlineImages[field]) || inlineImages[field] < 0)) {
          throw new Error(`media.inlineImages.${field} must be a non-negative safe integer`);
        }
      }
      if (inlineImages.logPreviewChars != null && (!Number.isInteger(inlineImages.logPreviewChars) || inlineImages.logPreviewChars < 0)) {
        throw new Error("media.inlineImages.logPreviewChars must be a non-negative integer");
      }
    }
  }
  if (cfg.server.upstream != null) {
    if (typeof cfg.server.upstream !== "object") {
      throw new Error("server.upstream must be an object");
    }
    const {
      connectTimeoutMs,
      requestTimeoutMs,
      firstByteTimeoutMs,
      idleTimeoutMs,
      maxRetries,
      retryBaseMs,
      retryMaxMs,
      retryStatuses,
      pool
    } = cfg.server.upstream;
    const positiveInt = (v) => Number.isInteger(v) && v > 0;
    const nonNegativeInt = (v) => Number.isInteger(v) && v >= 0;
    if (connectTimeoutMs != null && !positiveInt(connectTimeoutMs)) {
      throw new Error("server.upstream.connectTimeoutMs must be a positive integer");
    }
    if (requestTimeoutMs != null && !positiveInt(requestTimeoutMs)) {
      throw new Error("server.upstream.requestTimeoutMs must be a positive integer");
    }
    if (firstByteTimeoutMs != null && !positiveInt(firstByteTimeoutMs)) {
      throw new Error("server.upstream.firstByteTimeoutMs must be a positive integer");
    }
    if (idleTimeoutMs != null && !positiveInt(idleTimeoutMs)) {
      throw new Error("server.upstream.idleTimeoutMs must be a positive integer");
    }
    if (maxRetries != null && !nonNegativeInt(maxRetries)) {
      throw new Error("server.upstream.maxRetries must be a non-negative integer");
    }
    if (retryBaseMs != null && !positiveInt(retryBaseMs)) {
      throw new Error("server.upstream.retryBaseMs must be a positive integer");
    }
    if (retryMaxMs != null && !positiveInt(retryMaxMs)) {
      throw new Error("server.upstream.retryMaxMs must be a positive integer");
    }
    if (retryStatuses != null) {
      if (!Array.isArray(retryStatuses) || retryStatuses.some((s) => !Number.isInteger(s) || s < 100 || s > 599)) {
        throw new Error("server.upstream.retryStatuses must be an array of HTTP status codes");
      }
    }
    if (pool != null) {
      if (typeof pool !== "object") {
        throw new Error("server.upstream.pool must be an object");
      }
      const {
        connections,
        keepAliveTimeoutMs,
        keepAliveMaxTimeoutMs,
        headersTimeoutMs,
        bodyTimeoutMs,
        pipelining
      } = pool;
      if (connections != null && !positiveInt(connections)) {
        throw new Error("server.upstream.pool.connections must be a positive integer");
      }
      if (keepAliveTimeoutMs != null && !positiveInt(keepAliveTimeoutMs)) {
        throw new Error("server.upstream.pool.keepAliveTimeoutMs must be a positive integer");
      }
      if (keepAliveMaxTimeoutMs != null && !positiveInt(keepAliveMaxTimeoutMs)) {
        throw new Error("server.upstream.pool.keepAliveMaxTimeoutMs must be a positive integer");
      }
      if (headersTimeoutMs != null && !positiveInt(headersTimeoutMs)) {
        throw new Error("server.upstream.pool.headersTimeoutMs must be a positive integer");
      }
      if (bodyTimeoutMs != null && !nonNegativeInt(bodyTimeoutMs)) {
        throw new Error("server.upstream.pool.bodyTimeoutMs must be a non-negative integer");
      }
      if (pipelining != null && !positiveInt(pipelining)) {
        throw new Error("server.upstream.pool.pipelining must be a positive integer");
      }
    }
  }
  if (cfg.proxy != null) {
    if (typeof cfg.proxy !== "object") {
      throw new Error("proxy must be an object");
    }
    if (cfg.proxy.timeouts != null) {
      const { maxStreamDurationMs, allowPerRequestOverride, requestOverrideFields } = cfg.proxy.timeouts;
      const nonNegativeInt = (v) => Number.isInteger(v) && v >= 0;
      if (maxStreamDurationMs != null && !nonNegativeInt(maxStreamDurationMs)) {
        throw new Error("proxy.timeouts.maxStreamDurationMs must be a non-negative integer");
      }
      if (allowPerRequestOverride != null && typeof allowPerRequestOverride !== "boolean") {
        throw new Error("proxy.timeouts.allowPerRequestOverride must be a boolean");
      }
      if (requestOverrideFields != null && (!Array.isArray(requestOverrideFields) || requestOverrideFields.some((value) => typeof value !== "string"))) {
        throw new Error("proxy.timeouts.requestOverrideFields must be an array of strings");
      }
      const requestOverrideLimits = cfg.proxy.timeouts.requestOverrideLimits;
      if (requestOverrideLimits != null) {
        if (typeof requestOverrideLimits !== "object" || Array.isArray(requestOverrideLimits)) {
          throw new Error("proxy.timeouts.requestOverrideLimits must be an object");
        }
        for (const key of ["requestMs", "firstByteMs", "idleMs", "maxStreamDurationMs", "maxRetries"]) {
          if (requestOverrideLimits[key] != null && (!Number.isInteger(requestOverrideLimits[key]) || requestOverrideLimits[key] < 0)) {
            throw new Error(`proxy.timeouts.requestOverrideLimits.${key} must be a non-negative integer`);
          }
        }
      }
    }
    if (cfg.proxy.forwardHeaders != null) {
      const forwardHeaders = cfg.proxy.forwardHeaders;
      if (typeof forwardHeaders !== "object") {
        throw new Error("proxy.forwardHeaders must be an object");
      }
      if (forwardHeaders.mode != null && !["allowlist", "denylist"].includes(forwardHeaders.mode)) {
        throw new Error("proxy.forwardHeaders.mode must be allowlist or denylist");
      }
      if (forwardHeaders.allow != null && (!Array.isArray(forwardHeaders.allow) || forwardHeaders.allow.some((value) => typeof value !== "string"))) {
        throw new Error("proxy.forwardHeaders.allow must be an array of strings");
      }
      if (forwardHeaders.deny != null && (!Array.isArray(forwardHeaders.deny) || forwardHeaders.deny.some((value) => typeof value !== "string"))) {
        throw new Error("proxy.forwardHeaders.deny must be an array of strings");
      }
    }
    if (cfg.proxy.retries?.retryBeforeFirstChunkOnly === false) {
      throw new Error("proxy.retries.retryBeforeFirstChunkOnly must remain true because streamed requests cannot be safely replayed after output starts");
    }
  }
  if (cfg.compatibility != null) {
    if (typeof cfg.compatibility !== "object" || Array.isArray(cfg.compatibility)) {
      throw new Error("compatibility must be an object");
    }
    for (const clientName of ["claudeCode", "codex"]) {
      const clientCompatibility = cfg.compatibility[clientName];
      if (clientCompatibility != null && (typeof clientCompatibility !== "object" || Array.isArray(clientCompatibility))) {
        throw new Error(`compatibility.${clientName} must be an object`);
      }
      if (clientCompatibility?.enabled != null && typeof clientCompatibility.enabled !== "boolean") {
        throw new Error(`compatibility.${clientName}.enabled must be a boolean`);
      }
    }
    const protocolShim = cfg.compatibility.protocolShim;
    if (protocolShim != null && (typeof protocolShim !== "object" || Array.isArray(protocolShim))) {
      throw new Error("compatibility.protocolShim must be an object");
    }
    for (const field of ["rejectLossyRequests", "rejectLossyResponses"]) {
      if (protocolShim?.[field] != null && typeof protocolShim[field] !== "boolean") {
        throw new Error(`compatibility.protocolShim.${field} must be a boolean`);
      }
    }
    const anthropic = cfg.compatibility.anthropic;
    if (anthropic != null && (typeof anthropic !== "object" || Array.isArray(anthropic))) {
      throw new Error("compatibility.anthropic must be an object");
    }
    if (anthropic?.forwardSdkMetadataHeaders != null && typeof anthropic.forwardSdkMetadataHeaders !== "boolean") {
      throw new Error("compatibility.anthropic.forwardSdkMetadataHeaders must be a boolean");
    }
    if (
      anthropic?.unknownBetaPolicy != null
      && !["passthrough", "allow-direct-anthropic", "allowlist"].includes(anthropic.unknownBetaPolicy)
    ) {
      throw new Error("compatibility.anthropic.unknownBetaPolicy must be passthrough, allow-direct-anthropic, or allowlist");
    }
  }
  if (cfg.persistence != null) {
    if (typeof cfg.persistence !== "object") {
      throw new Error("persistence must be an object");
    }
    if (cfg.persistence.configStore != null) {
      const configStore = cfg.persistence.configStore;
      if (typeof configStore !== "object") {
        throw new Error("persistence.configStore must be an object");
      }
      if (configStore.mode != null && !isSupportedPersistenceMode(configStore.mode)) {
        throw new Error("persistence.configStore.mode must be file, azureFile, database, or database+azureFile");
      }
      if (configStore.filePath != null && typeof configStore.filePath !== "string") {
        throw new Error("persistence.configStore.filePath must be a string");
      }
      if (configStore.database != null) {
        const database = configStore.database;
        if (typeof database !== "object") {
          throw new Error("persistence.configStore.database must be an object");
        }
        if (database.provider != null && typeof database.provider !== "string") {
          throw new Error("persistence.configStore.database.provider must be a string");
        }
        if (database.connectionRef != null && typeof database.connectionRef !== "string") {
          throw new Error("persistence.configStore.database.connectionRef must be a string");
        }
        if (database.schema != null && typeof database.schema !== "string") {
          throw new Error("persistence.configStore.database.schema must be a string");
        }
        if (database.tableName != null && typeof database.tableName !== "string") {
          throw new Error("persistence.configStore.database.tableName must be a string");
        }
        if (database.configKey != null && typeof database.configKey !== "string") {
          throw new Error("persistence.configStore.database.configKey must be a string");
        }
        if (database.readFallbackMode != null && !["lastKnownGood", "none"].includes(database.readFallbackMode)) {
          throw new Error("persistence.configStore.database.readFallbackMode must be lastKnownGood or none");
        }
      }
    }
    if (cfg.persistence.compatibilityExport != null) {
      const compatibilityExport = cfg.persistence.compatibilityExport;
      if (typeof compatibilityExport !== "object") {
        throw new Error("persistence.compatibilityExport must be an object");
      }
      if (compatibilityExport.legacyConfigPath != null && typeof compatibilityExport.legacyConfigPath !== "string") {
        throw new Error("persistence.compatibilityExport.legacyConfigPath must be a string");
      }
    }
  }
  if (cfg.observability != null) {
    if (typeof cfg.observability !== "object") {
      throw new Error("observability must be an object");
    }
    if (cfg.observability.logAnalytics != null) {
      const logAnalytics = cfg.observability.logAnalytics;
      if (typeof logAnalytics !== "object") {
        throw new Error("observability.logAnalytics must be an object");
      }
      if (logAnalytics.enabled != null && typeof logAnalytics.enabled !== "boolean") {
        throw new Error("observability.logAnalytics.enabled must be a boolean");
      }
      for (const key of ["workspaceResourceId", "dataCollectionEndpointResourceId", "dataCollectionRuleName", "dataCollectionRuleResourceId", "workspaceId", "endpoint", "dcrImmutableId", "streamName", "audience", "credentialRef", "tableName"]) {
        if (logAnalytics[key] != null && typeof logAnalytics[key] !== "string") {
          throw new Error(`observability.logAnalytics.${key} must be a string`);
        }
      }
      for (const key of ["flushIntervalMs", "batchSize", "maxConcurrency", "maxQueueSize", "maxQueueBytes", "uploadTimeoutMs", "retryBaseDelayMs", "retryMaxDelayMs"]) {
        if (logAnalytics[key] != null && (!Number.isInteger(logAnalytics[key]) || logAnalytics[key] <= 0)) {
          throw new Error(`observability.logAnalytics.${key} must be a positive integer`);
        }
      }
      if (logAnalytics.maxUploadRetries != null && (!Number.isInteger(logAnalytics.maxUploadRetries) || logAnalytics.maxUploadRetries < 0)) {
        throw new Error("observability.logAnalytics.maxUploadRetries must be a non-negative integer");
      }
      if (
        Number.isInteger(logAnalytics.retryBaseDelayMs)
        && Number.isInteger(logAnalytics.retryMaxDelayMs)
        && logAnalytics.retryMaxDelayMs < logAnalytics.retryBaseDelayMs
      ) {
        throw new Error("observability.logAnalytics.retryMaxDelayMs must be greater than or equal to retryBaseDelayMs");
      }
      if (logAnalytics.samplingRatio != null && (typeof logAnalytics.samplingRatio !== "number" || logAnalytics.samplingRatio < 0 || logAnalytics.samplingRatio > 1)) {
        throw new Error("observability.logAnalytics.samplingRatio must be between 0 and 1");
      }
      if (logAnalytics.contentMode != null && !["summary", "full"].includes(logAnalytics.contentMode)) {
        throw new Error("observability.logAnalytics.contentMode must be summary or full");
      }
    }
    if (cfg.observability.logs != null) {
      const logs = cfg.observability.logs;
      if (typeof logs !== "object") {
        throw new Error("observability.logs must be an object");
      }
      if (logs.bufferSize != null && (!Number.isInteger(logs.bufferSize) || logs.bufferSize <= 0)) {
        throw new Error("observability.logs.bufferSize must be a positive integer");
      }
      if (logs.maxBufferBytes != null && (!Number.isInteger(logs.maxBufferBytes) || logs.maxBufferBytes <= 0)) {
        throw new Error("observability.logs.maxBufferBytes must be a positive integer");
      }
      if (logs.includeAuthRejected != null && typeof logs.includeAuthRejected !== "boolean") {
        throw new Error("observability.logs.includeAuthRejected must be a boolean");
      }
    }
    if (cfg.observability.runtimeStore != null) {
      const runtimeStore = cfg.observability.runtimeStore;
      if (typeof runtimeStore !== "object") {
        throw new Error("observability.runtimeStore must be an object");
      }
      if (runtimeStore.enabled != null && typeof runtimeStore.enabled !== "boolean") {
        throw new Error("observability.runtimeStore.enabled must be a boolean");
      }
      for (const key of ["connectionRef", "schema", "eventsTableName", "rollupsTableName", "metaTableName", "localBufferPath"]) {
        if (runtimeStore[key] != null && typeof runtimeStore[key] !== "string") {
          throw new Error(`observability.runtimeStore.${key} must be a string`);
        }
      }
      for (const key of ["retentionDays", "detailRetentionDays", "rollupRetentionDays", "rollupBatchSize", "flushIntervalMs", "batchSize", "maxQueueSize", "maxPersistedEvents"]) {
        if (runtimeStore[key] != null && (!Number.isInteger(runtimeStore[key]) || runtimeStore[key] <= 0)) {
          throw new Error(`observability.runtimeStore.${key} must be a positive integer`);
        }
      }
    }
  }
  for (const feature of ["fallbacks", "cooldowns", "healthChecks"]) {
    if (cfg.routing?.[feature]?.enabled === true) {
      throw new Error(`routing.${feature}.enabled is not supported by this proxy version`);
    }
  }
  if (!cfg.auth || typeof cfg.auth !== "object") {
    throw new Error("auth must be an object");
  }
  const authMode = typeof cfg.auth.mode === "string" && cfg.auth.mode.trim() ? cfg.auth.mode.trim() : "servicePrincipal";
  if (!["servicePrincipal", "apiKey"].includes(authMode)) {
    throw new Error("auth.mode must be servicePrincipal or apiKey");
  }
  if (cfg.auth.tenantId != null && typeof cfg.auth.tenantId !== "string") {
    throw new Error("auth.tenantId must be a string");
  }
  if (cfg.auth.clientId != null && typeof cfg.auth.clientId !== "string") {
    throw new Error("auth.clientId must be a string");
  }
  if (cfg.auth.clientSecret != null && typeof cfg.auth.clientSecret !== "string") {
    throw new Error("auth.clientSecret must be a string");
  }
  if (cfg.auth.managedIdentityClientId != null && typeof cfg.auth.managedIdentityClientId !== "string") {
    throw new Error("auth.managedIdentityClientId must be a string");
  }
  if (cfg.auth.scope != null && typeof cfg.auth.scope !== "string") {
    throw new Error("auth.scope must be a string");
  }
  if (cfg.auth.apiKey != null && typeof cfg.auth.apiKey !== "string") {
    throw new Error("auth.apiKey must be a string");
  }
  if (authMode === "apiKey") {
    if (!cfg.auth.apiKey || !cfg.auth.apiKey.trim()) {
      throw new Error("auth.apiKey is required when auth.mode is apiKey");
    }
  } else if (!cfg.auth.scope || !cfg.auth.scope.trim()) {
    throw new Error("auth.scope is required when auth.mode is servicePrincipal");
  }
  if (!Array.isArray(cfg.apiKeys)) {
    throw new Error("apiKeys must be an array");
  }
  if (!Array.isArray(cfg.upstreams) || cfg.upstreams.length === 0) {
    throw new Error("upstreams must be a non-empty array");
  }
  if (!Array.isArray(cfg.models) || (!cfg.models.length && !cfg.upstreams.some(up => up.channelId))) {
    throw new Error("models must be a non-empty array");
  }

  for (const routeKey of ["chatCompletions", "responses", "messages", "imageGenerations"]) {
    const routeProfile = cfg?.routing?.routeProfiles?.[routeKey];
    if (routeProfile?.nativeErrorPassthrough != null && typeof routeProfile.nativeErrorPassthrough !== "boolean") {
      throw new Error(`routing.routeProfiles.${routeKey}.nativeErrorPassthrough must be a boolean`);
    }
  }

  const modelIds = new Set();
  for (const [idx, model] of cfg.models.entries()) {
    if (!model?.id || typeof model.id !== "string") {
      throw new Error(`models[${idx}].id is required`);
    }
    const modelId = model.id.trim();
    if (!modelId) {
      throw new Error(`models[${idx}].id is required`);
    }
    if (modelIds.has(modelId)) {
      throw new Error(`models[${idx}].id duplicates model ID "${modelId}"`);
    }
    modelIds.add(modelId);
    if (!model?.upstream || typeof model.upstream !== "string") {
      throw new Error(`models[${idx}].upstream is required`);
    }
    if (model.targetModel != null && typeof model.targetModel !== "string") {
      throw new Error(`models[${idx}].targetModel must be a string`);
    }
    if (model.hostingMode != null && !["", "azure", "anthropic"].includes(String(model.hostingMode).trim().toLowerCase())) {
      throw new Error(`models[${idx}].hostingMode must be azure or anthropic`);
    }
    const hostingMode = String(model.hostingMode || "").trim().toLowerCase();
    const pricingDefinition = findPricingDefinitionForModel(model, library);
    const supportedHostingModes = Array.isArray(pricingDefinition?.hostingModes)
      ? pricingDefinition.hostingModes
      : [];
    if (hostingMode && supportedHostingModes.length > 0 && !supportedHostingModes.includes(hostingMode)) {
      throw new Error(`models[${idx}].hostingMode=${hostingMode} is not supported by ${pricingDefinition.id}; use ${supportedHostingModes.join(" or ")}`);
    }
    if (model.capabilities != null && (!Array.isArray(model.capabilities) || model.capabilities.some((value) => typeof value !== "string"))) {
      throw new Error(`models[${idx}].capabilities must be an array of strings`);
    }
    if (model.clientCompatibility != null) {
      if (typeof model.clientCompatibility !== "object" || Array.isArray(model.clientCompatibility)) {
        throw new Error(`models[${idx}].clientCompatibility must be an object`);
      }
      for (const clientName of ["claudeCode", "codex"]) {
        if (model.clientCompatibility[clientName] != null && typeof model.clientCompatibility[clientName] !== "boolean") {
          throw new Error(`models[${idx}].clientCompatibility.${clientName} must be a boolean`);
        }
      }
    }
    if (model.clientNativeRoute != null) {
      if (typeof model.clientNativeRoute !== "object" || Array.isArray(model.clientNativeRoute)) {
        throw new Error(`models[${idx}].clientNativeRoute must be an object`);
      }
      for (const clientName of ["claudeCode", "codex"]) {
        if (model.clientNativeRoute[clientName] != null && typeof model.clientNativeRoute[clientName] !== "boolean") {
          throw new Error(`models[${idx}].clientNativeRoute.${clientName} must be a boolean`);
        }
      }
    }
    if (model.clientConversion != null) {
      if (typeof model.clientConversion !== "object" || Array.isArray(model.clientConversion)) {
        throw new Error(`models[${idx}].clientConversion must be an object`);
      }
      for (const clientName of ["claudeCode", "codex"]) {
        if (model.clientConversion[clientName] != null && typeof model.clientConversion[clientName] !== "boolean") {
          throw new Error(`models[${idx}].clientConversion.${clientName} must be a boolean`);
        }
      }
    }
    if (model.codex != null && (typeof model.codex !== "object" || Array.isArray(model.codex))) {
      throw new Error(`models[${idx}].codex must be an object`);
    }
    for (const [field, value] of [
      ["contextWindow", model.contextWindow],
      ["codex.contextWindow", model.codex?.contextWindow]
    ]) {
      if (value != null && (!Number.isSafeInteger(value) || value <= 0)) {
        throw new Error(`models[${idx}].${field} must be a positive safe integer`);
      }
    }
    if (model.requestPolicy != null) {
      if (typeof model.requestPolicy !== "object" || Array.isArray(model.requestPolicy)) {
        throw new Error(`models[${idx}].requestPolicy must be an object`);
      }
      for (const field of ["allowedParams", "blockedParams"]) {
        if (model.requestPolicy[field] != null && (!Array.isArray(model.requestPolicy[field]) || model.requestPolicy[field].some((value) => typeof value !== "string"))) {
          throw new Error(`models[${idx}].requestPolicy.${field} must be an array of strings`);
        }
      }
      if (model.requestPolicy.dropUnsupportedParams != null && typeof model.requestPolicy.dropUnsupportedParams !== "boolean") {
        throw new Error(`models[${idx}].requestPolicy.dropUnsupportedParams must be a boolean`);
      }
    }
    if (Array.isArray(model.fallbackModels) && model.fallbackModels.length > 0) {
      throw new Error(`models[${idx}].fallbackModels is not supported by this proxy version`);
    }
    if (model.routes != null) {
      if (typeof model.routes !== "object" || Array.isArray(model.routes)) {
        throw new Error(`models[${idx}].routes must be an object`);
      }
      for (const [k, v] of Object.entries(model.routes)) {
        if (typeof v !== "string") {
          throw new Error(`models[${idx}].routes[${k}] must be a string`);
        }
      }
    }
    if (model.pricing != null) {
      compilePricingPolicy(model.pricing, `models[${idx}].pricing`);
      if (typeof model.pricing !== "object") {
        throw new Error(`models[${idx}].pricing must be an object`);
      }
      for (const key of ["inputPer1kTokens", "promptPer1kTokens", "outputPer1kTokens", "completionPer1kTokens", "cachedInputPer1kTokens", "cachedPromptPer1kTokens"]) {
        if (model.pricing[key] != null && (typeof model.pricing[key] !== "number" || model.pricing[key] < 0)) {
          throw new Error(`models[${idx}].pricing.${key} must be a non-negative number`);
        }
      }
      if (model.pricing.currency != null && typeof model.pricing.currency !== "string") {
        throw new Error(`models[${idx}].pricing.currency must be a string`);
      }
    }
  }

  if (cfg.access != null) {
    if (typeof cfg.access !== "object") {
      throw new Error("access must be an object");
    }
    if (cfg.access.pricingCatalog != null) {
      if (typeof cfg.access.pricingCatalog !== "object") {
        throw new Error("access.pricingCatalog must be an object");
      }
      for (const [pricingRef, entry] of Object.entries(cfg.access.pricingCatalog)) {
        compilePricingPolicy(entry, `access.pricingCatalog.${pricingRef}`);
        if (!entry || typeof entry !== "object") {
          throw new Error(`access.pricingCatalog.${pricingRef} must be an object`);
        }
        for (const key of ["inputPer1kTokens", "promptPer1kTokens", "outputPer1kTokens", "completionPer1kTokens", "cachedInputPer1kTokens", "cachedPromptPer1kTokens"]) {
          if (entry[key] != null && (typeof entry[key] !== "number" || entry[key] < 0)) {
            throw new Error(`access.pricingCatalog.${pricingRef}.${key} must be a non-negative number`);
          }
        }
        if (entry.currency != null && typeof entry.currency !== "string") {
          throw new Error(`access.pricingCatalog.${pricingRef}.currency must be a string`);
        }
      }
    }
  }

  const managedChannels = cfg.upstreams.some(up => up.channelId);
  for (const [idx, apiKey] of cfg.apiKeys.entries()) {
    for (const id of apiKey.allowedModels || []) {
      if (!modelIds.has(id) && (managedChannels || apiKey.modelAccessMode === "selected" || currentConfig?.models.some(model => model.id === id))) {
        throw new Error(`apiKeys[${idx}] (${apiKey.id}): allowedModels references unpublished model ${id}`);
      }
    }
    if (apiKey.id != null && typeof apiKey.id !== "string") {
      throw new Error(`apiKeys[${idx}].id must be a string`);
    }
    if (apiKey.key != null && typeof apiKey.key !== "string") {
      throw new Error(`apiKeys[${idx}].key must be a string`);
    }
    if (apiKey.status != null && !["active", "disabled"].includes(apiKey.status)) {
      throw new Error(`apiKeys[${idx}].status must be active or disabled`);
    }
    if (apiKey.allowedModels != null && (!Array.isArray(apiKey.allowedModels) || apiKey.allowedModels.some((value) => typeof value !== "string"))) {
      throw new Error(`apiKeys[${idx}].allowedModels must be an array of strings`);
    }
    if (apiKey.tags != null && (!Array.isArray(apiKey.tags) || apiKey.tags.some((value) => typeof value !== "string"))) {
      throw new Error(`apiKeys[${idx}].tags must be an array of strings`);
    }
    if (apiKey.rateLimit != null) {
      if (typeof apiKey.rateLimit !== "object") {
        throw new Error(`apiKeys[${idx}].rateLimit must be an object`);
      }
      for (const key of ["windowSeconds", "rpm", "tpm", "concurrency"]) {
        if (apiKey.rateLimit[key] != null && (!Number.isInteger(apiKey.rateLimit[key]) || apiKey.rateLimit[key] < 0)) {
          throw new Error(`apiKeys[${idx}].rateLimit.${key} must be a non-negative integer`);
        }
      }
    }
    if (apiKey.budget != null) {
      if (typeof apiKey.budget !== "object") {
        throw new Error(`apiKeys[${idx}].budget must be an object`);
      }
      if (apiKey.budget.limitAmount != null && (typeof apiKey.budget.limitAmount !== "number" || apiKey.budget.limitAmount < 0)) {
        throw new Error(`apiKeys[${idx}].budget.limitAmount must be a non-negative number`);
      }
      if (apiKey.budget.currency != null && typeof apiKey.budget.currency !== "string") {
        throw new Error(`apiKeys[${idx}].budget.currency must be a string`);
      }
      if (apiKey.budget.windowType != null && apiKey.budget.windowType !== "" && !["daily", "weekly", "monthly"].includes(apiKey.budget.windowType)) {
        throw new Error(`apiKeys[${idx}].budget.windowType must be daily, weekly, or monthly`);
      }
      if (apiKey.budget.softLimitRatio != null && (typeof apiKey.budget.softLimitRatio !== "number" || apiKey.budget.softLimitRatio < 0 || apiKey.budget.softLimitRatio > 1)) {
        throw new Error(`apiKeys[${idx}].budget.softLimitRatio must be between 0 and 1`);
      }
      if (apiKey.budget.hardLimitAction != null && !["block", "warn"].includes(apiKey.budget.hardLimitAction)) {
        throw new Error(`apiKeys[${idx}].budget.hardLimitAction must be block or warn`);
      }
    }
  }

  const upstreamNames = new Set();
  for (const [idx, upstream] of cfg.upstreams.entries()) {
    if (typeof upstream?.name !== "string" || !upstream.name.trim()) {
      throw new Error(`upstreams[${idx}].name is required`);
    }
    const upstreamName = upstream.name.trim();
    if (upstreamNames.has(upstreamName)) {
      throw new Error(`upstreams[${idx}].name duplicates upstream name "${upstreamName}"`);
    }
    upstreamNames.add(upstreamName);
    if (upstream.provider !== "github-copilot" && (String(upstream.provider || "").trim().toLowerCase() === "github-copilot"
      || isCopilotOrigin(upstream.baseUrl) || Object.values(upstream.routes || {}).some(route => {
        try { return isCopilotOrigin(new URL(route, upstream.baseUrl || "https://example.invalid")); } catch { return false; }
      }))) throw new Error(`upstreams[${idx}]: GitHub Copilot endpoints require an authorized github-copilot channel`);
    const hasBaseUrl = typeof upstream?.baseUrl === "string" && upstream.baseUrl.trim();
    const hasResourceName = typeof upstream?.resourceName === "string" && upstream.resourceName.trim();
    if (!hasBaseUrl && !hasResourceName) {
      throw new Error(`upstreams[${idx}].baseUrl or upstreams[${idx}].resourceName is required`);
    }
    if (hasBaseUrl) {
      let parsed;
      try {
        parsed = new URL(upstream.baseUrl);
      } catch {
        throw new Error(`upstreams[${idx}].baseUrl must be a valid URL`);
      }
      if (!/^https?:$/.test(parsed.protocol)) {
        throw new Error(`upstreams[${idx}].baseUrl must be http(s)`);
      }
    }
    if (upstream.resourceName != null && typeof upstream.resourceName !== "string") {
      throw new Error(`upstreams[${idx}].resourceName must be a string`);
    }
    if (upstream.auth != null) {
      if (typeof upstream.auth !== "object" || Array.isArray(upstream.auth)) {
        throw new Error(`upstreams[${idx}].auth must be an object`);
      }
      const upstreamAuthMode = typeof upstream.auth.mode === "string" ? upstream.auth.mode.trim() : "";
      if (upstream.auth.mode != null && typeof upstream.auth.mode !== "string") {
        throw new Error(`upstreams[${idx}].auth.mode must be a string`);
      }
      if (upstreamAuthMode && !["managedIdentity", "apiKey", "githubCopilot"].includes(upstreamAuthMode)) {
        throw new Error(`upstreams[${idx}].auth.mode must be managedIdentity, apiKey or githubCopilot`);
      }
      if (upstream.auth.apiKey != null && typeof upstream.auth.apiKey !== "string") {
        throw new Error(`upstreams[${idx}].auth.apiKey must be a string`);
      }
      if (upstreamAuthMode === "apiKey" && !upstream.auth.apiKey?.trim()) {
        throw new Error(`upstreams[${idx}].auth.apiKey is required when auth.mode is apiKey`);
      }
      if (upstreamAuthMode === "managedIdentity" && !cfg.auth.scope?.trim()) {
        throw new Error(`auth.scope is required when upstreams[${idx}].auth.mode is managedIdentity`);
      }
    }
    if (upstream.capabilities != null && (!Array.isArray(upstream.capabilities) || upstream.capabilities.some((value) => typeof value !== "string"))) {
      throw new Error(`upstreams[${idx}].capabilities must be an array of strings`);
    }
    if (upstream.requestPolicy != null) {
      if (typeof upstream.requestPolicy !== "object" || Array.isArray(upstream.requestPolicy)) {
        throw new Error(`upstreams[${idx}].requestPolicy must be an object`);
      }
      for (const field of ["allowedParams", "blockedParams"]) {
        if (upstream.requestPolicy[field] != null && (!Array.isArray(upstream.requestPolicy[field]) || upstream.requestPolicy[field].some((value) => typeof value !== "string"))) {
          throw new Error(`upstreams[${idx}].requestPolicy.${field} must be an array of strings`);
        }
      }
      if (upstream.requestPolicy.dropUnsupportedParams != null && typeof upstream.requestPolicy.dropUnsupportedParams !== "boolean") {
        throw new Error(`upstreams[${idx}].requestPolicy.dropUnsupportedParams must be a boolean`);
      }
    }
    if (upstream.errorPolicy != null) {
      if (typeof upstream.errorPolicy !== "object" || Array.isArray(upstream.errorPolicy)) {
        throw new Error(`upstreams[${idx}].errorPolicy must be an object`);
      }
      if (upstream.errorPolicy.nativePassthrough != null && typeof upstream.errorPolicy.nativePassthrough !== "boolean") {
        throw new Error(`upstreams[${idx}].errorPolicy.nativePassthrough must be a boolean`);
      }
    }
    if (upstream.routes != null) {
      if (typeof upstream.routes !== "object" || Array.isArray(upstream.routes)) {
        throw new Error(`upstreams[${idx}].routes must be an object`);
      }
      for (const [routeKey, routeTarget] of Object.entries(upstream.routes)) {
        if (typeof routeTarget !== "string") {
          throw new Error(`upstreams[${idx}].routes[${routeKey}] must be a string`);
        }
      }
    }
  }
  const modelCatalogSnapshot = compileModelCatalog(cfg, library.definitions, library.archived);
  for (const descriptor of modelCatalogSnapshot.descriptors) {
    const model = descriptor.model;
    const previous = currentConfig?.models.find(entry => entry.id === model.id);
    if (!model.selectedBinding && !previous?.selectedBinding) continue;
    if (previous && (previous.canonicalModelId || findPricingDefinitionForModel(previous)?.id) !== descriptor.catalogId) {
      throw new Error(`model ${model.id}: publish a new public ID to change its canonicalModelId`);
    }
    if (model.selectedBinding && descriptor.catalogId !== model.canonicalModelId) throw new Error(`model ${model.id}: Catalog binding does not match canonicalModelId`);
    if (model.selectedBinding && cfg.upstreams.find(up => up.channelId === model.selectedBinding.channelId)?.status === "disabled"
      && !sameBinding(previous?.selectedBinding, model.selectedBinding) && currentConfig) {
      throw new Error(`model ${model.id}: cannot switch to a disabled channel`);
    }
  }
  if (cfg.media?.generation?.defaultModel && managedChannels && !modelIds.has(cfg.media.generation.defaultModel)) {
    throw new Error("media.generation.defaultModel must reference an exposed model");
  }
  const bindingIssues = getConfiguredModelBindingIssues(cfg, modelCatalogSnapshot);
  if (bindingIssues.length) {
    const preview = bindingIssues.slice(0, 3).map((issue) => issue.message).join("; ");
    throw new Error(preview);
  }
  return { config: cfg, modelCatalogSnapshot };
}

export function getConfigPath() {
  return getPersistenceSummary(currentConfig).configPath;
}

async function installPreparedConfig(prepared) {
  const { config, modelCatalogSnapshot, refreshLocalBuffer } = prepared;
  validateRuntimeStoreTransition(config);
  await copilotRuntime.activateChanges(config);
  setRuntimeStoreConfig(config, { refreshLocalBuffer });
  if (prepared.library) installPricingLibrary(prepared.library);
  installModelCatalogSnapshot(modelCatalogSnapshot);
  copilotRuntime.apply(config);
  currentConfig = config;
  currentDistributionProfile = resolveDistributionProfile(config);
  appliedRevision = getPersistedConfigRevision();
  registerInferenceRevision(config, appliedRevision, prepared.historyId, modelCatalogSnapshot.descriptors);
  pendingApplication = null;
}

async function prepareApplication(config, modelCatalogSnapshot, library, refreshLocalBuffer, deferApplication, historyId = null) {
  setPersistenceConfig(config);
  pendingApplication = { config, modelCatalogSnapshot, library, refreshLocalBuffer, historyId };
  if (!deferApplication) await installPreparedConfig(pendingApplication);
}

export function getConfigForApplication() {
  return pendingApplication?.config || getConfig();
}

export function applyPreparedProxyConfig(configure) {
  return withModelCatalogUpdateLock(async () => {
    const prepared = pendingApplication;
    if (!prepared) return configure(getConfig());
    // A card sync may have completed while a failed stage was awaiting retry.
    if (prepared.modelCatalogSnapshot.generation !== getModelCatalogRuntimeInfo().generation + 1) {
      const snapshot = compileModelCatalog(prepared.config);
      const issues = getConfiguredModelBindingIssues(prepared.config, snapshot);
      if (issues.length) throw new Error(issues[0].message);
      prepared.modelCatalogSnapshot = snapshot;
      prepared.library = null;
    }
    try {
      configure(prepared.config);
      await installPreparedConfig(prepared);
    } catch (error) {
      configure(getConfig());
      throw error;
    }
  });
}

async function loadConfig({ discardPending = false, deferApplication = false } = {}) {
  let prepared;
  const library = preparePricingLibrary();
  await readPersistedConfigText({
    discardPending,
    async validate(rawText) {
      const raw = JSON.parse(rawText);
      validateRawBooleanFlags(raw);
      const optimized = optimizeV2Config(raw);
      const normalizedPersistedConfig = normalizeConfig(optimized.config, { applyEnvironment: false, library });
      const validated = validateConfig(
        applyDistributionProfile(applyConfigEnvironmentOverrides(cloneConfig(normalizedPersistedConfig))), library
      );
      validateRuntimeStoreTransition(validated.config);
      if (await copilotRuntime.restore(validated.config, !currentConfig)) {
        validated.modelCatalogSnapshot = compileModelCatalog(validated.config, library.definitions, library.archived);
      }
      prepared = { raw, optimized, normalizedPersistedConfig, ...validated };
    }
  });
  const { raw, optimized, normalizedPersistedConfig, config: cfg, modelCatalogSnapshot } = prepared;
  if (optimized.upgraded) {
    await writePersistedConfigText(JSON.stringify(normalizedPersistedConfig, null, 2), cfg);
  }
  persistedConfig = normalizedPersistedConfig;
  configDeprecations = collectConfigDeprecations(raw);
  configCleanupRequired = configDeprecations.length > 0 && !optimized.upgraded;
  await prepareApplication(cfg, modelCatalogSnapshot, library, true, deferApplication);
  return cfg;
}

export function getConfig() {
  if (!currentConfig) {
    throw new Error("Configuration not loaded yet");
  }
  return currentConfig;
}

export function getPersistedConfig() {
  if (!persistedConfig) {
    throw new Error("Configuration not loaded yet");
  }
  return cloneConfig(persistedConfig);
}

export function getPersistedConfigRevision() {
  if (!persistedConfig) {
    throw new Error("Configuration not loaded yet");
  }
  return configurationRevision(persistedConfig);
}

export function getEditableConfig() {
  return { ...getConfigForApplication(), models: persistedConfig.models };
}

export function prepareConfigPreview(nextConfig, { resolveBindings = true } = {}) {
  const normalized = preserveDistributionManagedFields(
    preserveEnvironmentManagedFields(
      normalizeConfig(nextConfig, { applyEnvironment: false }),
      persistedConfig
    ),
    persistedConfig
  );
  const preview = applyDistributionProfile(applyConfigEnvironmentOverrides(cloneConfig(normalized)));
  return resolveBindings ? resolveConfiguredChannels(preview) : preview;
}

export function saveConfig(nextConfig, options = {}) {
  return withModelCatalogUpdateLock(() => saveConfigInternal(nextConfig, options));
}

async function saveConfigInternal(nextConfig, { expectedRevision, actor, action, restoredFrom, deferApplication = false } = {}) {
    if (expectedRevision && expectedRevision !== getPersistedConfigRevision()) {
      throw Object.assign(new Error("Configuration changed since it was loaded. Reload the latest version before saving."), {
        code: "CONFIG_REVISION_CONFLICT",
        status: 409
      });
    }
    if (action !== "rollback" && Array.isArray(nextConfig?.apiKeys)) {
      nextConfig = { ...nextConfig, apiKeys: nextConfig.apiKeys.map(key => {
        if (key?.modelAccessMode !== undefined) return key;
        const previous = persistedConfig?.apiKeys.find(item => key?.id ? item.id === key.id : item.key === key?.key);
        if (previous?.modelAccessMode) return { ...key, modelAccessMode: previous.modelAccessMode };
        return previous ? key : { ...key, modelAccessMode: "selected" };
      }) };
    }
    const library = preparePricingLibrary();
    const normalized = preserveDistributionManagedFields(
      preserveEnvironmentManagedFields(
        normalizeConfig(nextConfig, { applyEnvironment: false, library }),
        persistedConfig
      ),
      persistedConfig
    );
    const { config: validated, modelCatalogSnapshot } = validateConfig(
      applyDistributionProfile(applyConfigEnvironmentOverrides(cloneConfig(normalized))), library
    );
    validateRuntimeStoreTransition(validated);
    await copilotRuntime.prepare(validated, persistedConfig, { rollback: action === "rollback" });
    for (const up of validated.upstreams.filter(up => up.provider === "github-copilot")) {
      normalized.upstreams.find(item => item.channelId === up.channelId).copilot.approval = up.copilot.approval;
    }
    await writePersistedConfigText(JSON.stringify(normalized, null, 2), validated, { actor, action, restoredFrom });
    persistedConfig = normalized;
    configDeprecations = collectConfigDeprecations(nextConfig);
    configCleanupRequired = false;
    await prepareApplication(validated, modelCatalogSnapshot, library, false, deferApplication, getPersistenceSummary(validated).historyEntryId);
    return validated;
}

export function rollbackConfig(historyId, options = {}) {
  return withModelCatalogUpdateLock(async () => {
    const entry = (await readConfigHistory()).find(item => item.id === historyId);
    if (!entry) {
      throw Object.assign(new Error("Configuration history entry was not found or has expired."), {
        status: 404, code: "CONFIG_HISTORY_NOT_FOUND"
      });
    }
    const restored = restoreHistorySecrets(entry.config, persistedConfig);
    restored.persistence = cloneConfig(persistedConfig.persistence);
    return saveConfigInternal(restored, { ...options, action: "rollback", restoredFrom: historyId });
  });
}

export async function reloadConfig({ discardPendingDatabaseSync: discardPending = false, expectedRevision, deferApplication = false } = {}) {
  return withModelCatalogUpdateLock(async () => {
    if (discardPending && (!expectedRevision || expectedRevision !== getPersistedConfigRevision())) {
      throw Object.assign(new Error("Reload the current configuration before discarding pending changes."), {
        status: expectedRevision ? 409 : 428,
        code: expectedRevision ? "CONFIG_REVISION_CONFLICT" : "CONFIG_REVISION_REQUIRED"
      });
    }
    if (expectedRevision && expectedRevision !== getPersistedConfigRevision()) {
      throw Object.assign(new Error("Configuration changed since the supplied revision."), {
        status: 409, code: "CONFIG_REVISION_CONFLICT"
      });
    }
    return loadConfig({ discardPending, deferApplication });
  });
}

export function getConfigRuntimeInfo() {
  return {
    configuration: { deprecatedFlags: cloneConfig(configDeprecations), cleanupRequired: configCleanupRequired, appliedRevision,
      fieldMetadata: getConfigFieldMetadata(currentConfig) },
    distribution: {
      profile: resolveDistributionProfile(currentConfig),
      capabilities: getDistributionCapabilities(currentConfig)
    },
    modelCatalog: getModelCatalogRuntimeInfo(),
    persistence: getPersistenceSummary(currentConfig),
    logging: getLogRuntimeInfo(currentConfig),
    runtimeStore: getRuntimeStoreInfo(currentConfig)
  };
}

export function getConfigFieldMetadata(config) {
  const fields = {};
  const sourceName = (...names) => names.find(name => typeof name === "string" && name && getEnvironmentValue(name)) || "";
  const assign = (paths, name) => {
    if (name) for (const path of paths) fields[path] = { source: "environment", variable: name, readOnly: true, restartRequired: true };
  };
  const booleanSource = (...names) => getEnvironmentBoolean(...names) === null ? "" : sourceName(...names);
  const password = sourceName("AOAI_PROXY_ADMIN_PASSWORD", "ADMIN_PASSWORD", config?.admin?.auth?.passwordRef);
  const domain = sourceName("AOAI_PROXY_CADDY_DOMAIN", "CADDY_DOMAIN");
  assign(["distribution.profile"], sourceName("AOAI_PROXY_PROFILE"));
  assign(["admin.auth.username", "server.adminAuth.username"], sourceName("AOAI_PROXY_ADMIN_USERNAME", "ADMIN_USERNAME"));
  assign(["admin.auth.password", "server.adminAuth.password"], password);
  assign(["admin.auth.enabled", "server.adminAuth.enabled"], booleanSource("AOAI_PROXY_ADMIN_AUTH_ENABLED", "ADMIN_AUTH_ENABLED") || password);
  assign(["auth.apiKey"], sourceName("AOAI_PROXY_UPSTREAM_API_KEY", "UPSTREAM_API_KEY"));
  const defaultIndex = config?.apiKeys?.findIndex(key => key.id === "default") ?? -1;
  if (defaultIndex >= 0) assign([`apiKeys.${defaultIndex}.key`, `apiKeys.${defaultIndex}.status`], sourceName("AOAI_PROXY_API_KEY", "PROXY_API_KEY"));
  assign(["server.caddy.domain"], domain);
  assign(["server.caddy.email"], sourceName("AOAI_PROXY_CADDY_EMAIL", "CADDY_EMAIL"));
  assign(["server.caddy.enabled"], booleanSource("AOAI_PROXY_CADDY_ENABLED", "CADDY_ENABLED") || domain);
  assign(["server.trustProxy"], booleanSource("AOAI_PROXY_TRUST_PROXY", "TRUST_PROXY"));
  for (const path of ["server.host", "server.port"]) fields[path] = { source: "configuration", restartRequired: true };
  if (resolveDistributionProfile(config) === "minimum") {
    for (const path of ["observability.logAnalytics", "observability.runtimeStore", "access.budgets"]) {
      fields[path] = { source: "profile", profile: "minimum", readOnly: true };
    }
  }
  return fields;
}
