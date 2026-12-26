import assert from "node:assert/strict";
import test from "node:test";
import {
  compileModelCatalog,
  compileModelCatalogPreview,
  createModelCatalogSyncTransaction,
  getDefaultProtocolProfile,
  getDescriptorProtocolProfile,
  getModelCapabilityView,
  installModelCatalogSnapshot,
  resolveModelDescriptor
} from "../src/model-catalog.js";
import { getConfiguredModelBindingIssues, getHarnessClientEligibility, getHarnessModelEligibility, validateConfiguredModels } from "../src/model-validation.js";
import { recordGovernanceUsage } from "../src/governance.js";
import { listArchivedPricingDefinitions, listPricingDefinitions } from "../src/pricing-library.js";
import { prepareImageGenerationRequest } from "../src/proxy/image-adapter.js";
import { resolveEffectiveRouteKey, resolveRoutePlan } from "../src/proxy/routing.js";
import { chatToResponsesRequest, responsesToMessagesRequest } from "../src/proxy/shim.js";
import { buildModelFromPricingTemplate, buildUpstreamFromPricingTemplate, upsertPricingCatalogEntry } from "../admin-ui/src/utils.js";
import { getConfiguredPricingEntry, getModelCardPricing } from "../src/model-card.js";
import { resolveRealtimeBinding } from "../src/proxy/realtime-policy.js";
import { calculateTokenCost, compilePricingPolicy } from "../src/token-pricing.js";

const config = {
  upstreams: [{
    name: "azure",
    provider: "azure-openai",
    baseUrl: "https://example.openai.azure.com/",
    routes: {
      "chat/completions": "/openai/v1/chat/completions",
      responses: "/openai/v1/responses"
    }
  }],
  models: [
    { id: "public-gpt", targetModel: "gpt-special", pricingRef: "gpt-special", upstream: "azure" },
    { id: "unknown-model", targetModel: "unknown-deployment", upstream: "azure" }
  ]
};

const definitions = [{
  id: "gpt-special",
  aliases: ["gpt-special-alias"],
  provider: "azure-openai",
  interfaces: ["chat/completions", "responses"],
  defaultInterface: "responses",
  contextWindow: 1050000,
  maxInputTokens: 922000,
  maxOutputTokens: 128000,
  capabilities: ["reasoning", "vision"],
  protocolProfiles: {
    responses: {
      reasoning: {
        parameter: "reasoning.effort",
        levels: ["low", "medium", "high", "xhigh"],
        default: "high",
        aliases: { max: "xhigh" },
        validation: "passthrough"
      }
    }
  },
  proxyTemplate: {}
}];

const perMillionToPerThousandPairs = [
  ["inputPer1mTokens", "inputPer1kTokens"],
  ["cachedInputPer1mTokens", "cachedInputPer1kTokens"],
  ["outputPer1mTokens", "outputPer1kTokens"]
];

function assertPricingConversions(value, fileName, path = "pricing") {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  for (const [perMillionKey, perThousandKey] of perMillionToPerThousandPairs) {
    if (value[perMillionKey] == null || value[perThousandKey] == null) continue;
    assert.ok(
      Math.abs(value[perThousandKey] - value[perMillionKey] / 1000) < 1e-12,
      `${fileName}: ${path}.${perThousandKey} must equal ${path}.${perMillionKey} / 1000`
    );
  }
  for (const [key, child] of Object.entries(value)) {
    assertPricingConversions(child, fileName, `${path}.${key}`);
  }
}

test("bundled Model Catalog definitions satisfy metadata and protocol contracts", () => {
  const bundledDefinitions = listPricingDefinitions();
  const ids = new Set();

  assert.ok(bundledDefinitions.length > 0);
  for (const definition of bundledDefinitions) {
    assert.ok(definition.id, `${definition.fileName}: id is required`);
    assert.ok(!ids.has(definition.id.toLowerCase()), `${definition.fileName}: duplicate id ${definition.id}`);
    ids.add(definition.id.toLowerCase());
    assert.ok(definition.displayName, `${definition.fileName}: displayName is required`);
    assert.ok(definition.provider, `${definition.fileName}: provider is required`);
    assert.ok(definition.family, `${definition.fileName}: family is required`);
    assert.ok(definition.interfaces.length > 0, `${definition.fileName}: interfaces are required`);
    assert.ok(definition.inputModalities.length > 0, `${definition.fileName}: inputModalities are required`);
    assert.ok(definition.outputModalities.length > 0, `${definition.fileName}: outputModalities are required`);
    assert.ok(definition.capabilities.length > 0, `${definition.fileName}: capabilities are required`);
    assert.ok(definition.sources.capabilities, `${definition.fileName}: sources.capabilities is required`);
    assert.ok(definition.sources.pricing, `${definition.fileName}: sources.pricing is required`);
    assertPricingConversions(definition.pricing, definition.fileName);
    for (const field of ["contextWindow", "maxInputTokens", "maxOutputTokens"]) {
      if (definition[field] != null) {
        assert.ok(
          Number.isSafeInteger(definition[field]) && definition[field] > 0,
          `${definition.fileName}: ${field} must be a positive safe integer`
        );
      }
    }
    if (definition.contextWindow != null) {
      for (const field of ["maxInputTokens", "maxOutputTokens"]) {
        if (definition[field] != null) {
          assert.ok(
            definition[field] <= definition.contextWindow,
            `${definition.fileName}: ${field} must not exceed contextWindow`
          );
        }
      }
    }
    if (["contextWindow", "maxInputTokens", "maxOutputTokens"].some((field) => definition[field] != null)) {
      assert.ok(definition.sources.limits, `${definition.fileName}: token limits require sources.limits`);
    }

    if (definition.pricingCatalogEntry !== null) {
      assert.doesNotThrow(
        () => compilePricingPolicy(definition.pricingCatalogEntry),
        `${definition.fileName}: validate the effective policy, including deliberate overrides`
      );
    }

    const hasRoutableInterface = definition.interfaces.some((protocol) => [
      "chat/completions",
      "responses",
      "messages",
      "images/generations",
      "images/edits",
      "audio/speech",
      "audio/transcriptions",
      "audio/translations",
      "realtime",
      "realtime/transcription_sessions",
      "realtime/translations"
    ].includes(protocol));
    assert.equal(
      definition.supportsProxyTemplate,
      !!(definition.proxyTemplate?.id && definition.proxyTemplate?.targetModel && hasRoutableInterface),
      `${definition.fileName}: supportsProxyTemplate must reflect the public proxy route surface`
    );

    if (definition.proxyTemplate) {
      assert.deepEqual(
        [...definition.proxyTemplate.capabilities].sort(),
        [...definition.capabilities].sort(),
        `${definition.fileName}: proxyTemplate capabilities must match root capabilities`
      );
    }
    if (definition.defaultInterface) {
      assert.ok(
        definition.interfaces.includes(definition.defaultInterface),
        `${definition.fileName}: defaultInterface must be declared in interfaces`
      );
    }
    for (const hostedInterfaces of Object.values(definition.interfacesByHostingMode)) {
      for (const protocol of hostedInterfaces) {
        assert.ok(definition.interfaces.includes(protocol), `${definition.fileName}: hosted interface ${protocol} is undeclared`);
      }
    }

    if (definition.capabilities.includes("reasoning")) {
      assert.ok(
        Object.values(definition.protocolProfiles).some(
          (profile) => profile.reasoning?.parameter
            || profile.reasoning?.configurable === false
            || profile.thinking?.parameter
        ),
        `${definition.fileName}: reasoning capability requires a protocol reasoning or thinking profile`
      );
    }
    if (definition.capabilities.includes("image-generation")) {
      assert.ok(
        definition.protocolProfiles["images/generations"]?.request,
        `${definition.fileName}: image-generation capability requires an images/generations request profile`
      );
    }
  }

  for (const id of [
    "glm-5.3", "gpt-6-astra", "gpt-6-luna", "gpt-6-sol", "claude-fable-5-1", "claude-opus-5-5",
    "gpt-6.2-sol", "gpt-6.2-astra", "gpt-image-2.5-flare", "gpt-image-2.5-sunburst",
    "mai-image-2.6", "mai-image-2.6-flash", "mai-image-2.7", "mai-image-2.7-flash",
    "deepseek-v4.1-flash", "deepseek-v4.1-flash-1017", "gpt-6.1-terra",
    "glm-5.3-flash", "grok-4.7", "claude-haiku-5-5"
  ]) {
    assert.ok(ids.has(id), `missing bundled Model Catalog definition ${id}`);
  }
});

test("archived model cards stay outside the active Model Catalog", () => {
  const activeIds = new Set(listPricingDefinitions().map((definition) => definition.id.toLowerCase()));
  for (const archivedId of [
    "codex-mini",
    "claude-opus-4-1",
    "claude-haiku-4-5",
    "claude-sonnet-4-5",
    "gpt-4o-mini",
    "gpt-4o-transcribe",
    "gpt-4.1",
    "gpt-4.1-mini",
    "gpt-4.1-nano",
    "gpt-4o",
    "o1-preview",
    "glm-5.2",
    "gpt-5-chat",
    "gpt-5.1-chat",
    "gpt-5.2-chat",
    "gpt-chat-latest",
    "gpt-image-1.5",
    "kimi-k2.7-code",
    "deepseek-v4-flash-0731",
    "deepseek-v4-pro-0813",
    "o1",
    "o3",
    "o3-mini",
    "o3-pro",
    "o4-mini"
  ]) {
    assert.equal(activeIds.has(archivedId), false, `${archivedId} must remain archived`);
  }
});

test("configured models can still resolve archived definitions at runtime", () => {
  const snapshot = compileModelCatalog({
    models: [{
      id: "legacy-model",
      pricingRef: "gpt-4o-mini"
    }]
  }, []);

  assert.equal(snapshot.descriptors[0].catalogId, "gpt-4o-mini");
  assert.equal(snapshot.descriptors[0].definition.status, "ga");
});

test("December archives leave active discovery without breaking configured models or channel mappings", () => {
  const copilotIds = ["gemini-3.8-flash", "gemini-4-argon"];
  const ids = [...copilotIds, "whisper-1", "Kimi-K2.5"];
  const active = listPricingDefinitions();
  for (const id of ids) {
    assert.equal(active.some(card => card.id === id), false, id);
  }

  const archived = new Map(listArchivedPricingDefinitions().map(card => [card.id, card]));
  const snapshot = compileModelCatalog({
    upstreams: [{
      name: "copilot",
      modelMappings: copilotIds.map(id => ({ sourceModelId: id, canonicalModelId: id, enabled: true }))
    }],
    models: ids.map(id => ({ id: `existing-${id}`, pricingRef: id }))
  }, active);
  for (const id of ids) {
    assert.ok(archived.has(id), id);
    assert.deepEqual(resolveModelDescriptor(`existing-${id}`, snapshot).definition, archived.get(id), id);
  }
});

test("October archives preserve configured bindings and historical metadata without active templates", () => {
  const archived = new Map(listArchivedPricingDefinitions().map(card => [card.id, card]));
  const ids = ["gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano", "gpt-4o", "o1-preview", "GLM-5.2"];
  const snapshot = compileModelCatalog({
    models: ids.map(id => ({ id: `existing-${id}`, pricingRef: id }))
  }, []);
  for (const id of ids) {
    const descriptor = resolveModelDescriptor(`existing-${id}`, snapshot);
    assert.equal(descriptor.catalogId, id);
    assert.deepEqual(descriptor.definition.pricing, archived.get(id).pricing, id);
    assert.deepEqual(descriptor.definition.protocolProfiles, archived.get(id).protocolProfiles, id);
  }
  for (const id of ["gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano"]) {
    const card = archived.get(id);
    assert.deepEqual([card.contextWindow, card.maxInputTokens, card.maxOutputTokens], [1047576, null, 32768], id);
    assert.match(card.sources.limits, /developers\.openai\.com/);
  }
  assert.equal(archived.get("o1-preview").status, "retired");
  assert.equal(archived.get("o1-preview").proxyTemplate, null);
});

test("Azure-direct DeepSeek replaces only its own Fireworks offering", () => {
  const definitionsById = new Map(listPricingDefinitions().map((definition) => [definition.id, definition]));
  const direct = definitionsById.get("DeepSeek-V4.1-Flash");
  assert.equal(direct.provider, "fireworks-ai");
  assert.equal(direct.proxyTemplate.targetModel, "FW-DeepSeek-V4.1-Flash");
  assert.equal(direct.pricing.status, "published");
  assert.deepEqual(getModelCardPricing(direct), direct.pricing);
  assert.equal(new URL(direct.sources.capabilities).hostname, "learn.microsoft.com");
  assert.equal(new URL(direct.sources.pricing).hostname, "prices.azure.com");
  assert.equal(direct.pricing.inputPer1mTokens, 0.375);
  assert.equal(direct.pricing.outputPer1mTokens, 1.5);
  const expected = [
    ["glm-5.3", "FW-GLM-5.3", 1.75, 0.325, 5.5],
    ["glm-5.3-flash", "FW-GLM-5.3-Flash", 0.188, 0.038, 0.625],
    ["kimi-k3", "FW-Kimi-K3", 3, 0.3, 15]
  ];

  for (const [id, targetModel, input, cachedInput, output] of expected) {
    const definition = definitionsById.get(id);
    assert.equal(definition.provider, "fireworks-ai");
    assert.equal(definition.proxyTemplate.targetModel, targetModel);
    assert.equal(definition.pricing.sourceType, "azure-retail-prices-api");
    assert.equal(definition.pricing.inputPer1mTokens, input);
    assert.equal(definition.pricing.cachedInputPer1mTokens, cachedInput);
    assert.equal(definition.pricing.outputPer1mTokens, output);
  }
});

test("Kimi K3.1 Pro imports Azure-direct routing, published pricing and explicit reasoning metadata", () => {
  const card = listPricingDefinitions().find(card => card.id === "Kimi-K3.1-Pro");
  assert.ok(card);
  assert.equal(card.provider, "moonshot-ai");
  assert.equal(card.family, "kimi-k3");
  assert.equal(card.modelVersion, "2026-11-04");
  assert.equal(card.status, "preview");
  assert.deepEqual(card.hostingModes, ["azure"]);
  assert.equal(card.defaultHostingMode, "azure");
  assert.deepEqual(card.interfaces, ["chat/completions"]);
  assert.equal(card.defaultInterface, "chat/completions");
  assert.deepEqual(card.inputModalities, ["text", "image"]);
  assert.deepEqual(card.outputModalities, ["text"]);
  assert.deepEqual(card.capabilities, ["reasoning", "vision", "function-calling"]);
  assert.equal(card.pricing.sourceType, "azure-official");
  assert.equal(card.pricing.status, "published");
  assert.equal(new URL(card.sources.pricing).hostname, "techcommunity.microsoft.com");
  assert.equal(card.sources.reasoning, "https://platform.kimi.ai/docs/guide/use-reasoning-effort");
  assert.deepEqual(getModelCardPricing(card), card.pricing);
  const model = buildModelFromPricingTemplate(card, "azure", { models: [] });
  assert.equal(model.targetModel, "Kimi-K3.1-Pro");
  assert.equal(model.pricingRef, card.id);
  assert.deepEqual(model.routes, {});
  const descriptor = resolveModelDescriptor(model.id, compileModelCatalog({ upstreams: config.upstreams, models: [model] }));
  assert.deepEqual(descriptor.tokenLimits, { contextWindow: 1048576, maxInputTokens: null, maxOutputTokens: 262144 });
  const reasoning = getDescriptorProtocolProfile(descriptor, "chat/completions").reasoning;
  assert.equal(reasoning.parameter, "reasoning_effort");
  assert.deepEqual(reasoning.levels, ["low", "high", "max"]);
  assert.equal(reasoning.default, "");
  assert.equal(reasoning.validation, "passthrough");
  const plan = resolveRoutePlan({ routeKey: "chat/completions", model, upstream: config.upstreams[0], descriptor });
  assert.equal(plan.backendRouteKey, "chat/completions");
  assert.equal(plan.targetUrl, "https://example.openai.azure.com/openai/v1/chat/completions");
  const imported = {};
  upsertPricingCatalogEntry(imported, card);
  assert.deepEqual(imported.access.pricingCatalog[card.id], card.pricing);
  const cost = calculateTokenCost(compilePricingPolicy(imported.access.pricingCatalog[card.id]), {
    prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 200 }
  }, { backendProtocol: "chat/completions" });
  assert.equal(cost.costStatus, "priced");
  assert.ok(Math.abs(cost.amount - (800 * 2.3 + 200 * 0.23 + 100 * 11.5) / 1e6) < 1e-12);
});

test("Claude 5.6 cards keep Foundry hosting choices and adaptive-only thinking with medium effort", () => {
  const byId = new Map(listPricingDefinitions().map(card => [card.id, card]));
  for (const [id, hostingModes, defaultHostingMode] of [
    ["claude-opus-5-6", ["anthropic"], "anthropic"],
    ["claude-sonnet-5-6", ["azure", "anthropic"], "azure"]
  ]) {
    const card = byId.get(id);
    assert.ok(card, id);
    assert.equal(card.modelVersion, "2026-12-21", id);
    assert.equal(card.status, "ga", id);
    assert.deepEqual(card.hostingModes, hostingModes, id);
    assert.equal(card.defaultHostingMode, defaultHostingMode, id);
    assert.deepEqual(card.interfaces, ["messages"], id);
    const { thinking, reasoning } = card.protocolProfiles.messages;
    assert.deepEqual([thinking.parameter, thinking.types, thinking.default], ["thinking.type", ["adaptive"], "adaptive"], id);
    assert.deepEqual([reasoning.parameter, reasoning.levels, reasoning.default],
      ["output_config.effort", ["low", "medium", "high", "xhigh", "max"], "medium"], id);
    const model = buildModelFromPricingTemplate(card, "anthropic", { models: [] });
    assert.equal(model.targetModel, id);
    const descriptor = resolveModelDescriptor(model.id, compileModelCatalog({ upstreams: config.upstreams, models: [model] }));
    assert.deepEqual(descriptor.tokenLimits, { contextWindow: 1000000, maxInputTokens: null, maxOutputTokens: 128000 }, id);
  }
});

