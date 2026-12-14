import crypto from "node:crypto";
import { listArchivedPricingDefinitions, listPricingDefinitions, normalizeModelTokenLimits } from "./pricing-library.js";
import { createPricingContext } from "./pricing-policy.js";
import { getModelCardOutputTokenParameter } from "./model-card.js";

const TEXT_PROTOCOLS = new Set(["chat/completions", "responses", "messages"]);
const DEFAULT_PROTOCOL_PROFILES = Object.freeze({
  "chat/completions": Object.freeze({
    reasoning: Object.freeze({
      parameter: "reasoning_effort",
      levels: Object.freeze(["low", "medium", "high"]),
      default: "medium",
      aliases: Object.freeze({}),
      validation: "passthrough"
    })
  }),
  responses: Object.freeze({
    reasoning: Object.freeze({
      parameter: "reasoning.effort",
      levels: Object.freeze(["low", "medium", "high"]),
      default: "medium",
      aliases: Object.freeze({}),
      validation: "passthrough"
    })
  }),
  messages: Object.freeze({
    reasoning: Object.freeze({
      parameter: "output_config.effort",
      levels: Object.freeze([]),
      default: "",
      aliases: Object.freeze({}),
      validation: "passthrough"
    }),
    thinking: Object.freeze({
      parameter: "thinking.type",
      types: Object.freeze([]),
      default: "adaptive",
      validation: "passthrough"
    })
  })
});

let installedSnapshot = null;
let catalogGeneration = 0;
let catalogUpdateQueue = Promise.resolve();
let previewCache = null;

export function withModelCatalogUpdateLock(operation) {
  if (typeof operation !== "function") {
    throw new Error("Model Catalog update lock requires an operation");
  }
  const result = catalogUpdateQueue.then(operation);
  catalogUpdateQueue = result.catch(() => {});
  return result;
}

function normalizeKey(value) {
  return String(value || "").trim().toLowerCase();
}

