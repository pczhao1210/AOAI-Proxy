import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  compileModelCatalog,
  createModelCatalogSyncTransaction,
  getModelCatalogRuntimeInfo,
  installModelCatalogSnapshot,
  resolveModelDescriptor
} from "../src/model-catalog.js";
import { getConfiguredModelBindingIssues } from "../src/model-validation.js";
import { compileDefinitionPricing } from "../src/pricing-policy.js";
import { responsesToMessagesRequest } from "../src/proxy/shim.js";
import { buildModelFromPricingTemplate, upsertPricingCatalogEntry } from "../admin-ui/src/utils.js";
import { withTestContext } from "./lib/harness.js";
import {
  findPricingDefinitionForModel,
  listPricingDefinitions,
  syncPricingDefinitionsFromGitHub
} from "../src/pricing-library.js";

function definition(id, aliases = []) {
  return {
    id,
    aliases,
    displayName: id,
    provider: "azure-openai",
    interfaces: ["responses"],
    capabilities: ["reasoning"]
  };
}

test("explicit reload reads changed cards and rejects a bad generation without replacing prices or indexes", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aoai-reload-cards-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "test.json");
  const card = { ...definition("sample"), interfaces: ["chat/completions"], pricing: { inputPer1mTokens: 1, outputPer1mTokens: 1 } };
  await fs.writeFile(file, JSON.stringify(card));
  await withTestContext(async ctx => {
    const reload = () => ctx.adminRequest("/admin/api/reload", { method: "POST", headers: { "x-aoai-admin-csrf": "1" } });
    const generation = async () => (await ctx.adminRequest("/admin/api/runtime")).json.runtime.modelCatalog;
    const assertPrice = async (rate, total) => {
      const library = await ctx.adminRequest("/admin/api/pricing-library");
      assert.equal(library.json.items[0].pricing.inputPer1mTokens, rate);
      await ctx.primeTraffic();
      const stats = await ctx.adminRequest("/admin/api/stats");
      assert.equal(stats.json.totals.estimatedCostAmount, total);
    };
    const initial = await generation();
    await assertPrice(1, 1);
    card.pricing.inputPer1mTokens = 5;
    await fs.writeFile(file, JSON.stringify(card));
    const result = await reload();
    assert.equal(result.status, 200, result.text);
    assert.ok(result.json.apply.proxy.ok);
    const current = await generation();
    assert.notEqual(current.sourceDigest, initial.sourceDigest);
    await assertPrice(5, 6);
    for (const invalid of ["{", JSON.stringify({ ...card, id: "different-model", pricing: { inputPer1mTokens: 99 } })]) {
      await fs.writeFile(file, invalid);
      assert.equal((await reload()).status, 400);
      assert.deepEqual(await generation(), current);
    }
    await assertPrice(5, 11);
  }, {
    proxyEnv: { PRICING_DIR: dir },
    configureConfig(config) {
      config.models = [{ ...config.models[0], pricingRef: "sample" }];
    },
    upstreamHandler({ body, res }) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: body.model, choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1000000, completion_tokens: 0 } }));
      return true;
    }
  });
});