test("Muse cards import Foundry limits, Responses-first interfaces and Meta reasoning defaults", () => {
  const byId = new Map(listPricingDefinitions().map(card => [card.id, card]));
  for (const [id, defaultEffort, input, cached, output] of [
    ["muse-wonder-1.0", "max", 4, 0.2, 20],
    ["muse-spark-1.3", "high", 1.25, 0.15, 4.25],
    ["muse-ember-1.1", "max", 0.07, 0.002, 0.35]
  ]) {
    const card = byId.get(id);
    assert.ok(card, id);
    assert.equal(card.provider, "meta", id);
    assert.equal(card.status, "preview", id);
    assert.deepEqual(card.interfaces, ["chat/completions", "responses"], id);
    assert.equal(card.defaultInterface, "responses", id);
    assert.deepEqual(card.inputModalities, ["text", "image"], id);
    assert.equal(card.pricing.sourceType, "meta-official", id);
    const model = buildModelFromPricingTemplate(card, "azure", { models: [] });
    assert.equal(model.targetModel, id);
    assert.deepEqual(model.routes, {}, id);
    const descriptor = resolveModelDescriptor(model.id, compileModelCatalog({ upstreams: config.upstreams, models: [model] }));
    assert.deepEqual(descriptor.tokenLimits, { contextWindow: 1048576, maxInputTokens: null, maxOutputTokens: 128000 }, id);
    for (const [protocol, parameter] of [["chat/completions", "reasoning_effort"], ["responses", "reasoning.effort"]]) {
      const reasoning = getDescriptorProtocolProfile(descriptor, protocol).reasoning;
      assert.deepEqual([reasoning.parameter, reasoning.levels, reasoning.default, reasoning.validation],
        [parameter, ["minimal", "low", "medium", "high", "xhigh", "max"], defaultEffort, "passthrough"], `${id} ${protocol}`);
      const plan = resolveRoutePlan({ routeKey: protocol, model, upstream: config.upstreams[0], descriptor });
      assert.equal(plan.backendRouteKey, protocol, `${id} ${protocol}`);
    }
    const cost = calculateTokenCost(compilePricingPolicy(getModelCardPricing(card)), {
      input_tokens: 1000, input_tokens_details: { cached_tokens: 200 }, output_tokens: 100
    }, { backendProtocol: "responses" });
    assert.equal(cost.costStatus, "priced", id);
    assert.ok(Math.abs(cost.amount - (800 * input + 200 * cached + 100 * output) / 1e6) < 1e-12, id);
  }
});

test("Fireworks fallback cards preserve explicit deployment targets and price provenance", () => {
  for (const definition of listPricingDefinitions().filter(card => card.provider === "fireworks-ai")) {
    assert.match(definition.proxyTemplate?.targetModel, /^(?:FW-[\w.-]+|accounts\/fireworks\/models\/[\w.-]+)$/, definition.id);
    assert.ok(["fireworks-serverless", "azure-retail-prices-api"].includes(definition.pricing.sourceType), definition.id);
    const expectedHosts = definition.pricing.sourceType === "azure-retail-prices-api"
      ? ["prices.azure.com", "learn.microsoft.com"] : ["fireworks.ai", "docs.fireworks.ai"];
    assert.ok(expectedHosts.includes(new URL(definition.sources.pricing).hostname), definition.id);
    assert.ok(definition.sources.capabilities, definition.id);
    assert.ok(definition.sources.limits, definition.id);
  }
});

test("PTU-only Foundry Fireworks cards are archived as deprecated without historical token rates", () => {
  const active = new Set(listPricingDefinitions().map(card => card.id));
  const definitions = listArchivedPricingDefinitions();
  for (const [id, target] of [["GLM-5", "FW-GLM-5"], ["MiniMax-M2.5", "FW-MiniMax-M2.5"]]) {
    const card = definitions.find(card => card.id === id);
    assert.equal(active.has(id), false, id);
    assert.equal(card.status, "deprecated", id);
    assert.equal(card.provider, "fireworks-ai", id);
    assert.deepEqual(card.hostingModes, ["azure"], id);
    assert.equal(card.defaultHostingMode, "azure", id);
    assert.equal(card.proxyTemplate.targetModel, target, id);
    assert.equal(card.pricing.status, "reference", id);
    assert.equal(getModelCardPricing(card), null, id);
    assert.match(card.notes.join(" "), /PTU.*pay-per-token.*deprecated/);
    const model = buildModelFromPricingTemplate(card, "azure", { models: [] });
    assert.equal(model.targetModel, target, id);
    assert.equal(model.pricingRef, id, id);
    const imported = { models: [model], access: { pricingCatalog: { [id]: { inputPer1mTokens: 0 } } } };
    upsertPricingCatalogEntry(imported, card);
    assert.deepEqual(imported.access.pricingCatalog[id], { inputPer1mTokens: 0 }, id);
  }
  const glm = listArchivedPricingDefinitions().find(card => card.id === "GLM-5.2");
  assert.equal(glm.provider, "fireworks-ai");
  assert.equal(glm.proxyTemplate.targetModel, "FW-GLM-5.2");
  assert.equal(glm.sources.pricing, "https://prices.azure.com/api/retail/prices");
  assert.deepEqual([glm.pricing.inputPer1mTokens, glm.pricing.cachedInputPer1mTokens, glm.pricing.outputPer1mTokens],
    [1.54, 0.15, 4.84]);
  assert.deepEqual(getModelCardPricing(glm), glm.pricing);
});

test("Azure-direct DeepSeek cards use exact Global prices and record supported tools", () => {
  const cards = listPricingDefinitions();
  for (const [id, rates] of [
    ["DeepSeek-V3.2", [0.58, undefined, 1.68]],
    ["DeepSeek-V3.2-Speciale", [0.58, undefined, 1.68]],
    ["DeepSeek-V4-Flash", [0.19, 0.028, 0.51]],
    ["DeepSeek-V4-Pro", [1.74, 0.145, 3.48]]
  ]) {
    const card = cards.find(card => card.id === id);
    assert.notEqual(card.provider, "fireworks-ai", id);
    assert.equal(card.proxyTemplate.targetModel, id, id);
    assert.equal(card.pricing.sourceType, "azure-openai-global", id);
    assert.equal(card.pricing.status, "published", id);
    assert.equal(card.pricing.deploymentType, "global-standard", id);
    assert.deepEqual([card.pricing.inputPer1mTokens, card.pricing.cachedInputPer1mTokens, card.pricing.outputPer1mTokens],
      rates, id);
    assert.ok(card.capabilities.includes("function-calling"), `${id}: Azure tool calling`);
    assert.deepEqual(getModelCardPricing(card), card.pricing, id);
    assert.equal(card.sources.pricing, "https://azure.microsoft.com/en-us/pricing/details/ai-foundry-models/deepseek/", id);
  }
  for (const id of ["DeepSeek-V4-Flash", "DeepSeek-V4-Pro"]) {
    assert.equal(cards.find(card => card.id === id).contextWindow, null, `${id}: do not infer a combined context`);
  }
});

test("DeepSeek V4.1 Flash selects the exact Fireworks Foundry deployment, not an unlisted Azure-direct target", () => {
  const card = listPricingDefinitions().find(card => card.id === "DeepSeek-V4.1-Flash");
  assert.equal(card.provider, "fireworks-ai");
  assert.equal(card.proxyTemplate.targetModel, "FW-DeepSeek-V4.1-Flash");
  assert.equal(card.pricing.status, "published");
  assert.deepEqual(getModelCardPricing(card), card.pricing);
  assert.deepEqual([card.contextWindow, card.maxInputTokens, card.maxOutputTokens], [1000000, null, null]);
  assert.match(card.notes.join(" "), /Azure-direct catalog does not list/);
});

test("Foundry GLM-5.3 and Flash use exact Azure Global meters as automatic pricing", () => {
  const cards = listPricingDefinitions();
  const glm = cards.find(card => card.id === "glm-5.3");
  assert.equal(glm.provider, "fireworks-ai");
  assert.equal(glm.proxyTemplate.targetModel, "FW-GLM-5.3");
  assert.equal(glm.pricing.sourceType, "azure-retail-prices-api");
  assert.equal(glm.pricing.status, "published");
  assert.deepEqual([glm.pricing.inputPer1mTokens, glm.pricing.cachedInputPer1mTokens, glm.pricing.outputPer1mTokens],
    [1.75, 0.325, 5.5]);
  assert.equal(glm.pricing.deploymentType, "global-standard");
  assert.deepEqual(glm.protocolProfiles.responses.reasoning.levels, []);
  assert.equal(glm.protocolProfiles.responses.reasoning.default, "");
  assert.match(glm.notes.join(" "), /protocolProfiles\.responses\.reasoning\.levels.*unverified/);

  const flash = cards.find(card => card.id === "glm-5.3-flash");
  assert.equal(flash.contextWindow, 1000000);
  assert.equal(flash.pricing.status, "published");
  assert.deepEqual(flash.pricingCatalogEntry, flash.pricing);
  assert.deepEqual([flash.pricing.inputPer1mTokens, flash.pricing.cachedInputPer1mTokens, flash.pricing.outputPer1mTokens],
    [0.188, 0.038, 0.625]);
});

test("verified Azure provider facts correct Codex effort, Nano tools, retired o1 preview and Realtime limits", () => {
  const cards = new Map(listPricingDefinitions().map(card => [card.id, card]));
  for (const id of ["gpt-5.1-codex", "gpt-5.1-codex-mini"]) {
    assert.ok(cards.get(id).protocolProfiles.responses.reasoning.levels.includes("none"), id);
  }
  assert.match(cards.get("gpt-5.1-codex-max").notes.join(" "), /conflict.*none/i);
  assert.ok(cards.get("gpt-5.4-nano").capabilities.includes("computer-use"));
  for (const id of ["gpt-realtime-2.1", "gpt-realtime-2.1-mini", "gpt-4o-mini-realtime-preview"]) {
    assert.equal(cards.get(id).contextWindow, null, `${id}: Azure does not state combined context`);
    assert.equal(cards.get(id).maxInputTokens, id === "gpt-4o-mini-realtime-preview" ? 128000 : 32000, id);
    assert.equal(cards.get(id).maxOutputTokens, 4096, id);
  }
  for (const id of ["gpt-realtime-translate", "gpt-realtime-whisper"]) {
    assert.ok(cards.get(id).maxInputTokens > 0, `${id}: exact-model input limit`);
    assert.equal(cards.get(id).pricing.realtimeAudioDurationPerSecond, undefined, `${id}: no rounded duplicate rate`);
  }
});

test("Anthropic effort defaults distinguish provider omission behavior from explicit proxy activation", () => {
  const cards = new Map(listPricingDefinitions().map(card => [card.id, card]));
  assert.ok(cards.get("claude-fable-5").protocolProfiles.messages.reasoning.levels.includes("max"));
  assert.equal(cards.get("claude-sonnet-5-5").modelVersion, "2026-09-28");
  assert.equal(cards.get("claude-sonnet-5").defaultHostingMode, "azure");
  for (const id of ["claude-opus-4-6", "claude-opus-4-7", "claude-opus-4-8", "claude-sonnet-4-6"]) {
    assert.match(cards.get(id).notes.join(" "), /omitted.*thinking.*off/i);
    assert.match(cards.get(id).notes.join(" "), /shimDefault=adaptive/);
  }
});

test("MAI current voice cards keep the verified character and transcription-hour rates", () => {
  const cards = new Map(listPricingDefinitions().map(card => [card.id, card]));
  assert.equal(cards.get("mai-transcribe-2").pricing.billingUnit, "second");
  assert.equal(cards.get("mai-transcribe-2").pricing.perSecond, 0.10 / 3600);
  assert.equal(cards.get("mai-transcribe-2").pricing.status, "published");
  const transcription = cards.get("mai-transcribe-2");
  assert.equal(transcription.pricing.billingIncrementSeconds, 1);
  assert.equal(transcription.modelVersion, null);
  assert.match(transcription.notes.join(" "), /modelVersion.*unverified/);
  assert.match(transcription.notes.join(" "), /standard.*0\.36.*hour/i);
  assert.match(transcription.notes.join(" "), /2026-09-03.*release date/i);
  assert.doesNotMatch(transcription.notes.join(" "), /Post-promotion pricing is unpublished/);
  for (const [id, target, rate] of [
    ["mai-voice-2.1", "MAI-Voice-2.1", 22],
    ["mai-voice-2.1-flash", "MAI-Voice-2.1-Flash", 15]
  ]) {
    const card = cards.get(id);
    assert.equal(card.proxyTemplate.targetModel, target);
    assert.equal(card.status, "preview");
    assert.equal(card.pricing.billingUnit, "1M characters");
    assert.equal(card.pricing.per1mCharacters, rate);
    assert.equal(card.pricing.status, "published");
  }
  for (const id of ["mai-voice-2", "mai-voice-2-flash"]) {
    assert.equal(cards.get(id).proxyTemplate, null);
    assert.match(cards.get(id).notes.join(" "), /current Microsoft voice documentation lists only MAI-Voice-2\.1/i);
  }
});

test("model-router limits and capabilities are documented as dynamic pool facts", () => {
  const card = listPricingDefinitions().find(card => card.id === "model-router");
  assert.equal(card.contextWindow, null);
  assert.match(card.notes.join(" "), /effective budget depends on the selected backend model/i);
  assert.match(card.notes.join(" "), /capabilities vary by route/i);
});

test("Azure-hosted FLUX cards preserve Preview and separate verified rates from reference pixel rules", () => {
  const cards = listPricingDefinitions();
  for (const id of ["flux-2-flex", "flux-2-pro"]) {
    const card = cards.find(card => card.id === id);
    assert.equal(card.status, "preview", id);
    assert.equal(card.pricing.status, "published", id);
    assert.equal(card.pricing.sourceType, "azure-retail-prices-api", id);
    assert.equal(card.pricingCatalogEntry, null, id);
    assert.match(card.notes.join(" "), /pixelRules.*reference/);
  }
});

test("Grok 4 uses its Azure Chat-only listing and prices only its Azure meters", () => {
  const card = listPricingDefinitions().find(card => card.id === "grok-4");
  assert.equal(card.provider, "azure-openai");
  assert.equal(card.modelVersion, "1");
  assert.equal(card.status, "unknown");
  assert.deepEqual([card.contextWindow, card.maxInputTokens, card.maxOutputTokens], [null, 262000, 8192]);
  assert.deepEqual(card.interfaces, ["chat/completions"]);
  assert.equal(card.defaultInterface, "chat/completions");
  assert.equal(card.pricing.status, "published");
  assert.deepEqual(getModelCardPricing(card), card.pricing);
  assert.match(card.notes.join(" "), /requires registration/);
  assert.match(card.notes.join(" "), /Responses.*conflict/);
});

test("native Responses profiles never obtain undocumented reasoning facts from the generic fallback", () => {
  const definitions = listPricingDefinitions();
  for (const id of ["glm-5.3"]) {
    const card = definitions.find(card => card.id === id);
    assert.ok(card.protocolProfiles.responses, id);
    const model = buildModelFromPricingTemplate(card, "azure", { models: [] });
    const snapshot = compileModelCatalog({ upstreams: config.upstreams, models: [model] });
    const descriptor = resolveModelDescriptor(model.id, snapshot);
    const profile = getDescriptorProtocolProfile(descriptor, "responses").reasoning;
    assert.equal(profile.parameter, "reasoning.effort", id);
    assert.equal(profile.validation, "passthrough", id);
    assert.deepEqual(profile, card.protocolProfiles.responses.reasoning, id);
    assert.deepEqual(profile.levels, []);
    assert.equal(profile.default, "");
    assert.match(card.notes.join(" "), /protocolProfiles.responses.reasoning.*unverified/);
    for (const effort of ["none", "low", "medium", "high", "max", "xhigh", "future-effort"]) {
      assert.equal(chatToResponsesRequest({
        messages: [{ role: "user", content: "hello" }], reasoning_effort: effort
      }, model.targetModel, descriptor).reasoning.effort, effort, `${id}: ${effort}`);
    }
    assert.equal(chatToResponsesRequest({
      messages: [{ role: "user", content: "hello" }]
    }, model.targetModel, descriptor).reasoning, undefined, id);
  }
});

test("Claude native thinking defaults stay distinct from proxy shim activation", () => {
  const cards = new Map(listPricingDefinitions().map(card => [card.id, card]));
  for (const id of ["claude-opus-4-6", "claude-opus-4-7", "claude-opus-4-8", "claude-sonnet-4-6"]) {
    const thinking = cards.get(id).protocolProfiles.messages.thinking;
    assert.equal(thinking.default, "", id);
    assert.equal(thinking.shimDefault, "adaptive", id);
  }
});

test("verified model cards preserve documented token limits without filling ambiguous cards", () => {
  const definitionsById = new Map(listPricingDefinitions().map((definition) => [definition.id, definition]));
  for (const id of ["gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-6-luna", "gpt-6-sol"]) {
    const definition = definitionsById.get(id);
    assert.equal(definition.contextWindow, 1050000);
    assert.equal(definition.maxInputTokens, 922000);
    assert.equal(definition.maxOutputTokens, 128000);
    assert.match(definition.sources.limits, /learn\.microsoft\.com/);
  }

  assert.equal(definitionsById.get("gpt-5-pro").contextWindow, 400000);
  assert.equal(definitionsById.get("gpt-5-pro").maxOutputTokens, 128000);
  assert.equal(definitionsById.get("grok-4.3").contextWindow, null);
  assert.deepEqual([
    definitionsById.get("grok-4.3").maxInputTokens,
    definitionsById.get("grok-4.3").maxOutputTokens
  ], [200000, 8192]);
  assert.equal(definitionsById.get("grok-4.6").contextWindow, 200000);
});