function normalizeRouteIdentifier(value) {
  const normalized = normalizeKey(value);
  return /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/.test(normalized)
    ? normalized
    : "";
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function freezeJson(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeJson(child);
  return Object.freeze(value);
}

function digestDefinitions(definitions) {
  const canonical = [...definitions]
    .sort((left, right) => normalizeKey(left.id).localeCompare(normalizeKey(right.id)))
    .map((definition) => cloneJson(definition));
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function rememberUnique(index, key, value, label) {
  const normalized = normalizeKey(key);
  if (!normalized) return;
  const existing = index.get(normalized);
  if (existing && existing !== value) {
    throw new Error(`Model Catalog ${label} collision for ${key}`);
  }
  index.set(normalized, value);
}

function indexDefinitions(definitions) {
  const byId = new Map();
  const byAlias = new Map();
  for (const definition of definitions) {
    rememberUnique(byId, definition.id, definition, "ID");
    for (const alias of definition.aliases || []) rememberUnique(byAlias, alias, definition, "alias");
    for (const alias of [
      definition.proxyTemplate?.id,
      definition.proxyTemplate?.targetModel,
      definition.proxyTemplate?.pricingRef
    ]) {
      rememberUnique(byAlias, alias, definition, "template alias");
    }
  }
  return { byId, byAlias };
}

function findDefinition(model, indexes) {
  if (model?.selectedBinding) return indexes.byId.get(normalizeKey(model.canonicalModelId)) || null;
  for (const candidate of [model?.pricingRef, model?.id, model?.targetModel]) {
    const key = normalizeKey(candidate);
    if (!key) continue;
    const definition = indexes.byId.get(key) || indexes.byAlias.get(key);
    if (definition) return definition;
  }
  return null;
}

function resolveInterfaces(model, definition) {
  const hostingMode = normalizeKey(model?.hostingMode || definition?.defaultHostingMode);
  const hostedInterfaces = hostingMode
    ? definition?.interfacesByHostingMode?.[hostingMode]
    : null;
  const interfaces = Array.isArray(hostedInterfaces) && hostedInterfaces.length > 0
    ? hostedInterfaces
    : definition?.interfaces;
  return [...new Set((Array.isArray(interfaces) ? interfaces : []).map(normalizeKey).filter(Boolean))];
}

function resolveRouteTargets(definition, interfaces) {
  const targets = new Set(interfaces);
  for (const target of Object.values(definition?.proxyTemplate?.routes || {})) {
    const normalized = normalizeRouteIdentifier(target);
    if (normalized) targets.add(normalized);
  }
  if (targets.has("mai-image")) targets.add("openai-image");
  return [...targets].sort();
}

export function getDescriptorRouteTargets(descriptor) {
  if (Array.isArray(descriptor?.routeTargets)) return descriptor.routeTargets;
  return Object.freeze(resolveRouteTargets(descriptor?.definition, descriptor?.interfaces || []));
}

function collectRouteInterfaces(definitions) {
  const interfaces = new Set();
  for (const definition of definitions) {
    for (const interfaceName of definition?.interfaces || []) {
      const normalized = normalizeKey(interfaceName);
      if (normalized) interfaces.add(normalized);
    }
    for (const hostedInterfaces of Object.values(definition?.interfacesByHostingMode || {})) {
      for (const interfaceName of Array.isArray(hostedInterfaces) ? hostedInterfaces : []) {
        const normalized = normalizeKey(interfaceName);
        if (normalized) interfaces.add(normalized);
      }
    }
    for (const routeKey of Object.keys(definition?.proxyTemplate?.routes || {})) {
      const normalized = normalizeRouteIdentifier(routeKey);
      if (normalized && normalized !== "*") interfaces.add(normalized);
    }
  }
  return Object.freeze([...interfaces].sort());
}

function resolveDefaultInterface(definition, interfaces) {
  const configured = normalizeKey(definition?.defaultInterface);
  if (configured && interfaces.includes(configured)) return configured;
  if (interfaces.length === 1) return interfaces[0];
  if (interfaces.includes("responses")) return "responses";
  if (interfaces.includes("messages")) return "messages";
  return interfaces[0] || "";
}

function validateProxyAdapters(definition, interfaces = definition?.interfaces || []) {
  const adapters = definition?.proxyAdapters ?? {};
  if (typeof adapters !== "object" || Array.isArray(adapters)) throw new Error("Model Catalog proxyAdapters must be an object");
  const targets = { "azure-speech-transcribe": "audio/transcriptions", "azure-speech-synthesize": "audio/speech" };
  for (const [protocol, adapter] of Object.entries(adapters)) {
    if (protocol !== "responses" || !Object.hasOwn(targets, adapter) || !interfaces.includes(targets[adapter])) {
      throw new Error("Model Catalog proxyAdapters requires a registered adapter and its native interface");
    }
  }
  return adapters;
}

function compileDescriptor(model, definition, upstream, knownRouteInterfaces) {
  const copilot = upstream?.provider === "github-copilot";
  const interfaces = copilot ? [...new Set(Object.values(model.routes || {}))] : resolveInterfaces(model, definition);
  const routeTargets = copilot ? interfaces : resolveRouteTargets(definition, interfaces);
  const tokenLimits = freezeJson(normalizeModelTokenLimits(definition));
  const capabilities = definition?.capabilities?.length
    ? definition.capabilities
    : (Array.isArray(model?.capabilities) ? model.capabilities : []);
  const protocolProfiles = freezeJson(cloneJson(definition?.protocolProfiles || {}));
  for (const [protocol, profile] of Object.entries(protocolProfiles)) {
    getModelCardOutputTokenParameter(profile?.request, protocol);
  }
  return Object.freeze({
    publicId: String(model.id),
    targetModel: String(model.targetModel || model.id),
    pricingRef: String(model.pricingRef || definition?.id || ""),
    catalogId: String(definition?.id || ""),
    catalogMatched: !!definition,
    provider: copilot ? upstream.provider : String(definition?.provider || upstream?.provider || ""),
    hostingMode: copilot ? "" : normalizeKey(model.hostingMode || definition?.defaultHostingMode),
    interfaces: Object.freeze(interfaces),
    inputModalities: Object.freeze([...new Set(
      (Array.isArray(definition?.inputModalities) ? definition.inputModalities : []).map(normalizeKey).filter(Boolean)
    )]),
    proxyAdapters: copilot ? Object.freeze({}) : freezeJson(cloneJson(validateProxyAdapters(definition, interfaces))),
    knownRouteInterfaces,
    routeTargets: Object.freeze(routeTargets),
    defaultInterface: resolveDefaultInterface(definition, interfaces),
    capabilities: Object.freeze([...new Set(capabilities.map(normalizeKey).filter(Boolean))]),
    capabilitySource: definition?.capabilities?.length ? "catalog" : capabilities.length ? "model-config" : "none",
    tokenLimits,
    protocolProfiles,
    definition: definition || null,
    model
  });
}

export function getDefaultProtocolProfile(protocol) {
  return DEFAULT_PROTOCOL_PROFILES[normalizeKey(protocol)] || null;
}

export function getDescriptorProtocolProfile(descriptor, protocol) {
  const protocolKey = normalizeKey(protocol);
  const hostingMode = normalizeKey(descriptor?.hostingMode);
  const provider = normalizeKey(descriptor?.provider);
  const profiles = descriptor?.protocolProfiles || {};
  return profiles[`${hostingMode}:${protocolKey}`]
    || profiles[`${provider}:${protocolKey}`]
    || profiles[protocolKey]
    || getDefaultProtocolProfile(protocolKey);
}

export function compileModelCatalog(config, definitions = listPricingDefinitions(), archived = listArchivedPricingDefinitions()) {
  const normalizedDefinitions = Array.isArray(definitions)
    ? definitions.map((definition) => freezeJson(cloneJson(definition)))
    : [];
  const indexes = indexDefinitions(normalizedDefinitions);
  const archivedDefinitions = archived.map((definition) => freezeJson(cloneJson(definition)));
  const archivedIndexes = indexDefinitions(archivedDefinitions);
  for (const up of config?.upstreams || []) {
    for (const row of up.modelMappings || []) {
      if ((indexes.byId.get(normalizeKey(row.canonicalModelId)) || archivedIndexes.byId.get(normalizeKey(row.canonicalModelId)))?.id !== row.canonicalModelId) {
        throw new Error(`Channel ${up.name}: missing Model Catalog ID ${row.canonicalModelId}`);
      }
    }
  }
  const pricingContext = createPricingContext(config, [...normalizedDefinitions, ...archivedDefinitions]);
  for (const definition of normalizedDefinitions) validateProxyAdapters(definition);
  const upstreamsByName = new Map(
    (config?.upstreams || []).filter((upstream) => upstream?.name).map((upstream) => [upstream.name, upstream])
  );
  const modelsByPublicId = new Map();
  const modelsByAlias = new Map();
  const ambiguousAliases = new Set();
  const descriptors = [];
  const routeInterfaces = collectRouteInterfaces(normalizedDefinitions);

  for (const model of config?.models || []) {
    if (!model?.id) continue;
    const definition = findDefinition(model, indexes) || findDefinition(model, archivedIndexes);
    const descriptor = compileDescriptor(model, definition, upstreamsByName.get(model.upstream), routeInterfaces);
    rememberUnique(modelsByPublicId, model.id, descriptor, "configured model ID");
    for (const alias of definition?.aliases || []) {
      const key = normalizeKey(alias);
      if (modelsByAlias.has(key)) {
        modelsByAlias.delete(key);
        ambiguousAliases.add(key);
      } else if (!ambiguousAliases.has(key)) modelsByAlias.set(key, descriptor);
    }
    descriptors.push(descriptor);
  }

  return Object.freeze({
    generation: catalogGeneration + 1,
    compiledAt: new Date().toISOString(),
    sourceDigest: digestDefinitions(normalizedDefinitions),
    definitionCount: normalizedDefinitions.length,
    modelCount: descriptors.length,
    routeInterfaces,
    pricingContext,
    modelsByPublicId,
    modelsByAlias,
    descriptors: Object.freeze(descriptors)
  });
}

export function compileModelCatalogPreview(config, definitions = listPricingDefinitions()) {
  const signature = crypto.createHash("sha256").update(JSON.stringify([
    catalogGeneration,
    config?.models,
    config?.upstreams,
    config?.access?.pricingCatalog,
    definitions,
    listArchivedPricingDefinitions()
  ])).digest("hex");
  if (previewCache?.signature === signature) return previewCache.snapshot;
  const snapshot = compileModelCatalog(config, definitions);
  previewCache = { signature, snapshot };
  return snapshot;
}

export function installModelCatalogSnapshot(snapshot) {
  if (!snapshot || !(snapshot.modelsByPublicId instanceof Map)) {
    throw new Error("Invalid Model Catalog snapshot");
  }

  installedSnapshot = snapshot;
  catalogGeneration = snapshot.generation;
  return snapshot;
}

export function getModelCatalogPricingContext() {
  return installedSnapshot?.pricingContext || null;
}

export function refreshModelCatalog(config, definitions) {
  return installModelCatalogSnapshot(compileModelCatalog(config, definitions));
}

export function createModelCatalogSyncTransaction(getConfig, getBindingIssues) {
  if (typeof getConfig !== "function") {
    throw new Error("Model Catalog sync requires a config provider");
  }
  if (typeof getBindingIssues !== "function") {
    throw new Error("Model Catalog sync requires a binding validator");
  }
  const compileCandidate = (definitions, archived) => {
    const config = getConfig();
    const snapshot = compileModelCatalog(config, definitions, archived);
    const bindingIssues = getBindingIssues(config, snapshot);
    if (bindingIssues.length) {
      throw new Error(bindingIssues.slice(0, 3).map((issue) => issue.message).join("; "));
    }
    return snapshot;
  };
  return {
    runExclusive(operation) {
      return withModelCatalogUpdateLock(operation);
    },
    prepare(definitions) {
      compileCandidate(definitions);
      return definitions;
    },
    commit(definitions, archived) {
      return installModelCatalogSnapshot(compileCandidate(definitions, archived));
    }
  };
}

export function resolveModelDescriptor(modelOrId, snapshot = installedSnapshot) {
  if (!snapshot) return null;
  const candidates = typeof modelOrId === "string"
    ? [modelOrId]
    : [modelOrId?.id, modelOrId?.pricingRef, modelOrId?.targetModel];
  for (const candidate of candidates) {
    const key = normalizeKey(candidate);
    if (!key) continue;
    const descriptor = snapshot.modelsByPublicId.get(key) || snapshot.modelsByAlias.get(key);
    if (descriptor) return descriptor;
  }
  return null;
}

export function getModelCapabilityView(config, snapshot = installedSnapshot) {
  if (!snapshot) throw new Error("Model Catalog snapshot is not ready");
  const models = snapshot.descriptors.map(descriptor => {
    const chatTokenParameter = getDescriptorProtocolProfile(descriptor, "chat/completions")?.request?.outputTokenParameter;
    const configuredCapabilities = [...new Set(
      (Array.isArray(descriptor.model.capabilities) ? descriptor.model.capabilities : []).map(normalizeKey).filter(Boolean)
    )];
    return {
      modelId: descriptor.publicId,
      canonicalModelId: descriptor.catalogId,
      upstream: descriptor.model.upstream || "",
      capabilities: descriptor.capabilities,
      source: descriptor.capabilitySource,
      chatTokenParameter: descriptor.interfaces.includes("chat/completions")
        ? { parameter: chatTokenParameter || null, source: chatTokenParameter ? "profile" : "legacy" }
        : null,
      configuredCapabilities,
      configurationMismatch: descriptor.capabilitySource === "catalog" && configuredCapabilities.length > 0 && (
        configuredCapabilities.length !== descriptor.capabilities.length
        || configuredCapabilities.some(capability => !descriptor.capabilities.includes(capability))
      )
    };
  });
  return {
    sourceDigest: snapshot.sourceDigest,
    models,
    upstreams: (config?.upstreams || []).map(upstream => ({
      name: upstream.name,
      capabilities: [...new Set(models.filter(model => model.upstream === upstream.name).flatMap(model => model.capabilities))]
    }))
  };
}

export function getModelCatalogRuntimeInfo(snapshot = installedSnapshot) {
  if (!snapshot) return { ready: false, generation: 0, definitionCount: 0, modelCount: 0, sourceDigest: "" };
  return {
    ready: true,
    generation: snapshot.generation,
    compiledAt: snapshot.compiledAt,
    definitionCount: snapshot.definitionCount,
    modelCount: snapshot.modelCount,
    sourceDigest: snapshot.sourceDigest
  };
}

export function isTextProtocol(protocol) {
  return TEXT_PROTOCOLS.has(normalizeKey(protocol));
}