test("remote sync rejects invalid shim defaults and token parameters and retains the active directory and Catalog", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "aoai-shim-default-sync-"));
  const previousPricingDir = process.env.PRICING_DIR;
  const previousFetch = globalThis.fetch;
  const card = {
    ...definition("thinking-model"),
    provider: "anthropic",
    interfaces: ["messages", "chat/completions"],
    protocolProfiles: {
      messages: { thinking: { parameter: "thinking.type", types: ["adaptive"], shimDefault: "adaptive", validation: "passthrough" } },
      "chat/completions": { request: { outputTokenParameter: "max_completion_tokens" } }
    }
  };
  const config = {
    upstreams: [{ name: "test", provider: "anthropic", baseUrl: "https://api.example.test",
      routes: { messages: "/v1/messages", "chat/completions": "/v1/chat/completions" } }],
    models: [{ id: "thinking-public", pricingRef: card.id, upstream: "test" }]
  };
  let remote = structuredClone(card);
  process.env.PRICING_DIR = path.join(tempDir, "pricing");
  globalThis.fetch = async url => new Response(JSON.stringify(String(url).includes("/contents/") ? [
    { type: "file", name: "thinking-model.json", download_url: "https://download.test/thinking-model.json" }
  ] : remote));
  try {
    const transaction = createModelCatalogSyncTransaction(() => config, getConfiguredModelBindingIssues);
    const sync = () => syncPricingDefinitionsFromGitHub({ owner: "test", repo: "catalog", ref: "thinking" }, transaction);
    await sync();
    const active = getModelCatalogRuntimeInfo();
    const filePath = path.join(process.env.PRICING_DIR, "thinking-model.json");
    const original = await fs.readFile(filePath, "utf8");
    const descriptor = resolveModelDescriptor("thinking-public");
    assert.equal(descriptor.protocolProfiles["chat/completions"].request.outputTokenParameter, "max_completion_tokens");
    for (const outputTokenParameter of [null, true, {}, "", "max_output_tokens", "MAX_TOKENS"]) {
      remote = structuredClone(card);
      remote.protocolProfiles["chat/completions"].request.outputTokenParameter = outputTokenParameter;
      await assert.rejects(sync(), /request.outputTokenParameter/);
      assert.deepEqual(getModelCatalogRuntimeInfo(), active);
      assert.equal(resolveModelDescriptor("thinking-public"), descriptor);
      assert.equal(await fs.readFile(filePath, "utf8"), original);
    }
    assert.deepEqual(responsesToMessagesRequest({
      input: "Hello", include: ["reasoning.encrypted_content"]
    }, card.id, descriptor).thinking, { type: "adaptive" });
    for (const thinking of [
      { shimDefault: "invalid" },
      { shimDefault: "adaptive", types: [] },
      { shimDefault: "invalid", types: ["adaptive"] },
      { shimDefault: true, types: ["true"] },
      { shimDefault: 1, types: ["1"] },
      { shimDefault: {}, types: ["[object object]"] },
      { shimDefault: "", types: ["adaptive"] },
      { shimDefault: " ", types: ["adaptive"] },
      { shimDefault: "adaptive", types: ["ADAPTIVE"] },
      { shimDefault: "adaptive", types: ["adaptive", true] }
    ]) {
      remote = structuredClone(card);
      remote.protocolProfiles.messages.thinking = { parameter: "thinking.type", validation: "passthrough", ...thinking };
      await assert.rejects(sync(), /thinking\.shimDefault/);
      assert.deepEqual(getModelCatalogRuntimeInfo(), active);
      assert.equal(resolveModelDescriptor("thinking-public"), descriptor);
      assert.equal(await fs.readFile(filePath, "utf8"), original);
      assert.deepEqual((await fs.readdir(process.env.PRICING_DIR)).sort(), [".pricing-sync-meta", "thinking-model.json"]);
    }
    remote = structuredClone(card);
    delete remote.protocolProfiles.messages.thinking.shimDefault;
    await sync();
    assert.equal(findPricingDefinitionForModel({ pricingRef: card.id }).protocolProfiles.messages.thinking.shimDefault, undefined);
    assert.equal(responsesToMessagesRequest({
      input: "Hello", include: ["reasoning.encrypted_content"]
    }, card.id, resolveModelDescriptor("thinking-public")).thinking, undefined);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousPricingDir == null) delete process.env.PRICING_DIR;
    else process.env.PRICING_DIR = previousPricingDir;
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test("remote compact cards preserve source form and activate complete template and pricing contracts", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "aoai-compact-sync-"));
  const previousPricingDir = process.env.PRICING_DIR;
  const previousFetch = globalThis.fetch;
  const pricing = {
    currency: "USD", billingUnit: "1M tokens",
    tiering: { basis: "inputTokensIncludingCache", method: "whole-request" },
    tiers: [
      { id: "short", promptTokensBelow: 272001, inputPer1mTokens: 2, cachedInputPer1mTokens: 0, cacheWritePer1mTokens: 2.5, outputPer1mTokens: 10 },
      { id: "long", promptTokensAtLeast: 272001, inputPer1mTokens: 4, cachedInputPer1mTokens: 0, cacheWritePer1mTokens: 5, outputPer1mTokens: 15 }
    ]
  };
  const compact = {
    ...definition("compact-model"), pricing,
    proxyTemplate: { targetModel: "provider-deployment" }
  };
  const config = {
    upstreams: [{ name: "test", provider: "openai", baseUrl: "https://api.example.test", routes: { responses: "/v1/responses" } }],
    models: [{ id: "compact-public", pricingRef: "compact-model", targetModel: "provider-deployment", upstream: "test" }]
  };
  let remote = compact;
  process.env.PRICING_DIR = path.join(tempDir, "pricing");
  globalThis.fetch = async url => new Response(JSON.stringify(String(url).includes("/contents/") ? [
    { type: "file", name: "compact-model.json", download_url: "https://download.test/compact-model.json" }
  ] : remote));
  try {
    const transaction = createModelCatalogSyncTransaction(() => config, getConfiguredModelBindingIssues);
    const sync = () => syncPricingDefinitionsFromGitHub({ owner: "test", repo: "catalog", ref: "compact" }, transaction);
    await sync();
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(process.env.PRICING_DIR, "compact-model.json"), "utf8")), compact);
    const card = findPricingDefinitionForModel({ pricingRef: "compact-model" });
    assert.equal(card.supportsProxyTemplate, true);
    assert.equal(card.proxyTemplate.targetModel, "provider-deployment");
    assert.deepEqual(card.proxyTemplate.capabilities, compact.capabilities);
    assert.deepEqual(card.pricingCatalogEntry, pricing);
    const generated = buildModelFromPricingTemplate(card, "test", {});
    assert.equal(generated.id, "compact-model");
    assert.equal(generated.pricingRef, "compact-model");
    assert.equal(generated.targetModel, "provider-deployment");
    const imported = {};
    upsertPricingCatalogEntry(imported, card);
    assert.deepEqual(imported.access.pricingCatalog["compact-model"], pricing);
    assert.equal(compileDefinitionPricing(card).pricing.tiers[0].rates.cachedInputPer1mTokens, 0);
    assert.equal(resolveModelDescriptor("compact-public").catalogId, "compact-model");
    const active = getModelCatalogRuntimeInfo();
    remote = structuredClone(compact);
    remote.pricing.tiers[1].promptTokensAtLeast = 272000;
    await assert.rejects(sync(), /tiers|pricing/i);
    assert.deepEqual(getModelCatalogRuntimeInfo(), active);
    assert.deepEqual(findPricingDefinitionForModel({ pricingRef: "compact-model" }).pricingCatalogEntry, pricing);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousPricingDir == null) delete process.env.PRICING_DIR;
    else process.env.PRICING_DIR = previousPricingDir;
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test("remote sync retains new model routes, prices and automatic token pricing state", async () => {
  const ids = ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra", "mai-image-2.7", "mai-image-2.7-flash"];
  const cards = await Promise.all(ids.map(async id => JSON.parse(
    await fs.readFile(new URL(`../pricing/${id}.json`, import.meta.url), "utf8")
  )));
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "aoai-new-card-sync-"));
  const previousPricingDir = process.env.PRICING_DIR;
  const previousFetch = globalThis.fetch;
  const config = {
    upstreams: [{
      name: "azure", provider: "azure-openai", baseUrl: "https://example.openai.azure.com",
      routes: {
        "chat/completions": "/openai/v1/chat/completions",
        responses: "/openai/v1/responses",
        "mai-image": "/mai/v1/images/generations",
        "mai-image-edits": "/mai/v1/images/edits"
      }
    }, {
      name: "openai", provider: "openai", baseUrl: "https://api.openai.com",
      routes: { "chat/completions": "/v1/chat/completions", responses: "/v1/responses" }
    }],
    models: []
  };
  for (const card of cards) {
    const upstream = card.provider === "openai" ? "openai" : "azure";
    config.models.push(buildModelFromPricingTemplate(card, upstream, config));
  }
  const files = cards.map(card => ({
    type: "file", name: `${card.id}.json`, download_url: `https://download.test/${card.id}.json`
  }));
  const downloads = new Map(files.map((file, index) => [file.download_url, cards[index]]));
  process.env.PRICING_DIR = path.join(tempDir, "pricing");
  globalThis.fetch = async url => {
    const key = String(url);
    if (key.includes("/contents/")) return new Response(JSON.stringify(files));
    assert.ok(downloads.has(key), `unexpected download: ${key}`);
    return new Response(JSON.stringify(downloads.get(key)));
  };
  try {
    const transaction = createModelCatalogSyncTransaction(() => config, getConfiguredModelBindingIssues);
    await syncPricingDefinitionsFromGitHub({ owner: "test", repo: "catalog", ref: "new-cards" }, transaction);
    for (const raw of cards) {
      const saved = JSON.parse(await fs.readFile(path.join(process.env.PRICING_DIR, `${raw.id}.json`), "utf8"));
      assert.deepEqual(saved, raw, raw.id);
      const card = findPricingDefinitionForModel({ pricingRef: raw.id });
      assert.deepEqual(card.pricing, raw.pricing, raw.id);
      const automatic = raw.id.startsWith("gpt-");
      assert.deepEqual(card.pricingCatalogEntry, automatic ? raw.pricing : null, raw.id);
      assert.equal(compileDefinitionPricing(card).pricing !== null, automatic, raw.id);
      assert.equal(resolveModelDescriptor(raw.id).catalogId, raw.id);
      assert.deepEqual(config.models.find(model => model.id === raw.id).routes, raw.proxyTemplate.routes, raw.id);
    }
  } finally {
    globalThis.fetch = previousFetch;
    if (previousPricingDir == null) delete process.env.PRICING_DIR;
    else process.env.PRICING_DIR = previousPricingDir;
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test("remote Model Catalog sync swaps directory and snapshot only after candidate compilation", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "aoai-pricing-sync-"));
  const pricingDir = path.join(tempDir, "pricing");
  const previousPricingDir = process.env.PRICING_DIR;
  const previousFetch = globalThis.fetch;
  let syncMode = "collision";
  let currentConfig = {
    upstreams: [{
      name: "azure",
      provider: "azure-openai",
      baseUrl: "https://example.openai.azure.com/",
      routes: {
        "chat/completions": "/openai/v1/chat/completions",
        responses: "/openai/v1/responses"
      }
    }],
    models: [{ id: "old-public", pricingRef: "old-model", upstream: "azure" }]
  };

  await fs.mkdir(pricingDir, { recursive: true });
  await fs.writeFile(path.join(pricingDir, "old-model.json"), `${JSON.stringify(definition("old-model"), null, 2)}\n`);
  process.env.PRICING_DIR = pricingDir;

  const oldSnapshot = installModelCatalogSnapshot(compileModelCatalog(currentConfig, [definition("old-model")]));
  const oldRuntimeInfo = getModelCatalogRuntimeInfo();
  const assertOldCatalogStillActive = () => {
    assert.deepEqual(getModelCatalogRuntimeInfo(), oldRuntimeInfo);
    assert.equal(resolveModelDescriptor("old-public")?.catalogId, "old-model");
  };
  globalThis.fetch = async (url) => {
    const urlText = String(url);
    if (urlText.includes("/contents/")) {
      const names = syncMode === "collision"
        ? ["first.json", "second.json"]
        : syncMode === "invalid-binding"
          ? ["candidate-image.json"]
          : syncMode === "invalid-template-route"
            ? ["invalid-template-route.json"]
            : syncMode === "invalid-template-routes-shape"
              ? ["invalid-template-routes-shape.json"]
              : syncMode === "invalid-token-limits"
                ? ["invalid-token-limits.json"]
                : syncMode === "invalid-hosting" || syncMode === "invalid-hosting-empty"
                  ? ["hosted-model.json"]
                  : ["new-model.json"];
      const entries = names.map((name) => ({
        type: "file",
        name,
        download_url: `https://download.test/${name}`
      }));
      if (syncMode === "success") {
        entries.unshift({ type: "dir", name: "archive" });
      }
      return new Response(JSON.stringify(entries));
    }
    const fileName = urlText.split("/").at(-1);
    const rawDefinition = syncMode === "invalid-pricing-shape"
      ? { ...definition("bad-pricing"), pricingCatalogEntry: [] }
      : syncMode === "invalid-pricing"
      ? {
        ...definition("bad-pricing"),
        pricingCatalogEntry: {
          tiering: { basis: "inputTokensIncludingCache", method: "whole-request" },
          tiers: [
            { promptTokensBelow: 200000, inputPer1mTokens: 2, outputPer1mTokens: 10 },
            { promptTokensAtLeast: 199999, inputPer1mTokens: 4, outputPer1mTokens: 15 }
          ]
        }
      }
      : syncMode === "collision"
      ? definition(fileName === "first.json" ? "first" : "second", ["shared-alias"])
      : syncMode === "invalid-binding"
        ? {
          ...definition("candidate-image"),
          provider: "black-forest-labs",
          interfaces: ["images/generations"],
          capabilities: ["image-generation"]
        }
        : syncMode === "invalid-template-route"
          ? {
            ...definition("invalid-template-route"),
            proxyTemplate: {
              id: "invalid-template-route",
              targetModel: "invalid-template-route",
              routes: { "*": "/openai/v1/responses" }
            }
          }
        : syncMode === "invalid-template-routes-shape"
          ? {
            ...definition("invalid-template-routes-shape"),
            proxyTemplate: {
              id: "invalid-template-routes-shape",
              targetModel: "invalid-template-routes-shape",
              routes: []
            }
          }
        : syncMode === "invalid-token-limits"
          ? {
            ...definition("invalid-token-limits"),
            contextWindow: 128000,
            maxInputTokens: 256000
          }
        : syncMode === "invalid-hosting"
          ? {
            ...definition("hosted-model"),
            hostingModes: ["azure"],
            defaultHostingMode: "azure",
            interfacesByHostingMode: { azure: ["responses"] }
          }
        : syncMode === "invalid-hosting-empty"
          ? definition("hosted-model")
        : {
          ...definition("new-model", ["new-model-alias"]),
          interfaces: ["audio/transcriptions"],
          protocolProfiles: {
            "audio/transcriptions": { request: {} }
          }
        };
    return new Response(JSON.stringify(rawDefinition));
  };

  try {
    const transaction = createModelCatalogSyncTransaction(
      () => currentConfig,
      getConfiguredModelBindingIssues
    );
    const runExclusive = transaction.runExclusive;
    let exclusiveActivations = 0;
    transaction.runExclusive = (operation) => {
      exclusiveActivations += 1;
      return runExclusive(operation);
    };
    await assert.rejects(
      syncPricingDefinitionsFromGitHub({ owner: "test", repo: "catalog", path: "pricing", ref: "test-ref" }, transaction),
      /alias collision for shared-alias/
    );
    assert.deepEqual(await fs.readdir(pricingDir), ["old-model.json"]);
    assertOldCatalogStillActive();

    syncMode = "invalid-pricing-shape";
    await assert.rejects(
      syncPricingDefinitionsFromGitHub({ owner: "test", repo: "catalog", path: "pricing", ref: "test-ref" }, transaction),
      /pricingCatalogEntry must be an object or null/
    );
    assert.deepEqual(await fs.readdir(pricingDir), ["old-model.json"]);
    assertOldCatalogStillActive();

    syncMode = "invalid-pricing";
    await assert.rejects(
      syncPricingDefinitionsFromGitHub({ owner: "test", repo: "catalog", path: "pricing", ref: "test-ref" }, transaction),
      /pricing|tiers/i
    );
    assert.deepEqual(await fs.readdir(pricingDir), ["old-model.json"]);
    assertOldCatalogStillActive();

    syncMode = "invalid-binding";
    currentConfig = {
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
    await assert.rejects(
      syncPricingDefinitionsFromGitHub({ owner: "test", repo: "catalog", path: "pricing", ref: "test-ref" }, transaction),
      /route target "openai-image".*candidate-image/
    );
    assert.deepEqual(await fs.readdir(pricingDir), ["old-model.json"]);
    assertOldCatalogStillActive();

    syncMode = "invalid-template-route";
    currentConfig = { ...currentConfig, models: [] };
    await assert.rejects(
      syncPricingDefinitionsFromGitHub({ owner: "test", repo: "catalog", path: "pricing", ref: "test-ref" }, transaction),
      /proxyTemplate\.routes\.\* must be a route identifier/
    );
    assert.deepEqual(await fs.readdir(pricingDir), ["old-model.json"]);
    assertOldCatalogStillActive();

    syncMode = "invalid-template-routes-shape";
    await assert.rejects(
      syncPricingDefinitionsFromGitHub({ owner: "test", repo: "catalog", path: "pricing", ref: "test-ref" }, transaction),
      /proxyTemplate\.routes must be an object/
    );
    assert.deepEqual(await fs.readdir(pricingDir), ["old-model.json"]);
    assertOldCatalogStillActive();

    syncMode = "invalid-token-limits";
    await assert.rejects(
      syncPricingDefinitionsFromGitHub({ owner: "test", repo: "catalog", path: "pricing", ref: "test-ref" }, transaction),
      /maxInputTokens must not exceed contextWindow/
    );
    assert.deepEqual(await fs.readdir(pricingDir), ["old-model.json"]);
    assertOldCatalogStillActive();

    syncMode = "invalid-hosting";
    currentConfig = {
      upstreams: [{
        name: "azure",
        provider: "azure-openai",
        baseUrl: "https://example.openai.azure.com/",
        routes: { responses: "/openai/v1/responses" }
      }],
      models: [{
        id: "hosted-public",
        pricingRef: "hosted-model",
        hostingMode: "anthropic",
        upstream: "azure"
      }]
    };
    await assert.rejects(
      syncPricingDefinitionsFromGitHub({ owner: "test", repo: "catalog", path: "pricing", ref: "test-ref" }, transaction),
      /hostingMode "anthropic".*hosted-model.*supported modes: azure/
    );
    assert.deepEqual(await fs.readdir(pricingDir), ["old-model.json"]);
    assertOldCatalogStillActive();

    syncMode = "invalid-hosting-empty";
    await assert.rejects(
      syncPricingDefinitionsFromGitHub({ owner: "test", repo: "catalog", path: "pricing", ref: "test-ref" }, transaction),
      /hostingMode "anthropic".*hosted-model.*supported modes: none/
    );
    assert.deepEqual(await fs.readdir(pricingDir), ["old-model.json"]);
    assertOldCatalogStillActive();

    syncMode = "success";
    currentConfig = {
      upstreams: [{
        name: "azure",
        provider: "azure-openai",
        baseUrl: "https://example.openai.azure.com/",
        routes: {
          "audio/transcriptions": "/openai/v1/audio/transcriptions"
        }
      }],
      models: [{ id: "new-public", pricingRef: "new-model", upstream: "azure" }]
    };
    const result = await syncPricingDefinitionsFromGitHub(
      { owner: "test", repo: "catalog", path: "pricing", ref: "test-ref" },
      transaction
    );

    assert.equal(result.syncedFiles, 1);
    assert.equal(exclusiveActivations, 1);
    assert.deepEqual((await fs.readdir(pricingDir)).sort(), [".pricing-sync-meta", "new-model.json"]);
    assert.equal(resolveModelDescriptor("new-public")?.catalogId, "new-model");
    assert.equal(findPricingDefinitionForModel({ pricingRef: "new-model-alias" })?.id, "new-model");
    assert.ok(getModelCatalogRuntimeInfo().generation > oldSnapshot.generation);

    await fs.mkdir(path.join(pricingDir, "archive"), { recursive: true });
    await fs.writeFile(
      path.join(pricingDir, "archive", "archived-model.json"),
      `${JSON.stringify(definition("archived-model"), null, 2)}\n`
    );
    assert.equal(listPricingDefinitions().some((entry) => entry.id === "archived-model"), false);

    let releaseFirstSync;
    let markFirstSyncStarted;
    let contentsCalls = 0;
    const firstSyncStarted = new Promise((resolve) => {
      markFirstSyncStarted = resolve;
    });
    const firstSyncRelease = new Promise((resolve) => {
      releaseFirstSync = resolve;
    });
    globalThis.fetch = async (url) => {
      const parsedUrl = new URL(String(url));
      if (parsedUrl.pathname.includes("/contents/")) {
        contentsCalls += 1;
        const ref = parsedUrl.searchParams.get("ref");
        if (ref === "first") {
          markFirstSyncStarted();
          await firstSyncRelease;
        }
        return new Response(JSON.stringify([{
          type: "file",
          name: `${ref}.json`,
          download_url: `https://download.test/${ref}.json`
        }]));
      }
      const id = parsedUrl.pathname.split("/").at(-1).replace(/\.json$/, "");
      return new Response(JSON.stringify(definition(id)));
    };
    currentConfig = { ...currentConfig, models: [] };

    const firstSync = syncPricingDefinitionsFromGitHub(
      { owner: "test", repo: "catalog", path: "pricing", ref: "first" },
      transaction
    );
    await firstSyncStarted;
    const secondSync = syncPricingDefinitionsFromGitHub(
      { owner: "test", repo: "catalog", path: "pricing", ref: "second" },
      transaction
    );
    await new Promise((resolve) => setImmediate(resolve));
    const callsBeforeFirstCommit = contentsCalls;
    releaseFirstSync();
    await Promise.all([firstSync, secondSync]);

    assert.equal(callsBeforeFirstCommit, 1);
    assert.equal(exclusiveActivations, 3);
    assert.deepEqual((await fs.readdir(pricingDir)).sort(), [".pricing-sync-meta", "second.json"]);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousPricingDir == null) delete process.env.PRICING_DIR;
    else process.env.PRICING_DIR = previousPricingDir;
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});