test("reviewed Azure limits and provider-specific effort metadata remain complete", () => {
  const byId = new Map(listPricingDefinitions().map(card => [card.id, card]));
  for (const [id, input, output] of [
    ["DeepSeek-V4-Flash", 1000000, 384000],
    ["grok-4", 262000, 8192],
    ["grok-4.3", 200000, 8192],
    ["gpt-5-pro", 272000, 128000]
  ]) {
    const card = byId.get(id);
    assert.deepEqual([card.maxInputTokens, card.maxOutputTokens], [input, output], id);
    assert.equal(new URL(card.sources.limits).hostname, "learn.microsoft.com", id);
  }
  assert.equal(byId.get("grok-4.6").maxOutputTokens, 128000);
  for (const id of ["grok-4.3", "grok-4.6", "grok-4.7"]) {
    const card = byId.get(id);
    assert.equal(card.provider, "azure-openai", id);
    assert.equal(card.pricing.status, "published", id);
    assert.deepEqual(card.pricingCatalogEntry, card.pricing, id);
    const chatReasoning = card.protocolProfiles["chat/completions"].reasoning;
    assert.equal(chatReasoning.parameter, "reasoning_effort", id);
    assert.equal(chatReasoning.validation, "passthrough", id);
    assert.deepEqual(chatReasoning.levels, [], id);
    assert.equal(chatReasoning.default, "", id);
  }
  const grok47ResponsesReasoning = byId.get("grok-4.7").protocolProfiles.responses.reasoning;
  assert.equal(grok47ResponsesReasoning.parameter, "reasoning.effort");
  assert.deepEqual(grok47ResponsesReasoning.levels, []);
  assert.equal(grok47ResponsesReasoning.default, "");
  for (const id of ["flux-2-flex", "flux-2-pro"]) assert.equal(byId.get(id).maxInputTokens, 32000, id);
  for (const id of ["mai-image-2.6", "mai-image-2.6-flash"]) assert.equal(byId.get(id).contextWindow, 32000, id);
  for (const id of ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-6-astra"]) {
    const profiles = byId.get(id).protocolProfiles;
    assert.equal(profiles["chat/completions"].reasoning.levels.includes("max"), false, id);
    assert.equal(profiles.responses.reasoning.levels.includes("max"), true, id);
  }
  for (const id of ["claude-opus-5", "claude-sonnet-5"]) {
    assert.equal(byId.get(id).protocolProfiles.messages.reasoning.default, "high", id);
    assert.ok(byId.get(id).sources.reasoning, id);
  }
  for (const id of ["claude-opus-4-6", "claude-opus-4-7", "claude-opus-4-8", "claude-sonnet-4-6"]) {
    assert.equal(byId.get(id).protocolProfiles.messages.thinking.default, "", id);
    assert.match(byId.get(id).notes.join(" "), /omitted-field behavior is thinking off/i);
  }
  assert.equal(byId.get("claude-opus-5-5").protocolProfiles.messages.reasoning.default, "medium");
  for (const [id, fiveMinutes, oneHour] of [["claude-opus-5-5", 5, 8], ["claude-fable-5-1", 12.5, 20]]) {
    const pricing = byId.get(id).pricing;
    assert.deepEqual([pricing.cacheWrite5mPer1mTokens, pricing.cacheWrite1hPer1mTokens], [fiveMinutes, oneHour], id);
  }
});

test("Claude cards use published cache-read and TTL-write prices without partial settlements", () => {
  const byId = new Map(listPricingDefinitions().map(card => [card.id, card]));
  for (const [id, input, cached, fiveMinutes, oneHour, output] of [
    ["claude-fable-5", 10, 1, 12.5, 20, 50],
    ["claude-opus-4-6", 5, 0.5, 6.25, 10, 25],
    ["claude-opus-4-7", 5, 0.5, 6.25, 10, 25],
    ["claude-opus-4-8", 5, 0.5, 6.25, 10, 25],
    ["claude-opus-5", 5, 0.5, 6.25, 10, 25],
    ["claude-sonnet-4-6", 3, 0.3, 3.75, 6, 15],
    ["claude-sonnet-5", 2, 0.2, 2.5, 4, 10],
    ["claude-sonnet-5-5", 2, 0.1, 2.5, 4, 10],
    ["claude-opus-5-6", 4, 0.2, 5, 8, 20],
    ["claude-sonnet-5-6", 2, 0.1, 2.5, 4, 10]
  ]) {
    const card = byId.get(id);
    assert.deepEqual([
      card.pricing.inputPer1mTokens, card.pricing.cachedInputPer1mTokens,
      card.pricing.cacheWrite5mPer1mTokens, card.pricing.cacheWrite1hPer1mTokens,
      card.pricing.outputPer1mTokens
    ], [input, cached, fiveMinutes, oneHour, output], id);
    assert.equal(card.sources.pricing, "https://platform.claude.com/docs/en/about-claude/pricing", id);
    const cost = calculateTokenCost(compilePricingPolicy(card.pricing), {
      input_tokens: 1000, cache_read_input_tokens: 2000,
      cache_creation_input_tokens: 3000,
      cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 2000 },
      output_tokens: 500
    }, { backendProtocol: "messages" });
    assert.equal(cost.costStatus, "priced", id);
    const expected = (1000 * input + 2000 * cached + 1000 * fiveMinutes + 2000 * oneHour + 500 * output) / 1e6;
    assert.ok(Math.abs(cost.amount - expected) < 1e-12, id);
  }
  const sonnet = byId.get("claude-sonnet-5");
  assert.match(sonnet.notes.join(" "), /cancelled the scheduled.*price increase/);
});

test("Claude cards distinguish native text output from image understanding and preserve hosting lifecycle", () => {
  const cards = listPricingDefinitions();
  for (const card of cards.filter(card => card.provider === "anthropic")) {
    assert.deepEqual(card.inputModalities, ["text", "image"], card.id);
    assert.deepEqual(card.outputModalities, ["text"], card.id);
  }
  for (const [id, status] of [
    ["claude-opus-4-6", "ga"], ["claude-opus-4-7", "ga"], ["claude-sonnet-4-6", "ga"],
    ["claude-fable-5", "preview"], ["claude-fable-5-1", "preview"]
  ]) {
    const card = cards.find(card => card.id === id);
    assert.equal(card.status, status, id);
    assert.deepEqual(card.hostingModes, ["anthropic"], id);
    assert.equal(card.sources.lifecycle,
      "https://learn.microsoft.com/azure/foundry/foundry-models/concepts/claude-models#available-claude-models", id);
  }
});

test("Azure Grok 4, 4.3 and 4.6 expose only their exact-model Chat listing", () => {
  const cards = new Map(listPricingDefinitions().map(card => [card.id, card]));
  for (const id of ["grok-4", "grok-4.3", "grok-4.6"]) {
    const card = cards.get(id);
    assert.deepEqual(card.interfaces, ["chat/completions"], id);
    assert.equal(card.defaultInterface, "chat/completions", id);
    assert.equal(card.protocolProfiles?.responses, undefined, id);
    assert.match(card.notes.join(" "), /Responses.*conflict/, id);
  }
  assert.deepEqual(cards.get("grok-4.7").interfaces, ["chat/completions", "responses"]);
});

test("Azure Grok reasoning profiles pass through protocol fields without inventing support levels or defaults", () => {
  const cards = new Map(listPricingDefinitions().map(card => [card.id, card]));
  for (const [id, protocols] of [
    ["grok-4.3", ["chat/completions"]],
    ["grok-4.6", ["chat/completions"]],
    ["grok-4.7", ["chat/completions", "responses"]]
  ]) {
    const card = cards.get(id);
    const model = buildModelFromPricingTemplate(card, "azure", { models: [] });
    const snapshot = compileModelCatalog({ upstreams: config.upstreams, models: [model] });
    const descriptor = resolveModelDescriptor(model.id, snapshot);
    for (const protocol of protocols) {
      const reasoning = getDescriptorProtocolProfile(descriptor, protocol).reasoning;
      assert.equal(reasoning.parameter, protocol === "responses" ? "reasoning.effort" : "reasoning_effort", id);
      assert.equal(reasoning.validation, "passthrough", id);
      assert.deepEqual(reasoning.levels, [], id);
      assert.equal(reasoning.default, "", id);
    }
    if (id === "grok-4.7") {
      const explicit = chatToResponsesRequest({
        messages: [{ role: "user", content: "hello" }],
        reasoning_effort: "xhigh"
      }, model.targetModel, descriptor);
      assert.equal(explicit.reasoning.effort, "xhigh");
      const omitted = chatToResponsesRequest({
        messages: [{ role: "user", content: "hello" }]
      }, model.targetModel, descriptor);
      assert.equal(omitted.reasoning, undefined);
    }
  }
});

test("all active cards with unresolved token limits are explicitly reviewed", () => {
  const expectedUnresolvedIds = [
    "DeepSeek-V4.1-Flash-1017",
    "gemini-4-hydrogen",
    "gemini-4-neon",
    "gpt-4o-mini-transcribe",
    "gpt-4o-mini-tts",
    "gpt-4o-transcribe-diarize",
    "gpt-image-2.5-flare",
    "gpt-image-2.5-sunburst",
    "gpt-image-2.6-flare",
    "gpt-image-2.6-sunburst",
    "gpt-image-2",
    "gpt-realtime-translate",
    "gpt-realtime-whisper",
    "mai-transcribe-2",
    "mai-transcribe-2.5",
    "mai-voice-2-flash",
    "mai-voice-2.1",
    "mai-voice-2.1-flash",
    "mai-voice-2",
    "model-router"
  ].sort();
  const actualUnresolvedIds = listPricingDefinitions()
    .filter((definition) => (
      definition.contextWindow == null
      && definition.maxInputTokens == null
      && definition.maxOutputTokens == null
    ))
    .map((definition) => definition.id)
    .sort();

  for (const id of actualUnresolvedIds) {
    assert.ok(expectedUnresolvedIds.includes(id), `${id}: newly missing limits require explicit review`);
  }
});

test("Claude cards preserve official release dates and token limits", () => {
  const definitionsById = new Map(listPricingDefinitions().map((definition) => [definition.id, definition]));
  const expected = [
    ["claude-opus-4-6", "2026-02-05"],
    ["claude-opus-5", "2026-07-24"],
    ["claude-opus-5-5", "2026-09-22"],
    ["claude-sonnet-4-6", "2026-02-17"],
    ["claude-sonnet-5", "2026-06-30"]
  ];

  for (const [id, modelVersion] of expected) {
    const definition = definitionsById.get(id);
    assert.equal(definition.modelVersion, modelVersion);
    assert.equal(definition.contextWindow, 1000000);
    assert.equal(definition.maxOutputTokens, 128000);
  }
});

test("Claude Opus 5.5 card preserves native hosting, adaptive thinking, and published rates", () => {
  const definition = listPricingDefinitions().find((entry) => entry.id === "claude-opus-5-5");
  assert.ok(definition, "Claude Opus 5.5 must have a bundled model card");
  assert.equal(definition.provider, "anthropic");
  assert.equal(definition.status, "ga");
  assert.deepEqual(definition.hostingModes, ["azure", "anthropic"]);
  assert.equal(definition.defaultHostingMode, "azure");
  assert.deepEqual(definition.interfaces, ["messages"]);
  assert.deepEqual(definition.interfacesByHostingMode, {
    azure: ["messages"],
    anthropic: ["messages"]
  });
  assert.deepEqual(definition.inputModalities, ["text", "image"]);
  assert.deepEqual(definition.outputModalities, ["text"]);
  assert.deepEqual(definition.protocolProfiles.messages.thinking.types, ["adaptive"]);
  assert.equal(definition.protocolProfiles.messages.thinking.default, "adaptive");
  assert.deepEqual(definition.protocolProfiles.messages.reasoning.levels,
    ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(definition.protocolProfiles.messages.reasoning.default, "medium");
  assert.equal(definition.pricingCatalogEntry.currency, "USD");
  assert.deepEqual([
    definition.pricingCatalogEntry.inputPer1mTokens,
    definition.pricingCatalogEntry.cachedInputPer1mTokens,
    definition.pricingCatalogEntry.outputPer1mTokens
  ], [4, 0.2, 20]);
  assert.equal(definition.pricing.sourceType, "anthropic-official");
  assert.equal(definition.pricing.status, "published");
  assert.equal(definition.proxyTemplate.targetModel, "claude-opus-5-5");
  assert.equal(definition.proxyTemplate.pricingRef, "claude-opus-5-5");
  assert.deepEqual(definition.proxyTemplate.routes, {});

  const upstream = buildUpstreamFromPricingTemplate(definition, "claude");
  upstream.baseUrl = "https://example.openai.azure.com";
  for (const hostingMode of definition.hostingModes) {
    const model = {
      ...buildModelFromPricingTemplate(definition, upstream.name, { models: [] }),
      hostingMode
    };
    const snapshot = compileModelCatalog({ upstreams: [upstream], models: [model] }, [definition]);
    const descriptor = resolveModelDescriptor(model.id, snapshot);
    const plan = resolveRoutePlan({ routeKey: "messages", model, upstream, descriptor });
    assert.equal(plan.backendRouteKey, "messages");
    assert.equal(plan.targetUrl, "https://example.services.ai.azure.com/anthropic/v1/messages");
  }
});

test("new image model cards preserve deployment identities and native request parameters", () => {
  const definitionsById = new Map(listPricingDefinitions().map((definition) => [definition.id, definition]));
  const expectedModels = [
    ["gpt-image-2.5-flare", "gpt-image-2.5-flare", "2026-09-09", "ga"],
    ["gpt-image-2.5-sunburst", "gpt-image-2.5-sunburst", "2026-09-09", "ga"],
    ["gpt-image-2.6-flare", "gpt-image-2.6-flare", "2026-11-04", "ga"],
    ["gpt-image-2.6-sunburst", "gpt-image-2.6-sunburst", "2026-11-04", "ga"],
    ["mai-image-2.6", "MAI-Image-2.6", "2026-07-31", "preview"],
    ["mai-image-2.6-flash", "MAI-Image-2.6-Flash", "2026-07-31", "preview"],
    ["mai-image-2.7", "MAI-Image-2.7", "2026-11-02", "preview"],
    ["mai-image-2.7-flash", "MAI-Image-2.7-Flash", "2026-11-02", "preview"]
  ];
  for (const [id, targetModel, modelVersion, status] of expectedModels) {
    const definition = definitionsById.get(id);
    const isMai = id.startsWith("mai-");
    assert.equal(definition.proxyTemplate.targetModel, targetModel);
    assert.equal(definition.proxyTemplate.pricingRef, id);
    assert.deepEqual(definition.proxyTemplate.routes, isMai
      ? { "*": "mai-image", "images/edits": "mai-image-edits" } : { "*": "openai-image" });
    assert.equal(definition.modelVersion, modelVersion);
    assert.equal(definition.status, status);
    assert.equal(definition.pricing.status, "published");
    assert.equal(definition.pricing.sourceType, "azure-retail-prices-api");
    assert.deepEqual(definition.pricingCatalogEntry, definition.pricing);
    assert.deepEqual(definition.capabilities, ["vision", "image-generation", "image-editing"]);
    const body = {
      model: targetModel,
      prompt: "A geometric poster",
      size: "1024x1024",
      ...(id.startsWith("mai-image-2.7") ? { background: "transparent" }
        : isMai ? { auto_aspect_ratio: true, web_grounding: true } : { quality: "max" })
    };
    const originalBody = structuredClone(body);
    const prepared = prepareImageGenerationRequest({
      body,
      model: definition.proxyTemplate,
      routeKey: "images/generations",
      backendRouteKey: "images/generations",
      targetUrl: isMai
        ? "https://example.services.ai.azure.com/mai/v1/images/generations"
        : `https://example.openai.azure.com/openai/deployments/${targetModel}/images/generations`
    });
    const expectedBody = { ...body };
    if (isMai) {
      delete expectedBody.size;
      expectedBody.width = 1024;
      expectedBody.height = 1024;
    } else {
      delete expectedBody.model;
    }
    assert.deepEqual(prepared, expectedBody, id);
    assert.deepEqual(body, originalBody, `${id}: caller body must not be mutated`);
  }
});

test("GPT Image 2.6 imports resolve Azure deployments and keep complexity independent of quality", () => {
  const cards = listPricingDefinitions();
  for (const id of ["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"]) {
    const card = cards.find((entry) => entry.id === id);
    const upstream = buildUpstreamFromPricingTemplate(card, "azure");
    upstream.baseUrl = "https://example.openai.azure.com";
    const model = buildModelFromPricingTemplate(card, upstream.name, { models: [] });
    const imported = { upstreams: [upstream], models: [model] };
    const snapshot = compileModelCatalog(imported, cards);
    assert.deepEqual(getConfiguredModelBindingIssues(imported, snapshot), [], id);
    const descriptor = resolveModelDescriptor(model.id, snapshot);
    assert.deepEqual(descriptor.capabilities, ["vision", "image-generation", "image-editing"], id);
    const plan = resolveRoutePlan({ routeKey: "images/generations", model, upstream, descriptor });
    assert.equal(plan.targetUrl,
      `https://example.openai.azure.com/openai/deployments/${id}/images/generations?api-version=2025-04-01-preview`);
    assert.deepEqual(prepareImageGenerationRequest({
      ...plan, model, descriptor,
      body: { model: id, prompt: "A poster", quality: "hd", complexity: "low" }
    }), { prompt: "A poster", quality: "high", complexity: "low" }, id);
  }
});

test("MAI image route plans use the Foundry provider endpoint", () => {
  const bundledDefinitions = listPricingDefinitions();
  for (const pricingRef of ["mai-image-2.6", "mai-image-2.6-flash", "mai-image-2.7", "mai-image-2.7-flash"]) {
    const definition = bundledDefinitions.find((entry) => entry.id === pricingRef);
    const model = {
      ...definition.proxyTemplate,
      id: `public-${pricingRef}`,
      targetModel: "my-image-deployment",
      upstream: "azure"
    };
    const upstream = {
      ...config.upstreams[0],
      routes: {
        ...config.upstreams[0].routes,
        "openai-image": "/openai/deployments/{deployment}/images/generations?api-version=2025-04-01-preview"
      }
    };
    const snapshot = compileModelCatalog({ upstreams: [upstream], models: [model] }, bundledDefinitions);
    const descriptor = resolveModelDescriptor(model.id, snapshot);
    const plan = resolveRoutePlan({ routeKey: "images/generations", model, upstream, descriptor });
    assert.equal(plan.backendRouteKey, "images/generations");
    assert.equal(plan.targetUrl, "https://example.services.ai.azure.com/mai/v1/images/generations");
    const extra = pricingRef.startsWith("mai-image-2.7") ? { background: "transparent" } : { web_grounding: true };
    assert.deepEqual(prepareImageGenerationRequest({
      body: { model: model.targetModel, prompt: "A poster", size: "1024x1024", ...extra },
      model,
      descriptor,
      ...plan
    }), { model: model.targetModel, prompt: "A poster", width: 1024, height: 1024, ...extra });
  }
});

test("GPT-6.2 cards import native profiles and Azure prices billed at the default 30-minute cache TTL", () => {
  const definitions = listPricingDefinitions();
  for (const [id, shortRates, longRates] of [
    ["gpt-6.2-sol", [2, 0.1, 2.5, 5, 10], [4, 0.2, 5, 10, 15]],
    ["gpt-6.2-astra", [8, 0.4, 10, 20, 40], [16, 0.8, 20, 40, 60]]
  ]) {
    const card = definitions.find(definition => definition.id === id);
    assert.ok(card, id);
    assert.equal(card.modelVersion, "2026-11-17");
    assert.equal(card.status, "ga");
    assert.deepEqual([card.contextWindow, card.maxInputTokens, card.maxOutputTokens], [1050000, 922000, 128000]);
    assert.deepEqual(card.interfaces, ["chat/completions", "responses"]);
    assert.equal(card.defaultInterface, "responses");
    assert.deepEqual(card.inputModalities, ["text", "image"]);
    assert.deepEqual(card.outputModalities, ["text"]);
    assert.deepEqual(card.capabilities, [
      "reasoning", "vision", "function-calling", "structured-outputs", "parallel-tool-calling", "computer-use", "streaming"
    ]);
    assert.equal(card.pricing.sourceType, "azure-openai-global");
    assert.equal(card.pricing.status, "published");
    assert.match(card.sources.pricing, /^https:\/\/techcommunity\.microsoft\.com\/blog\/azure-ai-foundry-blog\//);
    assert.equal(card.sources.tieringReference, `https://developers.openai.com/api/docs/models/${id}`);
    assert.deepEqual(card.pricing.tiers.map(tier => [
      tier.inputPer1mTokens, tier.cachedInputPer1mTokens, tier.cacheWritePer1mTokens,
      tier.cacheWrite12hPer1mTokens, tier.outputPer1mTokens
    ]), [shortRates, longRates]);
    assert.deepEqual(card.pricing.tiers.map(tier => [
      tier.id, tier.promptTokensBelow ?? null, tier.promptTokensAtLeast ?? null
    ]), [["short <=272K", 272001, null], ["long >272K", null, 272001]]);
    assert.deepEqual(getModelCardPricing(card), card.pricing);
    const policy = compilePricingPolicy(getModelCardPricing(card));
    for (const [input, index] of [[271999, 0], [272000, 0], [272001, 1]]) {
      const cost = calculateTokenCost(policy, {
        input_tokens: input, output_tokens: 1000,
        input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 2000 }
      }, { backendProtocol: "responses" });
      const [inputRate, cachedRate, write30mRate, , outputRate] = index ? longRates : shortRates;
      const expected = ((input - 3000) * inputRate + 1000 * cachedRate
        + 2000 * write30mRate + 1000 * outputRate) / 1e6;
      assert.equal(cost.tier.id, index ? "long >272K" : "short <=272K");
      assert.equal(cost.costStatus, "priced");
      assert.ok(Math.abs(cost.amount - expected) < 1e-12);
      assert.equal(Object.hasOwn(policy.tiers[index].rates, "cacheWrite12hPer1mTokens"), false);
    }
    const importedConfig = { models: [] };
    const model = buildModelFromPricingTemplate(card, "azure", importedConfig);
    importedConfig.models.push(model);
    upsertPricingCatalogEntry(importedConfig, card);
    assert.deepEqual(importedConfig.access.pricingCatalog[id], card.pricing);
    assert.equal(model.targetModel, id);
    assert.equal(model.pricingRef, id);
    assert.deepEqual(model.routes, { "chat/completions": "responses" });
    const descriptor = resolveModelDescriptor(id, compileModelCatalog({ ...config, models: [model] }, definitions));
    for (const protocol of card.interfaces) {
      assert.deepEqual(getDescriptorProtocolProfile(descriptor, protocol), card.protocolProfiles[protocol]);
      const plan = resolveRoutePlan({ routeKey: protocol, model, upstream: config.upstreams[0], descriptor });
      assert.equal(plan.backendRouteKey, "responses");
      assert.equal(plan.targetUrl, "https://example.openai.azure.com/openai/v1/responses");
    }
    for (const effort of ["none", "low", "medium", "high", "xhigh", "max", "future-effort"]) {
      const request = chatToResponsesRequest({ messages: [{ role: "user", content: "hello" }], reasoning_effort: effort },
        model.targetModel, descriptor);
      assert.equal(request.reasoning.effort, effort);
    }
    const request = chatToResponsesRequest({ messages: [{ role: "user", content: "hello" }] }, model.targetModel, descriptor);
    assert.equal(request.reasoning?.effort, undefined);
  }
});

test("GPT-6.3 Astra routes to OpenAI Responses and imports default-TTL pricing", () => {
  const definitions = listPricingDefinitions();
  const id = "gpt-6.3-astra";
  const card = definitions.find(definition => definition.id === id);
  assert.ok(card, id);
  const upstream = {
    name: "openai", provider: "openai", baseUrl: "https://api.openai.com",
    routes: { "chat/completions": "/v1/chat/completions", responses: "/v1/responses" }
  };
  const imported = { models: [], upstreams: [upstream] };
  const model = buildModelFromPricingTemplate(card, upstream.name, imported);
  imported.models.push(model);
  upsertPricingCatalogEntry(imported, card);
  assert.equal(model.targetModel, id);
  assert.equal(model.pricingRef, id);
  assert.deepEqual(imported.access.pricingCatalog[id], card.pricing);
  assert.deepEqual(getModelCardPricing(card), card.pricing);
  assert.equal(card.pricing.sourceType, "openai-official");
  assert.deepEqual(card.pricing.tiers.map(tier => [
    tier.inputPer1mTokens, tier.cachedInputPer1mTokens, tier.cacheWritePer1mTokens,
    tier.cacheWrite12hPer1mTokens, tier.outputPer1mTokens
  ]), [[8, 0.4, 10, 20, 40], [16, 0.8, 20, 40, 60]]);
  const reference = compilePricingPolicy(card.pricing);
  for (const [input, tierId] of [[272000, "short <=272K"], [272001, "long >272K"]]) {
    const cost = calculateTokenCost(reference, {
      input_tokens: input, output_tokens: 1000, input_tokens_details: { cached_tokens: 1000 }
    }, { backendProtocol: "responses" });
    assert.equal(cost.tier.id, tierId);
  }

  const descriptor = resolveModelDescriptor(model.id, compileModelCatalog(imported, definitions));
  assert.equal(descriptor.defaultInterface, "responses");
  assert.deepEqual(descriptor.inputModalities, ["text", "image", "audio"]);
  assert.deepEqual(descriptor.tokenLimits, { contextWindow: 1050000, maxInputTokens: 922000, maxOutputTokens: 128000 });
  assert.deepEqual(descriptor.interfaces, ["chat/completions", "responses"]);
  for (const protocol of descriptor.interfaces) {
    const profile = getDescriptorProtocolProfile(descriptor, protocol);
    assert.deepEqual(profile.reasoning.levels, ["low", "medium", "high", "xhigh", "max"]);
    assert.equal(profile.reasoning.default, "");
    const plan = resolveRoutePlan({ routeKey: protocol, model, upstream, descriptor });
    assert.equal(plan.targetUrl, "https://api.openai.com/v1/responses");
    assert.equal(plan.backendRouteKey, "responses");
  }
  const messages = [{ role: "user", content: "hello" }];
  const explicit = chatToResponsesRequest({ messages, reasoning_effort: "max" }, model.targetModel, descriptor);
  assert.equal(explicit.reasoning.effort, "max");
  const omitted = chatToResponsesRequest({ messages }, model.targetModel, descriptor);
  assert.equal(omitted.reasoning?.effort, undefined);
});

test("Foundry Fable 5.2 templates bind separate native deployments and TTL rates", () => {
  const definitions = listPricingDefinitions();
  const upstream = {
    ...config.upstreams[0], baseUrl: "https://example.services.ai.azure.com",
    routes: { messages: "/anthropic/v1/messages" }
  };
  for (const [id, input, cached, fiveMinutes, oneHour, output] of [
    ["claude-fable-5-2", 8, 0.2, 10, 16, 40],
    ["claude-fable-5-2-fast", 16, 0.4, 20, 32, 80]
  ]) {
    const card = definitions.find(definition => definition.id === id);
    assert.ok(card, id);
    const imported = { models: [], upstreams: [upstream] };
    const model = buildModelFromPricingTemplate(card, upstream.name, imported);
    imported.models.push(model);
    upsertPricingCatalogEntry(imported, card);
    assert.equal(model.targetModel, id);
    assert.equal(model.hostingMode, "anthropic");
    const descriptor = resolveModelDescriptor(model.id, compileModelCatalog(imported, definitions));
    assert.deepEqual(descriptor.interfaces, ["messages"]);
    assert.deepEqual(descriptor.tokenLimits, { contextWindow: 1000000, maxInputTokens: null, maxOutputTokens: 128000 });
    const { reasoning, thinking } = getDescriptorProtocolProfile(descriptor, "messages");
    assert.deepEqual(reasoning.levels, ["low", "medium", "high", "xhigh", "max"]);
    assert.equal(reasoning.default, "high");
    assert.deepEqual(thinking.types, ["adaptive"]);
    assert.equal(thinking.default, "adaptive");
    const plan = resolveRoutePlan({ routeKey: "messages", model, upstream, descriptor });
    assert.equal(plan.targetUrl, "https://example.services.ai.azure.com/anthropic/v1/messages");
    const pricing = imported.access.pricingCatalog[id];
    assert.deepEqual([
      pricing.inputPer1mTokens, pricing.cachedInputPer1mTokens, pricing.cacheWrite5mPer1mTokens,
      pricing.cacheWrite1hPer1mTokens, pricing.outputPer1mTokens
    ], [input, cached, fiveMinutes, oneHour, output], id);
  }
});

test("Azure Foundry model profiles preserve deployment IDs and pricing sources", () => {
  const definitionsById = new Map(listPricingDefinitions().map((definition) => [definition.id, definition]));
  const glm = definitionsById.get("glm-5.3");
  const gpt6 = definitionsById.get("gpt-6-astra");
  const fable = definitionsById.get("claude-fable-5-1");

  assert.equal(glm.proxyTemplate.targetModel, "FW-GLM-5.3");
  assert.deepEqual(glm.hostingModes, ["azure"]);
  assert.equal(glm.pricing.sourceType, "azure-retail-prices-api");
  assert.match(glm.sources.capabilities, /learn\.microsoft\.com\/azure\/foundry\/how-to\/fireworks/);
  assert.equal(glm.sources.azurePricing, "https://prices.azure.com/api/retail/prices");

  assert.equal(gpt6.modelVersion, "2026-09-03");
  assert.equal(gpt6.pricing.sourceType, "azure-openai-global");
  assert.ok(gpt6.protocolProfiles.responses.reasoning.levels.includes("none"));
  assert.match(gpt6.sources.capabilities, /learn\.microsoft\.com\/azure\/foundry/);

  assert.deepEqual(fable.hostingModes, ["anthropic"]);
  assert.match(fable.sources.capabilities, /learn\.microsoft\.com\/azure\/foundry/);
  assert.ok(fable.notes.some((note) => note.includes("Microsoft Foundry")));

  const expectedStandardPricing = {
    "gpt-5.6-luna": [0.2, 0.02, 1.2],
    "gpt-5.6-sol": [4, 0.4, 20],
    "gpt-5.6-terra": [2, 0.2, 12]
  };
  for (const [id, expected] of Object.entries(expectedStandardPricing)) {
    const definition = definitionsById.get(id);
    assert.equal(definition.pricing.sourceType, "azure-retail-prices-api", `${id}: Standard pricing source`);
    assert.equal(definition.sources.pricing, "https://prices.azure.com/api/retail/prices");
    assert.deepEqual([
      definition.pricing.tiers[0].inputPer1mTokens,
      definition.pricing.tiers[0].cachedInputPer1mTokens,
      definition.pricing.tiers[0].outputPer1mTokens
    ], expected, `${id}: Standard short-context pricing`);
  }
});

test("GPT-6 cards preserve the published Global Standard short/long-context prices", () => {
  const definitionsById = new Map(listPricingDefinitions().map((definition) => [definition.id, definition]));
  const expectedPrices = {
    "gpt-6-astra": [
      ["global-standard", "short", 10, 1, 12.5, 50],
      ["global-standard", "long", 20, 2, 25, 75]
    ],
    "gpt-6-sol": [
      ["global-standard", "short", 2, 0.2, 2.5, 10],
      ["global-standard", "long", 4, 0.4, 5, 15]
    ],
    "gpt-6-luna": [
      ["global-standard", "short", 0.1, 0.01, 0.125, 0.5],
      ["global-standard", "long", 0.2, 0.02, 0.25, 0.75]
    ]
  };

  for (const [id, expected] of Object.entries(expectedPrices)) {
    const definition = definitionsById.get(id);
    assert.equal(definition.pricing.currency, "USD");
    assert.equal(definition.pricing.billingUnit, "1M tokens");
    assert.equal(definition.pricing.sourceType, "azure-openai-global");
    assert.equal(definition.pricing.status, "published");
    assert.deepEqual([
      definition.pricing.tiers[0].inputPer1mTokens,
      definition.pricing.tiers[0].cachedInputPer1mTokens,
      definition.pricing.tiers[0].cacheWritePer1mTokens,
      definition.pricing.tiers[0].outputPer1mTokens
    ], expected[0].slice(2), `${id}: Global Standard short-context rates`);
    assert.deepEqual(definition.pricing.tiers.map((tier) => [
      tier.deploymentType,
      tier.contextClass,
      tier.inputPer1mTokens,
      tier.cachedInputPer1mTokens,
      tier.cacheWritePer1mTokens,
      tier.outputPer1mTokens
    ]), expected, `${id}: all published per-million-token rates`);
    assert.deepEqual(definition.pricingCatalogEntry.tiering,
      { basis: "inputTokensIncludingCache", method: "whole-request" });
    assert.deepEqual(definition.pricingCatalogEntry.tiers.map((tier) => [
      tier.id, tier.promptTokensBelow ?? null, tier.promptTokensAtLeast ?? null,
      tier.inputPer1mTokens, tier.cachedInputPer1mTokens, tier.cacheWritePer1mTokens, tier.outputPer1mTokens
    ]), expected.map((row, index) => [index === 0 ? "short <=272K" : "long >272K", index === 0 ? 272001 : null, index === 1 ? 272001 : null, ...row.slice(2)]),
    `${id}: import the full whole-request policy, including cache-write rates`);
    assert.equal(
      definition.sources.pricing,
      "https://azure.microsoft.com/en-us/blog/gpt-6-astra-sol-and-luna-for-production-agents-in-microsoft-foundry/"
    );
  }
});

test("reviewed GPT and Grok policies retain their explicit boundaries without constraining other models", () => {
  const byId = new Map(listPricingDefinitions().map(definition => [definition.id, definition]));
  const policies = [
    { ids: ["gpt-5.4", "gpt-5.4-pro", "gpt-5.5", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
      "gpt-6-astra", "gpt-6-sol", "gpt-6-luna"], threshold: 272001, labels: ["short <=272K", "long >272K"] },
    { ids: ["grok-4.3", "grok-4.6", "grok-4.7"], threshold: 200000, labels: ["short <200K", "long >=200K"] }
  ];
  for (const { ids, threshold, labels } of policies) {
    for (const id of ids) {
      const definition = byId.get(id);
      assert.deepEqual(definition.pricing.tiers.map(tier => tier.id), labels, id);
      assert.equal(definition.pricing.tiers[0].promptTokensBelow, threshold, id);
      assert.equal(definition.pricing.tiers[1].promptTokensAtLeast, threshold, id);
    }
  }
});

test("Grok 4.7 preserves Azure protocols and prices meters with the administrator-selected tier boundary", () => {
  const card = listPricingDefinitions().find(definition => definition.id === "grok-4.7");
  assert.ok(card);
  assert.equal(card.provider, "azure-openai");
  assert.equal(card.status, "ga");
  assert.deepEqual(card.interfaces, ["chat/completions", "responses"]);
  assert.deepEqual([card.contextWindow, card.maxInputTokens, card.maxOutputTokens], [500000, 500000, 500000]);
  assert.equal(card.pricing.sourceType, "azure-retail-prices-api");
  assert.equal(card.pricing.status, "published");
  assert.deepEqual(getModelCardPricing(card), card.pricing);
  assert.deepEqual(card.pricing.tiers.map(tier => [
    tier.inputPer1mTokens, tier.cachedInputPer1mTokens, tier.outputPer1mTokens
  ]), [[2, 0.5, 6], [4, 1, 12]]);
  const model = { ...card.proxyTemplate, upstream: "azure" };
  assert.equal(model.targetModel, card.id);
  const snapshot = compileModelCatalog({ upstreams: config.upstreams, models: [model] });
  const descriptor = resolveModelDescriptor(model.id, snapshot);
  for (const protocol of card.interfaces) {
    const plan = resolveRoutePlan({ routeKey: protocol, model, upstream: config.upstreams[0], descriptor });
    assert.equal(plan.backendRouteKey, protocol);
    assert.equal(plan.targetUrl, `https://example.openai.azure.com/openai/v1/${protocol}`);
  }
  assert.equal(buildModelFromPricingTemplate(card, "azure").pricingRef, card.id);
  assert.match(card.notes.join(" "), /no numeric boundary.*administrator direction/);
});

test("Haiku 5.5 preserves native hosting, thinking controls and cache-inclusive 100K price boundaries", () => {
  const card = listPricingDefinitions().find(definition => definition.id === "claude-haiku-5-5");
  assert.ok(card);
  assert.equal(card.provider, "anthropic");
  assert.equal(card.modelVersion, "2026-10-07");
  assert.equal(card.status, "ga");
  assert.deepEqual(card.hostingModes, ["azure", "anthropic"]);
  assert.equal(card.defaultHostingMode, "azure");
  assert.deepEqual(card.interfaces, ["messages"]);
  assert.deepEqual(card.interfacesByHostingMode, { azure: ["messages"], anthropic: ["messages"] });
  assert.deepEqual([card.contextWindow, card.maxInputTokens, card.maxOutputTokens], [1000000, null, 128000]);
  assert.deepEqual(card.protocolProfiles.messages.thinking.types, ["adaptive", "disabled"]);
  assert.equal(card.protocolProfiles.messages.thinking.default, "adaptive");
  assert.equal(card.protocolProfiles.messages.thinking.validation, "passthrough");
  assert.deepEqual(card.protocolProfiles.messages.reasoning.levels, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(card.protocolProfiles.messages.reasoning.default, "medium");
  assert.equal(card.protocolProfiles.messages.reasoning.validation, "passthrough");
  assert.equal(card.pricing.sourceType, "anthropic-official");
  assert.deepEqual(card.pricing.tiers.map(tier => [
    tier.id, tier.promptTokensBelow ?? null, tier.promptTokensAtLeast ?? null,
    tier.inputPer1mTokens, tier.cachedInputPer1mTokens, tier.cacheWrite5mPer1mTokens,
    tier.cacheWrite1hPer1mTokens, tier.outputPer1mTokens
  ]), [
    ["short <=100K", 100001, null, 0.1, 0.01, 0.125, 0.2, 0.5],
    ["long >100K", null, 100001, 0.5, 0.05, 0.625, 1, 2.5]
  ]);
  const model = { ...card.proxyTemplate, upstream: "azure" };
  assert.equal(model.targetModel, card.id);
  const upstream = { ...config.upstreams[0], routes: { messages: "/anthropic/v1/messages" } };
  const snapshot = compileModelCatalog({ upstreams: [upstream], models: [model] });
  const descriptor = resolveModelDescriptor(model.id, snapshot);
  const plan = resolveRoutePlan({ routeKey: "messages", model, upstream, descriptor });
  assert.equal(plan.backendRouteKey, "messages");
  assert.equal(plan.targetUrl, "https://example.services.ai.azure.com/anthropic/v1/messages");
  assert.equal(buildModelFromPricingTemplate(card, "azure").pricingRef, card.id);
  assert.deepEqual(card.pricingCatalogEntry, card.pricing);
  const policy = compilePricingPolicy(card.pricingCatalogEntry);
  for (const input of [99999, 100000, 100001]) {
    const usage = {
      input_tokens: input - 60, output_tokens: 10, cache_read_input_tokens: 30,
      cache_creation_input_tokens: 30,
      cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 10 }
    };
    const cost = calculateTokenCost(policy, usage, { backendProtocol: "messages" });
    const [inputRate, cacheRate, fiveMinutes, oneHour, outputRate] = input <= 100000
      ? [0.1, 0.01, 0.125, 0.2, 0.5] : [0.5, 0.05, 0.625, 1, 2.5];
    assert.equal(cost.costStatus, "priced");
    assert.equal(cost.counters.inputTokens, input);
    assert.ok(Math.abs(cost.amount - ((input - 60) * inputRate + 30 * cacheRate
      + 20 * fiveMinutes + 10 * oneHour + 10 * outputRate) / 1e6) < 1e-12);
  }
});

test("Sonnet 5.5 preserves native hosting, distinct thinking controls and sourced prices", () => {
  const card = listPricingDefinitions().find(definition => definition.id === "claude-sonnet-5-5");
  assert.ok(card);
  assert.equal(card.provider, "anthropic");
  assert.deepEqual(card.hostingModes, ["azure", "anthropic"]);
  assert.equal(card.defaultHostingMode, "azure");
  assert.deepEqual(card.interfaces, ["messages"]);
  assert.deepEqual([card.contextWindow, card.maxInputTokens, card.maxOutputTokens], [1000000, null, 128000]);
  assert.deepEqual(card.protocolProfiles.messages.thinking.types, ["adaptive", "between_tools"]);
  assert.equal(card.protocolProfiles.messages.thinking.default, "adaptive");
  assert.deepEqual(card.protocolProfiles.messages.reasoning.levels, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(card.protocolProfiles.messages.reasoning.default, "high");
  assert.deepEqual([card.pricing.inputPer1mTokens, card.pricing.cachedInputPer1mTokens, card.pricing.outputPer1mTokens], [2, 0.1, 10]);
  assert.equal(card.proxyTemplate.targetModel, card.id);
  const model = { ...card.proxyTemplate, upstream: "azure" };
  const upstream = { ...config.upstreams[0], routes: { messages: "/anthropic/v1/messages" } };
  const snapshot = compileModelCatalog({ upstreams: [upstream], models: [model] });
  const descriptor = resolveModelDescriptor(model.id, snapshot);
  assert.equal(resolveRoutePlan({ routeKey: "messages", model, upstream, descriptor }).backendRouteKey, "messages");
});

test("GPT-6.1 Terra preserves native routes, verified automatic Azure prices and unknown defaults", () => {
  const card = listPricingDefinitions().find(card => card.id === "gpt-6.1-terra");
  assert.equal(card.provider, "azure-openai");
  assert.equal(card.modelVersion, "2026-10-26");
  assert.deepEqual([card.contextWindow, card.maxInputTokens, card.maxOutputTokens], [1050000, 922000, 128000]);
  assert.equal(card.defaultInterface, "responses");
  assert.equal(card.pricing.status, "published");
  assert.deepEqual(getModelCardPricing(card), card.pricing);
  const model = buildModelFromPricingTemplate(card, "azure", { models: [] });
  assert.equal(model.targetModel, card.id);
  assert.deepEqual(model.routes, { "chat/completions": "responses" });
  const descriptor = resolveModelDescriptor(model.id, compileModelCatalog({ upstreams: config.upstreams, models: [model] }));
  for (const protocol of ["chat/completions", "responses"]) {
    const profile = getDescriptorProtocolProfile(descriptor, protocol).reasoning;
    assert.deepEqual(profile.levels, protocol === "responses"
      ? ["none", "low", "medium", "high", "xhigh", "max"]
      : ["none", "low", "medium", "high", "xhigh"]);
    assert.equal(profile.default, "");
    assert.equal(profile.validation, "passthrough");
    const plan = resolveRoutePlan({ routeKey: protocol, model, upstream: config.upstreams[0], descriptor });
    assert.equal(plan.backendRouteKey, "responses");
    assert.equal(plan.targetUrl, "https://example.openai.azure.com/openai/v1/responses");
  }
  const imported = { access: { pricingCatalog: {} } };
  upsertPricingCatalogEntry(imported, card);
  assert.deepEqual(imported.access.pricingCatalog[card.id], card.pricing);
  const policy = compilePricingPolicy(card.pricing);
  assert.deepEqual(policy.tiers.map(tier => tier.rates), [
    { inputPer1mTokens: 1, cachedInputPer1mTokens: 0.05, cacheWritePer1mTokens: 1.25, outputPer1mTokens: 5 },
    { inputPer1mTokens: 2, cachedInputPer1mTokens: 0.1, cacheWritePer1mTokens: 2.5, outputPer1mTokens: 7.5 }
  ]);
  for (const input of [271999, 272000, 272001]) {
    const tier = policy.tiers[input > 272000 ? 1 : 0];
    const cost = calculateTokenCost(policy, {
      input_tokens: input, output_tokens: 1000,
      input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 2000 }
    }, { backendProtocol: "responses" });
    assert.equal(cost.tier.id, tier.id);
    assert.equal(cost.costStatus, "priced");
    const rates = tier.rates;
    const expected = ((input - 3000) * rates.inputPer1mTokens
      + 1000 * rates.cachedInputPer1mTokens + 2000 * rates.cacheWritePer1mTokens
      + 1000 * rates.outputPer1mTokens) / 1e6;
    assert.ok(Math.abs(cost.amount - expected) < 1e-12);
  }
});

test("DeepSeek 1017 imports the administrator-supplied Foundry target without fabricating deployment facts", () => {
  const card = listPricingDefinitions().find(card => card.id === "DeepSeek-V4.1-Flash-1017");
  assert.equal(card.provider, "fireworks-ai");
  assert.equal(card.modelVersion, null);
  assert.equal(card.status, "unknown");
  assert.deepEqual([card.contextWindow, card.maxInputTokens, card.maxOutputTokens], [null, null, null]);
  assert.deepEqual(card.interfaces, ["chat/completions", "responses"]);
  assert.equal(card.pricing.status, "unavailable");
  assert.equal(getModelCardPricing(card), null);
  const model = buildModelFromPricingTemplate(card, "azure", { models: [] });
  assert.equal(model.targetModel, "FW-Deepseek-v4.1-Flash-1017");
  assert.equal(model.pricingRef, card.id);
  const descriptor = resolveModelDescriptor(model.id, compileModelCatalog({ upstreams: config.upstreams, models: [model] }));
  for (const protocol of card.interfaces) {
    const profile = getDescriptorProtocolProfile(descriptor, protocol).reasoning;
    assert.deepEqual(profile.levels, []);
    assert.equal(profile.default, "");
    assert.equal(profile.validation, "passthrough");
    const plan = resolveRoutePlan({ routeKey: protocol, model, upstream: config.upstreams[0], descriptor });
    assert.equal(plan.backendRouteKey, protocol);
  }
  const imported = {};
  upsertPricingCatalogEntry(imported, card);
  assert.equal(imported.access?.pricingCatalog?.[card.id], undefined);
  assert.equal(listPricingDefinitions().find(card => card.id === "DeepSeek-V4.1-Flash").proxyTemplate.targetModel,
    "FW-DeepSeek-V4.1-Flash");
});

test("GPT-6.1 Sol keeps complete Azure reference profiles and independently sourced model facts", () => {
  const definitions = listPricingDefinitions();
  const card = definitions.find(definition => definition.id === "gpt-6.1-sol");
  assert.ok(card);
  assert.equal(card.provider, "azure-openai");
  assert.equal(card.family, "gpt-6.1");
  assert.equal(card.modelVersion, "2026-09-29");
  assert.equal(card.status, "unknown");
  assert.deepEqual([card.contextWindow, card.maxInputTokens, card.maxOutputTokens], [1050000, 922000, 128000]);
  assert.deepEqual(card.interfaces, ["chat/completions", "responses"]);
  assert.equal(card.defaultInterface, "responses");
  assert.deepEqual(card.inputModalities, ["text", "image"]);
  assert.deepEqual(card.outputModalities, ["text"]);
  assert.deepEqual(card.capabilities, [
    "reasoning", "vision", "function-calling", "structured-outputs", "parallel-tool-calling", "computer-use"
  ]);
  assert.equal(card.sources.reasoning, "https://learn.microsoft.com/azure/foundry/openai/how-to/reasoning#api-and-feature-support");
  assert.equal(card.sources.reasoningDefault, "https://developers.openai.com/api/docs/models/gpt-6.1-sol");
  assert.match(card.notes.join(" "), /administrator-approved GPT-6 Astra\/Luna/);
  assert.match(card.notes.join(" "), /OpenAI.*excludes none and minimal/);
  assert.equal(card.pricing.status, "published");
  assert.deepEqual(card.pricingCatalogEntry, card.pricing);
  assert.equal(card.pricing.inputPer1mTokens, undefined);
  for (const id of ["gpt-6-astra", "gpt-6-luna"]) {
    const reference = definitions.find(definition => definition.id === id);
    assert.deepEqual(card.protocolProfiles, reference.protocolProfiles, `${id}: complete reference profiles`);
  }
  const model = buildModelFromPricingTemplate(card, "azure", { models: [] });
  assert.equal(model.targetModel, "gpt-6.1-sol");
  assert.equal(model.pricingRef, card.id);
  assert.deepEqual(model.routes, { "chat/completions": "responses" });
  const snapshot = compileModelCatalog({ upstreams: config.upstreams, models: [model] });
  const descriptor = resolveModelDescriptor(model.id, snapshot);
  for (const protocol of card.interfaces) {
    const profile = card.protocolProfiles[protocol].reasoning;
    assert.equal(profile.parameter, protocol === "responses" ? "reasoning.effort" : "reasoning_effort");
    assert.equal(profile.default, "medium");
    assert.equal(profile.validation, "passthrough");
    assert.deepEqual(profile.levels, protocol === "responses"
      ? ["none", "low", "medium", "high", "xhigh", "max"]
      : ["none", "low", "medium", "high", "xhigh"]);
    assert.deepEqual(getDescriptorProtocolProfile(descriptor, protocol).reasoning, profile);
    const plan = resolveRoutePlan({ routeKey: protocol, model, upstream: config.upstreams[0], descriptor });
    assert.equal(plan.backendRouteKey, "responses");
    assert.equal(plan.targetUrl, "https://example.openai.azure.com/openai/v1/responses");
  }
  for (const effort of ["none", "low", "medium", "high", "xhigh", "max", "future-effort"]) {
    const converted = chatToResponsesRequest({
      messages: [{ role: "user", content: "hello" }], reasoning_effort: effort
    }, model.targetModel, descriptor);
    assert.equal(converted.reasoning.effort, effort);
  }
  const converted = chatToResponsesRequest({
    messages: [{ role: "user", content: "hello" }]
  }, model.targetModel, descriptor);
  assert.equal(converted.reasoning?.effort, undefined);
});

test("GPT-6.1 Sol Azure retail pricing imports complete rates and selects exact cache-inclusive boundaries", () => {
  const card = listPricingDefinitions().find(definition => definition.id === "gpt-6.1-sol");
  assert.equal(card.pricing.sourceType, "azure-retail-prices-api");
  assert.equal(card.pricing.status, "published");
  assert.equal(card.sources.pricing, "https://prices.azure.com/api/retail/prices");
  assert.equal(card.sources.tiering, "https://developers.openai.com/api/docs/models/gpt-6.1-sol");
  assert.match(card.notes.join(" "), /effective 2026-10-01/);
  assert.deepEqual(card.pricing.tiers.map(tier => [tier.deploymentType, tier.contextClass]), [
    ["global-standard", "short"],
    ["global-standard", "long"]
  ]);
  const importedConfig = { models: [] };
  const model = buildModelFromPricingTemplate(card, "azure", importedConfig);
  importedConfig.models.push(model);
  upsertPricingCatalogEntry(importedConfig, card);
  const importedPricing = getConfiguredPricingEntry(importedConfig, model);
  assert.deepEqual(importedPricing.entry, card.pricingCatalogEntry);
  const policy = compilePricingPolicy(importedPricing.entry);
  assert.deepEqual(policy.tiering, { basis: "inputTokensIncludingCache", method: "whole-request" });
  assert.deepEqual(policy.tiers.map(tier => tier.rates), [
    { inputPer1mTokens: 2, cachedInputPer1mTokens: 0.1, cacheWritePer1mTokens: 2.5, outputPer1mTokens: 10 },
    { inputPer1mTokens: 4, cachedInputPer1mTokens: 0.2, cacheWritePer1mTokens: 5, outputPer1mTokens: 15 }
  ]);
  for (const [input, id, rates] of [
    [271999, "short <=272K", policy.tiers[0].rates],
    [272000, "short <=272K", policy.tiers[0].rates],
    [272001, "long >272K", policy.tiers[1].rates]
  ]) {
    const usage = { input_tokens: input, output_tokens: 1000,
      input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 2000 } };
    const cost = calculateTokenCost(policy, usage, { backendProtocol: "responses" });
    assert.equal(cost.tier.id, id);
    assert.equal(cost.costStatus, "priced");
    const expected = ((input - 3000) * rates.inputPer1mTokens
      + 1000 * rates.cachedInputPer1mTokens + 2000 * rates.cacheWritePer1mTokens
      + 1000 * rates.outputPer1mTokens) / 1e6;
    assert.ok(Math.abs(cost.amount - expected) < 1e-12);
  }
});

test("GPT-6 Luna and Sol cards retain native interfaces, Responses routes, and documented rate policy", () => {
  const bundledDefinitions = listPricingDefinitions();
  for (const id of ["gpt-6-luna", "gpt-6-sol"]) {
    const definition = bundledDefinitions.find((entry) => entry.id === id);
    assert.ok(definition, `${id}: bundled card`);
    assert.equal(definition.modelVersion, "2026-09-22");
    assert.equal(definition.status, "unknown");
    assert.deepEqual(definition.interfaces, ["chat/completions", "responses"]);
    assert.equal(definition.defaultInterface, "responses");
    assert.deepEqual(definition.inputModalities, ["text", "image"]);
    assert.deepEqual(definition.outputModalities, ["text"]);
    assert.deepEqual(definition.protocolProfiles["chat/completions"].reasoning.levels,
      ["none", "low", "medium", "high", "xhigh"]);
    assert.deepEqual(definition.protocolProfiles.responses.reasoning.levels,
      ["none", "low", "medium", "high", "xhigh", "max"]);
    assert.equal(definition.proxyTemplate.targetModel, id);
    assert.equal(definition.proxyTemplate.pricingRef, id);
    assert.deepEqual(definition.proxyTemplate.routes, { "chat/completions": "responses" });

    const model = { ...definition.proxyTemplate, upstream: "azure" };
    const snapshot = compileModelCatalog({ upstreams: config.upstreams, models: [model] }, bundledDefinitions);
    const descriptor = resolveModelDescriptor(id, snapshot);
    for (const routeKey of definition.interfaces) {
      const plan = resolveRoutePlan({ routeKey, model, upstream: config.upstreams[0], descriptor });
      assert.equal(plan.backendRouteKey, "responses");
      assert.equal(plan.targetUrl, "https://example.openai.azure.com/openai/v1/responses");
    }
  }
});

test("GPT-5.5+ templates default to Responses and route Chat to Responses without overriding explicit bindings", () => {
  const bundledDefinitions = listPricingDefinitions();
  const cards = bundledDefinitions.filter((definition) => {
    const version = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/.exec(definition.id);
    return version
      && (Number(version[1]) > 5 || (Number(version[1]) === 5 && Number(version[2] || 0) >= 5))
      && definition.interfaces.includes("responses")
      && definition.supportsProxyTemplate;
  });
  assert.ok(cards.length > 0);

  for (const card of cards) {
    assert.equal(card.defaultInterface, "responses", card.id);
    assert.equal(card.proxyTemplate.routes["chat/completions"], "responses", card.id);
    const model = buildModelFromPricingTemplate(card, "azure", { models: [] });
    assert.equal(model.routes["chat/completions"], "responses", `${card.id}: admin import`);
    const snapshot = compileModelCatalog({ upstreams: config.upstreams, models: [model] }, bundledDefinitions);
    const descriptor = resolveModelDescriptor(model.id, snapshot);
    assert.deepEqual(descriptor.interfaces, card.interfaces, `${card.id}: native interfaces`);
    assert.equal(descriptor.defaultInterface, "responses", card.id);
    assert.deepEqual(getConfiguredModelBindingIssues({ upstreams: config.upstreams, models: [model] }, snapshot), []);
    for (const routeKey of ["chat/completions", "responses"]) {
      const plan = resolveRoutePlan({ routeKey, model, upstream: config.upstreams[0], descriptor });
      assert.equal(plan.backendRouteKey, "responses", `${card.id}: ${routeKey}`);
      assert.equal(plan.targetUrl, "https://example.openai.azure.com/openai/v1/responses", card.id);
    }
    if (card.interfaces.includes("chat/completions")) {
      const explicitModel = { ...model, routes: { ...model.routes, "chat/completions": "chat/completions" } };
      const plan = resolveRoutePlan({
        routeKey: "chat/completions", model: explicitModel, upstream: config.upstreams[0], descriptor
      });
      assert.equal(plan.backendRouteKey, "chat/completions", `${card.id}: explicit native binding`);
      assert.equal(plan.targetUrl, "https://example.openai.azure.com/openai/v1/chat/completions", card.id);
    }
  }

  const olderCard = bundledDefinitions.find((definition) => definition.id === "gpt-5.4");
  const olderModel = buildModelFromPricingTemplate(olderCard, "azure", { models: [] });
  const olderSnapshot = compileModelCatalog({ upstreams: config.upstreams, models: [olderModel] }, bundledDefinitions);
  const olderDescriptor = resolveModelDescriptor(olderModel.id, olderSnapshot);
  const olderPlan = resolveRoutePlan({
    routeKey: "chat/completions", model: olderModel, upstream: config.upstreams[0], descriptor: olderDescriptor
  });
  assert.equal(olderPlan.backendRouteKey, "chat/completions");
  assert.equal(olderPlan.targetUrl, "https://example.openai.azure.com/openai/v1/chat/completions");
});

test("GPT-5.6 Standard cards match the supplied short/long cache-write price table", () => {
  const definitionsById = new Map(listPricingDefinitions().map((entry) => [entry.id, entry]));
  const priceFields = ["inputPer1mTokens", "cachedInputPer1mTokens", "cacheWritePer1mTokens", "outputPer1mTokens"];
  for (const [id, expected] of [
    ["gpt-5.6-sol", [[4, 0.4, 5, 20], [8, 0.8, 10, 30]]],
    ["gpt-5.6-terra", [[2, 0.2, 2.5, 12], [4, 0.4, 5, 18]]],
    ["gpt-5.6-luna", [[0.2, 0.02, 0.25, 1.2], [0.4, 0.04, 0.5, 1.8]]]
  ]) {
    const definition = definitionsById.get(id);
    assert.deepEqual(priceFields.map((field) => definition.pricing.tiers[0][field]), expected[0], id);
    for (const pricing of [definition.pricing, definition.pricingCatalogEntry]) {
      assert.deepEqual(pricing.tiering, { basis: "inputTokensIncludingCache", method: "whole-request" });
      assert.deepEqual(pricing.tiers.map((tier) => priceFields.map((field) => tier[field])), expected, id);
      assert.equal(pricing.tiers[0].promptTokensBelow, 272001);
      assert.equal(pricing.tiers[1].promptTokensAtLeast, 272001);
    }
  }
});

test("MAI routing preserves legacy bindings and explicit upstream overrides", () => {
  const bundledDefinitions = listPricingDefinitions();
  const definition = bundledDefinitions.find((entry) => entry.id === "mai-image-2.6");
  for (const scenario of [
    { routes: {}, expected: "https://example.services.ai.azure.com/mai/v1/images/generations" },
    { routes: { "openai-image": "/openai/v1/images/generations" }, expected: "https://example.services.ai.azure.com/mai/v1/images/generations" },
    { routes: { "openai-image": "/mai/v1/images/generations?custom=1" }, expected: "https://example.services.ai.azure.com/mai/v1/images/generations?custom=1" },
    { routes: { "mai-image": "/custom/images/generations" }, expected: "https://example.services.ai.azure.com/custom/images/generations" },
    { routes: {}, hostType: "openai", expected: "https://example.openai.azure.com/mai/v1/images/generations" },
    { routes: {}, baseUrl: "https://gateway.example/", expected: "https://gateway.example/mai/v1/images/generations" }
  ]) {
    const model = { ...definition.proxyTemplate, upstream: "azure", routes: { "*": "openai-image" } };
    const upstream = { ...config.upstreams[0], ...scenario };
    const snapshot = compileModelCatalog({ upstreams: [upstream], models: [model] }, bundledDefinitions);
    const descriptor = resolveModelDescriptor(model.id, snapshot);
    assert.equal(resolveRoutePlan({ routeKey: "images/generations", model, upstream, descriptor }).targetUrl, scenario.expected);
    assert.deepEqual(getConfiguredModelBindingIssues({ upstreams: [upstream], models: [model] }, snapshot), []);
  }
});

test("MAI pricing templates produce dedicated upstream and model routes", () => {
  for (const definition of listPricingDefinitions().filter((entry) => entry.id.startsWith("mai-image-"))) {
    const upstream = buildUpstreamFromPricingTemplate(definition, "mai");
    const model = buildModelFromPricingTemplate(definition, "mai", { models: [] });
    assert.equal(upstream.routes["mai-image"], "/mai/v1/images/generations");
    assert.equal(model.routes["*"], "mai-image");
    assert.equal(upstream.routes["chat/completions"], "/openai/v1/chat/completions");
  }
});

test("MAI Thinking templates and default route use the native Foundry Chat endpoint", () => {
  const bundledDefinitions = listPricingDefinitions();
  const definition = bundledDefinitions.find((entry) => entry.id === "mai-thinking-1");
  assert.ok(definition, "MAI Thinking must have a bundled model card");
  assert.deepEqual(definition.interfaces, ["chat/completions"]);
  const template = buildUpstreamFromPricingTemplate(definition, "mai");
  assert.equal(template.routes["mai-chat"], "/mai/v1/chat/completions");
  for (const routes of [definition.proxyTemplate.routes, {}]) {
    const model = { ...definition.proxyTemplate, upstream: "azure", targetModel: "reasoning-deployment", routes };
    const upstream = config.upstreams[0];
    const snapshot = compileModelCatalog({ upstreams: [upstream], models: [model] }, bundledDefinitions);
    const descriptor = resolveModelDescriptor(model.id, snapshot);
    const plan = resolveRoutePlan({ routeKey: "chat/completions", model, upstream, descriptor });
    assert.equal(plan.targetUrl, "https://example.services.ai.azure.com/mai/v1/chat/completions");
    assert.equal(plan.backendRouteKey, "chat/completions");
    const explicit = resolveRoutePlan({ routeKey: "chat/completions", model: { ...model, routes: { "*": "chat/completions" } }, upstream, descriptor });
    assert.equal(explicit.targetUrl, "https://example.openai.azure.com/openai/v1/chat/completions");
  }
});

test("MAI Speech templates select native paths without OpenAI deployment routing", () => {
  const bundledDefinitions = listPricingDefinitions();
  for (const id of ["mai-voice-2.1", "mai-voice-2.1-flash", "mai-transcribe-2", "mai-transcribe-2.5"]) {
    const definition = bundledDefinitions.find(entry => entry.id === id);
    assert.ok(definition, id);
    if (id === "mai-transcribe-2.5") {
      const imported = buildModelFromPricingTemplate(definition, "speech", { models: [] });
      assert.equal(imported.targetModel, "MAI-Transcribe-2.5");
      assert.equal(imported.pricingRef, id);
      assert.equal(definition.pricing.billingIncrementSeconds, 1);
      assert.equal(definition.pricing.perSecond, 0.10 / 3600);
    }
    const routeKey = definition.interfaces[0];
    const expectedPath = routeKey === "audio/speech" ? "/cognitiveservices/v1"
      : "/speechtotext/transcriptions:transcribe?api-version=2025-10-15";
    const template = buildUpstreamFromPricingTemplate(definition, "speech");
    assert.equal(template.routes[definition.proxyTemplate.routes[routeKey]], expectedPath);
    for (const routes of [definition.proxyTemplate.routes, {}]) {
      const model = { ...definition.proxyTemplate, upstream: "speech", routes };
      const upstream = { ...template, name: "speech", baseUrl: "https://resource.cognitiveservices.azure.com", routes: {} };
      const snapshot = compileModelCatalog({ upstreams: [upstream], models: [model] }, bundledDefinitions);
      const descriptor = resolveModelDescriptor(model.id, snapshot);
      const plan = resolveRoutePlan({ routeKey, model, upstream, descriptor });
      assert.equal(plan.targetUrl, `https://resource.cognitiveservices.azure.com${expectedPath}`);
      assert.equal(plan.backendRouteKey, routeKey);
      assert.deepEqual(descriptor.proxyAdapters, { responses: routeKey === "audio/speech" ? "azure-speech-synthesize" : "azure-speech-transcribe" });
      assert.equal(descriptor.interfaces.includes("responses"), false);
      assert.deepEqual(definition.pricingCatalogEntry, definition.pricing);
    }
  }
});

test("Realtime templates default to Azure native paths and retain explicit OpenAI overrides", () => {
  const definitions = listPricingDefinitions();
  for (const [id, routeKey, pathname] of [
    ["gpt-realtime-2", "realtime", "/v1/realtime"],
    ["gpt-realtime-whisper", "realtime/transcription_sessions", "/v1/realtime"],
    ["gpt-realtime-translate", "realtime/translations", "/v1/realtime/translations"]
  ]) {
    const definition = definitions.find(item => item.id === id);
    const upstream = buildUpstreamFromPricingTemplate(definition, "voice-provider");
    assert.equal(upstream.provider, "azure-openai");
    upstream.baseUrl = "https://example.openai.azure.com";
    const model = buildModelFromPricingTemplate(definition, upstream.name, { models: [] });
    model.id = `public-${id}`;
    model.targetModel = "deployment";
    const config = { upstreams: [upstream], models: [model] };
    installModelCatalogSnapshot(compileModelCatalog(config, definitions));
    const transcription = routeKey === "realtime/transcription_sessions";
    const binding = resolveRealtimeBinding(config, {}, model.id, routeKey, transcription);
    assert.equal(binding.targetUrl.toString(), `wss://example.openai.azure.com/openai${pathname}?${transcription ? "intent=transcription" : "model=deployment"}`);
    upstream.provider = "openai";
    upstream.baseUrl = "https://api.openai.com";
    upstream.routes[routeKey] = `${pathname}${transcription ? "?intent=transcription" : ""}`;
    const direct = resolveRealtimeBinding(config, {}, model.id, routeKey, transcription);
    assert.equal(direct.targetUrl.toString(), `wss://api.openai.com${pathname}?${transcription ? "intent=transcription" : "model=deployment"}`);
  }
});

test("Model Catalog compiler resolves exact model facts and protocol defaults", () => {
  const snapshot = compileModelCatalog(config, definitions);
  installModelCatalogSnapshot(snapshot);

  const matched = resolveModelDescriptor("public-gpt", snapshot);
  assert.equal(matched.catalogMatched, true);
  assert.equal(matched.catalogId, "gpt-special");
  assert.equal(matched.defaultInterface, "responses");
  assert.deepEqual(matched.capabilities, ["reasoning", "vision"]);
  assert.deepEqual(matched.tokenLimits, {
    contextWindow: 1050000,
    maxInputTokens: 922000,
    maxOutputTokens: 128000
  });
  assert.deepEqual(getDescriptorProtocolProfile(matched, "responses").reasoning.levels, ["low", "medium", "high", "xhigh"]);
  assert.equal(resolveModelDescriptor("gpt-special-alias", snapshot), matched);

  const unknown = resolveModelDescriptor("unknown-model", snapshot);
  assert.equal(unknown.catalogMatched, false);
  assert.deepEqual(unknown.tokenLimits, {
    contextWindow: null,
    maxInputTokens: null,
    maxOutputTokens: null
  });
  assert.equal(getDescriptorProtocolProfile(unknown, "responses"), getDefaultProtocolProfile("responses"));
  assert.ok(snapshot.generation > 0);
  assert.equal(snapshot.modelCount, 2);
});

test("capability views use one snapshot for effective models and upstream summaries without changing configuration", () => {
  const viewConfig = { ...config, models: [
    { ...config.models[0], capabilities: ["reasoning"] },
    { ...config.models[1], capabilities: ["function-calling"] },
    { id: "undeclared", upstream: "azure" }
  ] };
  const original = structuredClone(viewConfig);
  const snapshot = compileModelCatalog(viewConfig, definitions);
  const view = getModelCapabilityView(viewConfig, snapshot);
  assert.equal(view.sourceDigest, snapshot.sourceDigest);
  assert.deepEqual(view.models.map(model => [model.source, model.configurationMismatch]), [
    ["catalog", true], ["model-config", false], ["none", false]
  ]);
  assert.deepEqual(view.models[0].capabilities, ["reasoning", "vision"]);
  assert.deepEqual(view.models[0].configuredCapabilities, ["reasoning"]);
  assert.deepEqual(view.upstreams, [{ name: "azure", capabilities: ["reasoning", "vision", "function-calling"] }]);
  assert.deepEqual(viewConfig, original);
  const updated = compileModelCatalog(viewConfig, [{ ...definitions[0], capabilities: ["structured-outputs"] }]);
  assert.deepEqual(getModelCapabilityView(viewConfig, updated).upstreams[0].capabilities, ["structured-outputs", "function-calling"]);
  assert.deepEqual(getModelCapabilityView(viewConfig, snapshot).models[0].capabilities, ["reasoning", "vision"]);
});

test("Model Catalog capability omissions and future labels do not become native route or request gates", () => {
  const model = config.models[0];
  const catalogConfig = { ...config, models: [model] };
  for (const capabilities of [undefined, [], ["future-feature", "tool-calling"]]) {
    const definition = { ...definitions[0] };
    if (capabilities === undefined) delete definition.capabilities;
    else definition.capabilities = capabilities;
    const snapshot = compileModelCatalog(catalogConfig, [definition]);
    const descriptor = resolveModelDescriptor(model.id, snapshot);
    assert.deepEqual(descriptor.capabilities, capabilities || []);
    assert.deepEqual(getConfiguredModelBindingIssues(catalogConfig, snapshot), []);
    assert.deepEqual(getDescriptorProtocolProfile(descriptor, "responses"), definition.protocolProfiles.responses);
    const plan = resolveRoutePlan({ routeKey: "chat/completions", model, upstream: config.upstreams[0], descriptor });
    assert.equal(plan.backendRouteKey, "chat/completions");
    assert.equal(plan.targetUrl, "https://example.openai.azure.com/openai/v1/chat/completions");
    const request = chatToResponsesRequest({
      messages: [{ role: "user", content: "hello" }],
      reasoning_effort: "future",
      tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
      parallel_tool_calls: true
    }, model.targetModel, descriptor);
    assert.equal(request.reasoning.effort, "future");
    assert.equal(request.tools[0].name, "lookup");
    assert.equal(request.parallel_tool_calls, true);
  }
});

test("preview catalog reuses unchanged compilation and invalidates on catalog or binding changes", () => {
  const draft = structuredClone(config);
  const cards = structuredClone(definitions);
  const first = compileModelCatalogPreview(draft, cards);
  draft.server = { port: 4321 };
  assert.equal(compileModelCatalogPreview(draft, cards), first);
  draft.models[0].targetModel = "other-deployment";
  const changedModel = compileModelCatalogPreview(draft, cards);
  assert.notEqual(changedModel, first);
  assert.equal(resolveModelDescriptor("public-gpt", changedModel).targetModel, "other-deployment");
  cards[0].capabilities = ["reasoning"];
  const changedCard = compileModelCatalogPreview(draft, cards);
  assert.notEqual(changedCard, changedModel);
  assert.deepEqual(resolveModelDescriptor("public-gpt", changedCard).capabilities, ["reasoning"]);
});

test("invalid proxy adapters cannot activate a catalog or masquerade as native interfaces", () => {
  const snapshot = installModelCatalogSnapshot(compileModelCatalog(config, definitions));
  const transaction = createModelCatalogSyncTransaction(() => config, getConfiguredModelBindingIssues);
  for (const proxyAdapters of [[], "speech", { responses: "https://external.example" }, { messages: "azure-speech-transcribe" },
    { responses: "azure-speech-transcribe" }, { responses: "azure-speech-synthesize" }]) {
    assert.throws(() => transaction.prepare([{ ...definitions[0], proxyAdapters }]), /proxyAdapters/);
    assert.equal(resolveModelDescriptor("public-gpt"), resolveModelDescriptor("public-gpt", snapshot));
  }
});

test("Model Catalog compiler rejects ambiguous aliases", () => {
  assert.throws(() => compileModelCatalog(config, [
    { ...definitions[0], id: "first", aliases: ["shared"] },
    { ...definitions[0], id: "second", aliases: ["shared"] }
  ]), /alias collision for shared/);
});

test("Model Catalog compiler rejects inconsistent token limits", () => {
  assert.throws(
    () => compileModelCatalog(config, [{
      ...definitions[0],
      contextWindow: 128000,
      maxInputTokens: 256000
    }]),
    /maxInputTokens must not exceed contextWindow/
  );
});

test("Model Catalog digest is deterministic across definition order", () => {
  const first = { ...definitions[0], id: "first", aliases: [] };
  const second = { ...definitions[0], id: "second", aliases: [] };
  const left = compileModelCatalog(config, [first, second]);
  const right = compileModelCatalog(config, [second, first]);
  assert.equal(left.sourceDigest, right.sourceDigest);
});

test("Model Catalog sync validates candidates and commits against the latest config", () => {
  let currentConfig = {
    ...config,
    models: [config.models[0]]
  };
  const transaction = createModelCatalogSyncTransaction(
    () => currentConfig,
    getConfiguredModelBindingIssues
  );
  const prepared = transaction.prepare(definitions);

  currentConfig = {
    ...config,
    models: [{ id: "latest-public-gpt", targetModel: "gpt-special", pricingRef: "gpt-special", upstream: "azure" }]
  };
  const snapshot = transaction.commit(prepared);

  assert.equal(resolveModelDescriptor("public-gpt", snapshot), null);
  assert.equal(resolveModelDescriptor("latest-public-gpt", snapshot)?.catalogId, "gpt-special");
});

test("model binding validation uses the candidate catalog snapshot", () => {
  const candidateConfig = {
    upstreams: [{
      name: "azure",
      provider: "azure-openai",
      baseUrl: "https://example.openai.azure.com/",
      routes: { "images/generations": "/openai/v1/images/generations" }
    }],
    models: [{
      id: "image-model",
      pricingRef: "candidate-image",
      upstream: "azure",
      routes: { "images/generations": "openai-image" }
    }],
    routing: { routeProfiles: { imageGenerations: { enabled: true } } },
    media: { generation: { enabled: true } }
  };
  const candidateSnapshot = compileModelCatalog(candidateConfig, [{
    id: "candidate-image",
    provider: "black-forest-labs",
    interfaces: ["images/generations"],
    capabilities: ["image-generation"]
  }]);

  assert.match(
    getConfiguredModelBindingIssues(candidateConfig, candidateSnapshot)[0]?.message || "",
    /route target "openai-image".*candidate-image/
  );
});

test("model route bindings are constrained by their Catalog definition", () => {
  const routeConfig = {
    upstreams: [{
      name: "azure",
      provider: "azure-openai",
      baseUrl: "https://example.openai.azure.com/",
      routes: {
        "chat/completions": "/openai/v1/chat/completions",
        responses: "/openai/v1/responses",
        messages: "/openai/v1/messages",
        "images/generations": "/openai/v1/images/generations",
        "openai-image": "/openai/deployments/{deployment}/images/generations",
        "audio/transcriptions": "/openai/v1/audio/transcriptions"
      }
    }],
    models: [
      {
        id: "unknown-public",
        pricingRef: "missing-catalog-model",
        upstream: "azure",
        routes: {}
      },
      {
        id: "text-public",
        pricingRef: "catalog-text",
        upstream: "azure",
        routes: { "chat/completions": "messages" }
      },
      {
        id: "typo-source-public",
        pricingRef: "catalog-text",
        upstream: "azure",
        routes: { responsez: "responses" }
      },
      {
        id: "direct-path-public",
        pricingRef: "catalog-text",
        upstream: "azure",
        routes: { responses: "/openai/v1/responses" }
      },
      {
        id: "image-public",
        pricingRef: "catalog-image",
        upstream: "azure",
        routes: { "images/generations": "openai-image" }
      },
      {
        id: "audio-public",
        pricingRef: "catalog-audio",
        upstream: "azure",
        routes: { "audio/transcriptions": "audio/transcriptions" }
      },
      {
        id: "hosted-audio-public",
        pricingRef: "catalog-hosted-audio",
        hostingMode: "azure",
        upstream: "azure",
        routes: { "audio/transcriptions": "audio/transcriptions" }
      },
      {
        id: "mixed-public",
        pricingRef: "catalog-mixed",
        upstream: "azure",
        routes: { "images/generations": "responses" }
      }
    ]
  };
  const routeDefinitions = [
    {
      id: "catalog-text",
      provider: "azure-openai",
      interfaces: ["chat/completions", "responses"],
      defaultInterface: "responses",
      capabilities: ["reasoning"]
    },
    {
      id: "catalog-image",
      provider: "azure-openai",
      interfaces: ["images/generations"],
      capabilities: ["image-generation"],
      proxyTemplate: { routes: { "*": "openai-image" } }
    },
    {
      id: "catalog-audio",
      provider: "azure-openai",
      interfaces: ["audio/transcriptions"],
      capabilities: ["transcription"]
    },
    {
      id: "catalog-hosted-audio",
      provider: "custom",
      interfaces: ["realtime"],
      interfacesByHostingMode: { azure: ["audio/transcriptions"] },
      capabilities: ["transcription"]
    },
    {
      id: "catalog-mixed",
      provider: "azure-openai",
      interfaces: ["images/generations", "responses"],
      capabilities: ["image-generation", "reasoning"]
    }
  ];
  const snapshot = compileModelCatalog(routeConfig, routeDefinitions);
  const issues = getConfiguredModelBindingIssues(routeConfig, snapshot);

  assert.match(
    issues.find((issue) => issue.modelId === "unknown-public")?.message || "",
    /missing-catalog-model.*Model Catalog/
  );
  assert.match(
    issues.find((issue) => issue.modelId === "text-public")?.message || "",
    /route target "messages".*catalog-text.*chat\/completions.*responses/
  );
  assert.match(
    issues.find((issue) => issue.modelId === "typo-source-public")?.message || "",
    /route source "responsez".*Model Catalog/
  );
  assert.match(
    issues.find((issue) => issue.modelId === "direct-path-public")?.message || "",
    /route target "\/openai\/v1\/responses".*catalog-text/
  );
  assert.equal(issues.some((issue) => issue.modelId === "image-public"), false);
  assert.equal(issues.some((issue) => issue.modelId === "audio-public"), false);
  assert.equal(issues.some((issue) => issue.modelId === "hosted-audio-public"), false);
  assert.match(
    issues.find((issue) => issue.modelId === "mixed-public")?.message || "",
    /does not support route conversion from images\/generations to responses/
  );

  const upstream = routeConfig.upstreams[0];
  assert.throws(() => resolveRoutePlan({
    routeKey: "chat/completions",
    model: routeConfig.models.find((model) => model.id === "text-public"),
    upstream,
    descriptor: resolveModelDescriptor("text-public", snapshot)
  }), /does not allow route target messages/);
  assert.throws(() => resolveRoutePlan({
    routeKey: "responses",
    model: routeConfig.models.find((model) => model.id === "direct-path-public"),
    upstream,
    descriptor: resolveModelDescriptor("direct-path-public", snapshot)
  }), /Direct model route paths are not supported/);
  assert.throws(() => resolveRoutePlan({
    routeKey: "images/generations",
    model: routeConfig.models.find((model) => model.id === "mixed-public"),
    upstream,
    descriptor: resolveModelDescriptor("mixed-public", snapshot)
  }), /does not support route conversion from images\/generations to responses/);
});

test("model validation skips probes for Catalog interfaces without a probe payload", async () => {
  const audioConfig = {
    upstreams: [{
      name: "azure",
      provider: "azure-openai",
      baseUrl: "https://example.openai.azure.com/",
      routes: { "audio/transcriptions": "/openai/v1/audio/transcriptions" }
    }],
    models: [{
      id: "audio-public",
      pricingRef: "catalog-audio",
      upstream: "azure"
    }]
  };
  installModelCatalogSnapshot(compileModelCatalog(audioConfig, [{
    id: "catalog-audio",
    provider: "azure-openai",
    interfaces: ["audio/transcriptions"],
    capabilities: ["transcription"]
  }]));
  const previousFetch = globalThis.fetch;
  let upstreamCalls = 0;
  globalThis.fetch = async () => {
    upstreamCalls += 1;
    return new Response(null, { status: 200 });
  };

  try {
    const result = await validateConfiguredModels(audioConfig, { probe: true });
    assert.equal(result.items[0]?.state, "skipped");
    assert.equal(result.items[0]?.probe?.errorCode, "MODEL_VALIDATION_PROBE_UNSUPPORTED");
    assert.equal(upstreamCalls, 0);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("final upstream URLs cannot resolve outside the model Catalog interfaces", () => {
  const mismatchConfig = {
    upstreams: [{
      name: "azure",
      provider: "azure-openai",
      baseUrl: "https://example.openai.azure.com/",
      routes: { responses: "/openai/v1/chat/completions" }
    }],
    models: [{
      id: "responses-only-public",
      pricingRef: "responses-only",
      upstream: "azure"
    }]
  };
  const snapshot = compileModelCatalog(mismatchConfig, [
    {
      id: "responses-only",
      provider: "azure-openai",
      interfaces: ["responses"],
      capabilities: ["reasoning"]
    },
    {
      id: "foreign-nested-interface",
      provider: "custom",
      interfaces: ["vendor/responses"],
      capabilities: []
    }
  ]);

  assert.match(
    getConfiguredModelBindingIssues(mismatchConfig, snapshot)[0]?.message || "",
    /responses-only.*final backend route chat\/completions.*allowed interfaces: responses/
  );

  const foreignSuffixConfig = structuredClone(mismatchConfig);
  foreignSuffixConfig.upstreams[0].routes.responses = "/v1/vendor/responses";
  const foreignSuffixSnapshot = compileModelCatalog(foreignSuffixConfig, [
    {
      id: "responses-only",
      provider: "azure-openai",
      interfaces: ["responses"],
      capabilities: ["reasoning"]
    },
    {
      id: "foreign-nested-interface",
      provider: "custom",
      interfaces: ["vendor/responses"],
      capabilities: []
    }
  ]);
  assert.match(
    getConfiguredModelBindingIssues(foreignSuffixConfig, foreignSuffixSnapshot)[0]?.message || "",
    /responses-only.*final backend route vendor\/responses.*allowed interfaces: responses/
  );

  const partialMismatchConfig = {
    upstreams: [{
      name: "azure",
      provider: "azure-openai",
      baseUrl: "https://example.openai.azure.com/",
      routes: {
        "chat/completions": "/openai/v1/unknown-chat",
        responses: "/openai/v1/responses"
      }
    }],
    models: [{
      id: "dual-public",
      pricingRef: "dual-model",
      upstream: "azure"
    }]
  };
  const partialSnapshot = compileModelCatalog(partialMismatchConfig, [{
    id: "dual-model",
    provider: "azure-openai",
    interfaces: ["chat/completions", "responses"],
    defaultInterface: "responses",
    capabilities: ["reasoning"]
  }]);

  assert.match(
    getConfiguredModelBindingIssues(partialMismatchConfig, partialSnapshot)[0]?.message || "",
    /chat\/completions.*final backend route unknown/
  );

  const nestedInterfaceConfig = {
    upstreams: [{
      name: "custom",
      provider: "custom",
      baseUrl: "https://example.test/",
      routes: { "vendor/responses": "/v1/vendor/responses" }
    }],
    models: [{
      id: "nested-interface-public",
      pricingRef: "nested-interface",
      upstream: "custom"
    }]
  };
  const nestedInterfaceSnapshot = compileModelCatalog(nestedInterfaceConfig, [{
    id: "nested-interface",
    provider: "custom",
    interfaces: ["vendor/responses"],
    capabilities: []
  }]);
  const nestedDescriptor = resolveModelDescriptor("nested-interface-public", nestedInterfaceSnapshot);

  assert.equal(getConfiguredModelBindingIssues(nestedInterfaceConfig, nestedInterfaceSnapshot).length, 0);
  assert.equal(resolveRoutePlan({
    routeKey: "vendor/responses",
    model: nestedInterfaceConfig.models[0],
    upstream: nestedInterfaceConfig.upstreams[0],
    descriptor: nestedDescriptor
  }).backendRouteKey, "vendor/responses");
});

test("Anthropic text defaults prefer Messages across hosts without overriding explicit routes or hosting evidence", () => {
  const definition = { id: "multi", provider: "anthropic", interfaces: ["messages", "responses", "chat/completions"],
    interfacesByHostingMode: { chat: ["chat/completions"] } };
  for (const provider of ["azure-openai", "anthropic", "openai"]) {
    const upstream = { name: "test", provider, baseUrl: "https://example.test/",
      routes: { messages: "/v1/messages", responses: "/v1/responses", "chat/completions": "/v1/chat/completions" } };
    const plan = (routeKey, fields = {}) => {
      const model = { id: "public", upstream: "test", pricingRef: "multi", ...fields };
      const snapshot = compileModelCatalog({ upstreams: [upstream], models: [model] }, [definition]);
      return resolveRoutePlan({ routeKey, model, upstream, descriptor: resolveModelDescriptor("public", snapshot) });
    };
    for (const route of definition.interfaces) assert.equal(plan(route).targetUrl, "https://example.test/v1/messages");
    assert.equal(plan("responses", { routes: { responses: "responses" } }).backendRouteKey, "responses");
    assert.equal(plan("responses", { hostingMode: "chat" }).backendRouteKey, "chat/completions");
  }
});

test("fallback routing honors the catalog default interface", () => {
  const routeConfig = {
    upstreams: [{ name: "azure", provider: "azure-openai" }],
    models: [{ id: "dual-protocol", pricingRef: "dual-protocol", upstream: "azure" }]
  };
  const snapshot = compileModelCatalog(routeConfig, [{
    id: "dual-protocol",
    provider: "azure-openai",
    interfaces: ["chat/completions", "responses"],
    defaultInterface: "chat/completions",
    capabilities: ["reasoning"]
  }]);
  const descriptor = resolveModelDescriptor("dual-protocol", snapshot);

  assert.equal(
    resolveEffectiveRouteKey("messages", routeConfig.models[0], routeConfig.upstreams[0], null, descriptor),
    "chat/completions"
  );

  const hostedConfig = {
    upstreams: [{ name: "azure", provider: "azure-openai" }],
    models: [{ id: "hosted-model", pricingRef: "hosted-model", upstream: "azure" }]
  };
  const hostedSnapshot = compileModelCatalog(hostedConfig, [{
    id: "hosted-model",
    provider: "custom",
    defaultHostingMode: "azure",
    interfaces: ["chat/completions", "messages"],
    interfacesByHostingMode: { azure: ["messages"] },
    defaultInterface: "messages",
    capabilities: ["reasoning"]
  }]);
  const hostedDescriptor = resolveModelDescriptor("hosted-model", hostedSnapshot);
  assert.equal(hostedDescriptor.hostingMode, "azure");
  assert.deepEqual(hostedDescriptor.interfaces, ["messages"]);
  assert.equal(
    resolveEffectiveRouteKey("chat/completions", hostedConfig.models[0], hostedConfig.upstreams[0], null, hostedDescriptor),
    "messages"
  );
});

test("bundled Model Router template sends Responses through Chat while keeping native Responses available", () => {
  const definition = listPricingDefinitions().find((item) => item.id === "model-router");
  assert.ok(definition, "Expected bundled model-router definition");
  assert.deepEqual(definition.interfaces, ["chat/completions", "responses"]);
  assert.equal(definition.defaultInterface, "chat/completions");
  assert.deepEqual(definition.proxyTemplate?.routes, {
    messages: "chat/completions",
    responses: "chat/completions"
  });

  const routeConfig = {
    upstreams: [{
      name: "azure",
      provider: "azure-openai",
      baseUrl: "https://example.openai.azure.com/",
      routes: {
        "chat/completions": "/openai/v1/chat/completions",
        responses: "/openai/v1/responses"
      }
    }],
    models: [{
      id: "model-router",
      targetModel: "model-router",
      pricingRef: "model-router",
      upstream: "azure",
      routes: { ...definition.proxyTemplate.routes }
    }]
  };
  const snapshot = compileModelCatalog(routeConfig, [definition]);
  const descriptor = resolveModelDescriptor("model-router", snapshot);

  const chatPlan = resolveRoutePlan({
    routeKey: "chat/completions",
    model: routeConfig.models[0],
    upstream: routeConfig.upstreams[0],
    descriptor
  });
  assert.equal(chatPlan.backendRouteKey, "chat/completions");
  assert.equal(new URL(chatPlan.targetUrl).pathname, "/openai/v1/chat/completions");

  const responsesPlan = resolveRoutePlan({
    routeKey: "responses",
    model: routeConfig.models[0],
    upstream: routeConfig.upstreams[0],
    descriptor
  });
  assert.equal(responsesPlan.backendRouteKey, "chat/completions");
  assert.equal(new URL(responsesPlan.targetUrl).pathname, "/openai/v1/chat/completions");

  const messagesPlan = resolveRoutePlan({
    routeKey: "messages",
    model: routeConfig.models[0],
    upstream: routeConfig.upstreams[0],
    descriptor
  });
  assert.equal(messagesPlan.backendRouteKey, "chat/completions");

  routeConfig.models[0].routes = {};
  const nativeChatPlan = resolveRoutePlan({
    routeKey: "chat/completions",
    model: routeConfig.models[0],
    upstream: routeConfig.upstreams[0],
    descriptor
  });
  const nativeResponsesPlan = resolveRoutePlan({
    routeKey: "responses",
    model: routeConfig.models[0],
    upstream: routeConfig.upstreams[0],
    descriptor
  });
  assert.equal(nativeChatPlan.backendRouteKey, "chat/completions");
  assert.equal(nativeResponsesPlan.backendRouteKey, "responses");
});

test("request converters honor catalog parameter paths, aliases, and thinking defaults", () => {
  const conversionConfig = {
    upstreams: [{ name: "provider", provider: "custom" }],
    models: [{ id: "custom-reasoning", pricingRef: "custom-reasoning", upstream: "provider" }]
  };
  const snapshot = compileModelCatalog(conversionConfig, [{
    id: "custom-reasoning",
    provider: "custom",
    interfaces: ["chat/completions", "responses", "messages"],
    capabilities: ["reasoning"],
    protocolProfiles: {
      "chat/completions": {
        reasoning: { parameter: "vendor.effort", aliases: { turbo: "xhigh" } }
      },
      responses: {
        reasoning: { parameter: "analysis.depth", aliases: { xhigh: "max" } }
      },
      messages: {
        reasoning: { parameter: "output_config.effort", aliases: { xhigh: "max" } },
        thinking: { parameter: "thinking.type", default: "adaptive" }
      }
    }
  }]);
  const descriptor = resolveModelDescriptor("custom-reasoning", snapshot);

  const responsesRequest = chatToResponsesRequest({
    messages: [{ role: "user", content: "hello" }],
    vendor: { effort: "TURBO" }
  }, "custom-deployment", descriptor);
  assert.equal(responsesRequest.analysis.depth, "max");
  assert.equal("vendor" in responsesRequest, false);

  const messagesRequest = responsesToMessagesRequest({
    input: "hello",
    analysis: { depth: "XHIGH" }
  }, "custom-deployment", descriptor);
  assert.deepEqual(messagesRequest.output_config, { effort: "max" });
  assert.deepEqual(messagesRequest.thinking, { type: "adaptive" });
  assert.equal("analysis" in messagesRequest, false);
});

test("request converters omit effort for fixed non-configurable reasoning", () => {
  const conversionConfig = {
    upstreams: [{ name: "provider", provider: "custom" }],
    models: [{ id: "fixed-reasoning", pricingRef: "fixed-reasoning", upstream: "provider" }]
  };
  const snapshot = compileModelCatalog(conversionConfig, [{
    id: "fixed-reasoning",
    provider: "custom",
    interfaces: ["chat/completions", "responses"],
    capabilities: ["reasoning"],
    protocolProfiles: {
      "chat/completions": {
        reasoning: { configurable: false, default: "medium" }
      },
      responses: {
        reasoning: { configurable: false, default: "medium" }
      }
    }
  }]);
  const descriptor = resolveModelDescriptor("fixed-reasoning", snapshot);

  const request = chatToResponsesRequest({
    messages: [{ role: "user", content: "hello" }],
    reasoning_effort: "high"
  }, "fixed-deployment", descriptor);

  assert.equal("reasoning" in request, false);
  assert.equal("reasoning_effort" in request, false);
});

test("request converters do not inject an omitted thinking default", () => {
  const conversionConfig = {
    upstreams: [{ name: "provider", provider: "custom" }],
    models: [{ id: "manual-thinking", pricingRef: "manual-thinking", upstream: "provider" }]
  };
  const snapshot = compileModelCatalog(conversionConfig, [{
    id: "manual-thinking",
    provider: "custom",
    interfaces: ["responses", "messages"],
    capabilities: ["reasoning"],
    protocolProfiles: {
      responses: {
        reasoning: { parameter: "reasoning.effort" }
      },
      messages: {
        thinking: {
          parameter: "thinking.type",
          types: ["enabled", "disabled"],
          validation: "strict"
        }
      }
    }
  }]);
  const descriptor = resolveModelDescriptor("manual-thinking", snapshot);

  const request = responsesToMessagesRequest({
    input: "hello",
    reasoning: { effort: "high" }
  }, "manual-deployment", descriptor);

  assert.equal("thinking" in request, false);
});

test("governance respects explicit non-token pricing while retaining legacy token fallback", () => {
  const usage = { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 };
  const model = { id: "governance-model", targetModel: "governance-model", pricingRef: "governance-model" };
  const config = { access: { budgets: { defaultCurrency: "USD" } } };
  const explicitNonToken = recordGovernanceUsage(
    config,
    { keyId: "catalog-explicit-non-token", apiKey: {} },
    model,
    usage,
    Date.now(),
    "",
    {
      modelDescriptor: {
        definition: {
          id: "governance-model",
          pricingCatalogEntry: null,
          pricing: { inputPer1kTokens: 1, outputPer1kTokens: 2 }
        }
      }
    }
  );
  assert.equal(explicitNonToken.configured, false);
  assert.equal(explicitNonToken.amount, 0);

  const legacyToken = recordGovernanceUsage(
    config,
    { keyId: "catalog-legacy-token", apiKey: {} },
    model,
    usage,
    Date.now(),
    "",
    {
      modelDescriptor: {
        definition: {
          id: "governance-model",
          pricing: { inputPer1kTokens: 1, outputPer1kTokens: 2 }
        }
      }
    }
  );
  assert.equal(legacyToken.configured, true);
  assert.equal(legacyToken.amount, 3);
});
test("Harness native route override is scoped to membership and restores configured routes on removal", () => {
  const upstream = {
    name: "foundry", provider: "azure-openai", baseUrl: "https://example.openai.azure.com/", status: "active",
    routes: { "chat/completions": "/openai/v1/chat/completions", responses: "/openai/v1/responses" }
  };
  const bare = { ...upstream, name: "bare", routes: { "chat/completions": "/openai/v1/chat/completions" } };
  const model = (id, up, extra = {}) => ({
    id, upstream: up, targetModel: "FW-DeepSeek-V4.1-Flash", pricingRef: "DeepSeek-V4.1-Flash", routes: {}, ...extra
  });
  const draft = {
    upstreams: [upstream, bare],
    models: [
      model("plain", "foundry"),
      model("selected", "foundry", { clientCompatibility: { codex: true } }),
      model("overridden", "foundry", {
        clientCompatibility: { codex: true }, clientNativeRoute: { codex: true }, routes: { "*": "chat/completions" }
      }),
      model("removed", "foundry", { clientCompatibility: { codex: false }, clientNativeRoute: { codex: true } }),
      model("no-route", "bare")
    ]
  };
  const snapshot = compileModelCatalog(draft);
  const resolve = (id, routeKey = "responses") => {
    const entry = draft.models.find(candidate => candidate.id === id);
    return resolveRoutePlan({
      routeKey, model: entry, upstream: draft.upstreams.find(candidate => candidate.name === entry.upstream),
      descriptor: snapshot.modelsByPublicId.get(id)
    });
  };
  assert.equal(snapshot.modelsByPublicId.get("plain").interfaces.includes("responses"), false);

  for (const id of ["plain", "selected", "removed"]) {
    assert.equal(resolve(id).backendRouteKey, "chat/completions", id);
  }
  const plan = resolve("overridden");
  assert.equal(plan.backendRouteKey, "responses");
  assert.equal(plan.targetUrl, "https://example.openai.azure.com/openai/v1/responses");
  assert.equal(resolve("overridden", "chat/completions").backendRouteKey, "chat/completions");

  const byId = new Map(getHarnessModelEligibility(draft, snapshot).map(item => [item.modelId, item.clients]));
  const codex = id => byId.get(id).codex;
  assert.deepEqual(codex("plain").reasons.map(reason => reason.code), ["NON_NATIVE_PROTOCOL"]);
  assert.equal(codex("plain").nativeRoute.active, false);
  assert.equal(codex("plain").nativeRoute.candidate.eligible, true);
  assert.equal(codex("plain").nativeRoute.candidate.routePath, "/openai/v1/responses");
  assert.equal(codex("selected").eligible, false);
  assert.equal(codex("selected").nativeRoute.candidate.eligible, true);
  assert.equal(codex("overridden").eligible, true);
  assert.deepEqual(codex("overridden").nativeRoute, { active: true, routePath: "/openai/v1/responses" });
  assert.equal(codex("removed").eligible, false);
  assert.equal(codex("removed").nativeRoute.active, false);
  assert.equal(codex("no-route").nativeRoute.candidate.eligible, false);
  assert.deepEqual(codex("no-route").nativeRoute.candidate.reasons.map(reason => reason.code), ["ROUTE_UNAVAILABLE"]);
  assert.equal(codex("overridden").nativeRoute.candidate, undefined);
  assert.equal(getHarnessClientEligibility(draft, draft.models[2], "codex", snapshot).eligible, true);
  assert.equal(getHarnessClientEligibility(draft, draft.models[1], "codex", snapshot).eligible, false);
});

test("Harness native route override for Claude Code applies only to the messages route", () => {
  const upstream = {
    name: "foundry", provider: "azure-openai", baseUrl: "https://example.openai.azure.com/", status: "active",
    routes: { "chat/completions": "/openai/v1/chat/completions", messages: "/anthropic/v1/messages" }
  };
  const model = (id, extra = {}) => ({
    id, upstream: "foundry", targetModel: "FW-DeepSeek-V4.1-Flash", pricingRef: "DeepSeek-V4.1-Flash", routes: {}, ...extra
  });
  const draft = {
    upstreams: [upstream],
    models: [
      model("plain", { clientCompatibility: { claudeCode: true } }),
      model("overridden", {
        clientCompatibility: { claudeCode: true, codex: false }, clientNativeRoute: { claudeCode: true, codex: true }
      })
    ]
  };
  const snapshot = compileModelCatalog(draft);
  const resolve = (entry, routeKey) => resolveRoutePlan({
    routeKey, model: entry, upstream, descriptor: snapshot.modelsByPublicId.get(entry.id)
  });
  assert.equal(resolve(draft.models[0], "messages").backendRouteKey, "chat/completions");
  assert.equal(resolve(draft.models[1], "messages").backendRouteKey, "messages");
  assert.equal(resolve(draft.models[1], "chat/completions").backendRouteKey, "chat/completions");
  assert.equal(resolve(draft.models[1], "responses").backendRouteKey, "chat/completions");
  const [plain, overridden] = getHarnessModelEligibility(draft, snapshot).map(item => item.clients.claudeCode);
  assert.equal(plain.eligible, false);
  assert.equal(plain.nativeRoute.candidate.eligible, true);
  assert.equal(overridden.eligible, true);
  assert.equal(overridden.nativeRoute.active, true);
});

test("Harness never offers image, video, speech, transcription, realtime or embedding models, even with an override or conversion", () => {
  const upstream = {
    name: "all", provider: "azure-openai", baseUrl: "https://example.openai.azure.com/", status: "active",
    routes: {
      "chat/completions": "/openai/v1/chat/completions", responses: "/openai/v1/responses", messages: "/anthropic/v1/messages"
    }
  };
  const definition = (id, interfaces, outputModalities, capabilities) => ({
    id, displayName: id, provider: "test", family: "test", interfaces, defaultInterface: interfaces[0],
    inputModalities: ["text"], outputModalities, capabilities
  });
  const definitions = [
    ...listPricingDefinitions(),
    definition("video-gen", ["videos/generations"], ["video"], ["text-to-video"]),
    definition("embedder", ["embeddings"], ["vector"], ["function-calling"]),
    definition("chat-tts", ["chat/completions"], ["text", "audio"], ["text-to-speech"]),
    definition("chat-no-text", ["chat/completions"], ["audio"], ["function-calling"])
  ];
  const media = {
    "gpt-image-2": "images/generations", "mai-voice-2": "audio/speech", "whisper-1": "audio/transcriptions",
    "gpt-realtime-2": "realtime", "video-gen": "videos/generations", embedder: "embeddings",
    "chat-tts": "chat/completions", "chat-no-text": "chat/completions"
  };
  const flags = { clientCompatibility: { codex: true, claudeCode: true } };
  const draft = {
    compatibility: { protocolShim: { rejectLossyRequests: false } },
    upstreams: [upstream],
    models: [
      ...Object.keys(media).map(id => ({ id, upstream: "all", targetModel: id, pricingRef: id, routes: {}, ...flags })),
      ...Object.keys(media).map(id => ({
        id: `${id}:flagged`, upstream: "all", targetModel: id, pricingRef: id, routes: {}, ...flags,
        clientNativeRoute: { codex: true, claudeCode: true }, clientConversion: { codex: true, claudeCode: true }
      })),
      { id: "text-model", upstream: "all", targetModel: "DeepSeek-V4.1-Flash", pricingRef: "DeepSeek-V4.1-Flash", routes: {}, clientCompatibility: { codex: true } },
      { id: "audio-chat", upstream: "all", targetModel: "gpt-4o-audio-preview", pricingRef: "gpt-4o-audio-preview", routes: {}, clientCompatibility: { codex: true } }
    ]
  };
  const snapshot = compileModelCatalog(draft, definitions);
  const byId = new Map(getHarnessModelEligibility(draft, snapshot).map(item => [item.modelId, item.clients]));

  for (const id of Object.keys(media)) {
    for (const client of ["codex", "claudeCode"]) {
      for (const [key, repairable] of [[id, false], [`${id}:flagged`, true]]) {
        const state = byId.get(key)[client];
        assert.equal(state.eligible, false, `${key} ${client}`);
        assert.deepEqual(state.reasons.map(reason => reason.code), ["NON_TEXT_MODEL"], `${key} ${client}`);
        assert.equal(state.nativeRoute.active, repairable, `${key} ${client}`);
        assert.equal(state.nativeRoute.candidate, repairable ? undefined : null, `${key} ${client}`);
        assert.deepEqual(state.conversion, { active: false, candidate: null }, `${key} ${client}`);
      }
    }
  }
  assert.match(byId.get("gpt-image-2").codex.reasons[0].message, /no chat\/completions, responses or messages protocol/);
  assert.match(byId.get("chat-no-text").codex.reasons[0].message, /does not produce text output/);
  assert.match(byId.get("chat-tts").codex.reasons[0].message, /declared as text-to-speech/);
  assert.equal(byId.get("text-model").codex.eligible, false, "A text model is judged by its route, not rejected as non-text");
  assert.deepEqual(byId.get("text-model").codex.reasons.map(reason => reason.code), ["NON_NATIVE_PROTOCOL"]);
  assert.equal(byId.get("audio-chat").codex.reasons.some(reason => reason.code === "NON_TEXT_MODEL"), false, "A chat model that also emits text stays selectable");
});

test("Harness conversion is an explicit, membership-scoped state that native routing outranks", () => {
  const upstream = (name, routes) => ({
    name, provider: "azure-openai", baseUrl: "https://example.openai.azure.com/", status: "active", routes
  });
  const chatRoute = { "chat/completions": "/openai/v1/chat/completions" };
  const model = (id, up, extra = {}) => ({
    id, upstream: up, targetModel: "FW-DeepSeek-V4.1-Flash", pricingRef: "DeepSeek-V4.1-Flash", routes: {}, ...extra
  });
  const draft = {
    compatibility: { protocolShim: { rejectLossyRequests: false } },
    upstreams: [upstream("chat-only", chatRoute), upstream("full", { ...chatRoute, responses: "/openai/v1/responses" })],
    models: [
      model("plain", "chat-only"),
      model("converted", "chat-only", {
        clientCompatibility: { codex: true, claudeCode: true }, clientConversion: { codex: true, claudeCode: true }
      }),
      model("flag-only", "chat-only", { clientConversion: { codex: true } }),
      model("both-flags", "full", {
        clientCompatibility: { codex: true }, clientConversion: { codex: true }, clientNativeRoute: { codex: true }
      }),
      model("upgradable", "full", { clientCompatibility: { codex: true }, clientConversion: { codex: true } }),
      model("disabled", "chat-only", { status: "disabled", clientConversion: { codex: true } })
    ]
  };
  const snapshot = compileModelCatalog(draft);
  const clients = new Map(getHarnessModelEligibility(draft, snapshot).map(item => [item.modelId, item.clients]));
  const conversion = { from: "responses", to: "chat/completions", routePath: "/openai/v1/chat/completions" };

  assert.deepEqual(clients.get("plain").codex.conversion, { active: false, candidate: { eligible: true, reasons: [], ...conversion } });
  assert.equal(clients.get("plain").codex.eligible, false);
  assert.equal(clients.get("plain").codex.mode, null);
  assert.equal(clients.get("flag-only").codex.eligible, false, "The flag is inert without membership");
  assert.equal(clients.get("converted").codex.eligible, true);
  assert.equal(clients.get("converted").codex.mode, "conversion");
  assert.deepEqual(clients.get("converted").codex.conversion, { active: true, ...conversion });
  assert.deepEqual(clients.get("converted").claudeCode.conversion, {
    active: true, from: "messages", to: "chat/completions", routePath: "/openai/v1/chat/completions"
  });
  assert.equal(clients.get("converted").codex.nativeRoute.candidate.eligible, false);
  assert.deepEqual(clients.get("converted").codex.nativeRoute.candidate.reasons.map(reason => reason.code), ["ROUTE_UNAVAILABLE"]);
  assert.equal(clients.get("both-flags").codex.mode, "native", "The native override outranks the conversion flag");
  assert.deepEqual(clients.get("both-flags").codex.conversion, { active: false, candidate: null });
  assert.equal(clients.get("upgradable").codex.mode, "conversion");
  assert.equal(clients.get("upgradable").codex.nativeRoute.candidate.eligible, true, "A converted member can switch to native");
  assert.deepEqual(clients.get("disabled").codex.conversion, { active: false, candidate: null }, "Other blockers are not repairable by conversion");
  assert.equal(getHarnessClientEligibility(draft, draft.models[1], "codex", snapshot).eligible, true);
  assert.equal(getHarnessClientEligibility(draft, draft.models[2], "codex", snapshot).eligible, false);

  const strict = { ...draft, compatibility: { protocolShim: { rejectLossyRequests: true } } };
  const strictClients = new Map(getHarnessModelEligibility(strict, snapshot).map(item => [item.modelId, item.clients]));
  assert.deepEqual(strictClients.get("converted").codex.reasons.map(reason => reason.code), ["CONVERSION_BLOCKED_BY_POLICY"]);
  assert.equal(strictClients.get("converted").codex.eligible, false);
  assert.equal(strictClients.get("plain").codex.conversion.candidate.eligible, false);
  assert.deepEqual(strictClients.get("plain").codex.conversion.candidate.reasons.map(reason => reason.code), ["CONVERSION_BLOCKED_BY_POLICY"]);
  assert.equal(strictClients.get("both-flags").codex.eligible, true, "Native routing is unaffected by the lossy policy");
  assert.match(
    getConfiguredModelBindingIssues(strict, snapshot).map(issue => issue.message).join("\n"),
    /rejectLossyRequests/
  );
  assert.equal(
    getConfiguredModelBindingIssues(draft, snapshot).some(issue => /marked for (Codex|Claude Code)/.test(issue.message) && /"converted"/.test(issue.message)),
    false
  );
});
