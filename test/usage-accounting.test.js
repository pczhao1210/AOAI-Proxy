import assert from "node:assert/strict";
import test from "node:test";
import { recordGovernanceUsage, getGovernanceSnapshot, checkUnmeteredRequestAccess } from "../src/governance.js";
import { getStats, recordUsage, recordMediaUsage } from "../src/stats.js";
import { createMediaUsageTracker, normalizeMediaUsage, estimateMediaCost } from "../src/proxy/media-usage.js";
import { resolveMediaPricing, settleMediaUsage } from "../src/proxy/media-accounting.js";
import { getCacheWriteUsage, getUsageTotals } from "../src/usage.js";
import { findPricingDefinitionForModel } from "../src/pricing-library.js";
import { compilePricingPolicy } from "../src/token-pricing.js";
import { upsertPricingCatalogEntry } from "../admin-ui/src/utils.js";

const model = { id: "gpt-4o", targetModel: "gpt-4o", pricingRef: "gpt-4o" };
const config = { models: [model], access: { budgets: { enabled: false, defaultCurrency: "USD" } } };
const counters = ["promptTokens", "completionTokens", "totalTokens", "cachedTokens"];

const cases = [
  ["Chat", { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, prompt_tokens_details: { cached_tokens: 3 } }, [10, 2, 12, 3]],
  ["Responses", { input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 3 } }, [10, 2, 12, 3]],
  ["Messages cache", { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 7, cache_creation_input_tokens: 3 }, [12, 1, 13, 7]],
  ["mapped cache precedence", { prompt_tokens: 12, input_tokens: 2, completion_tokens: 1, cache_read_input_tokens: 7, cache_creation_input_tokens: 3, prompt_tokens_details: { cached_tokens: 0 }, input_tokens_details: { cached_tokens: 9 } }, [12, 1, 13, 0]],
  ["explicit zero", { prompt_tokens: 4, completion_tokens: 0, output_tokens: 99, total_tokens: 0, total: 100 }, [4, 0, 0, 0]],
  ["numeric strings", { input_tokens: "2", output_tokens: "1", cache_read_input_tokens: "7", cache_creation_input_tokens: "3" }, [12, 1, 13, 7]],
  ["invalid counters", { prompt_tokens: -1, completion_tokens: 1.2, total_tokens: "unknown", cached_tokens: NaN }, [0, 0, 0, 0]]
];

for (const [index, [name, usage, expected]] of cases.entries()) {
  test(`${name} usage agrees across governance and all statistics buckets without mutating wire data`, () => {
    const keyId = `usage-key-${index}`;
    const modelId = `usage-model-${index}`;
    const original = structuredClone(usage);
    const before = { ...getStats().totals };
    const cost = recordGovernanceUsage(config, { keyId, apiKey: {} }, model, usage, Date.now(), "gpt-4o");
    assert.deepEqual(counters.map(field => cost[field]), expected);
    recordUsage(modelId, usage, { keyId, cost, actualModelName: "gpt-4o-2024-11-20" });
    const stats = getStats();
    for (const bucket of [stats.perModel[modelId], stats.perKey[keyId], stats.perModel[modelId].actualModels["gpt-4o"]]) {
      assert.deepEqual(counters.map(field => bucket[field]), expected);
    }
    assert.deepEqual(counters.map(field => stats.totals[field] - before[field]), expected);
    assert.deepEqual(usage, original);
  });
}

test("reported cache writes preserve zero, large counts, TTL totals and unknown absence without changing legacy totals", () => {
  for (const [protocol, usage, tokens, totals] of [
    ["chat/completions", { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cache_write_tokens: 1000 } }, 1000, [10, 1, 11, 0]],
    ["responses", { input_tokens: 10, output_tokens: 1, input_tokens_details: { cache_write_tokens: 3 } }, 3, [10, 1, 11, 0]],
    ["messages", { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 7, cache_creation_input_tokens: 3 }, 3, [12, 1, 13, 7]],
    ["messages", { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 7,
      cache_creation: { ephemeral_5m_input_tokens: "2", ephemeral_1h_input_tokens: "1" } }, 3, [12, 1, 13, 7]],
    ["messages", { prompt_tokens: 12, input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 7, cache_creation_input_tokens: 3 }, 3, [12, 1, 13, 7]],
    ["chat/completions", { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cache_write_tokens: 0 } }, 0, [10, 1, 11, 0]],
    ["chat/completions", { prompt_tokens: 10, completion_tokens: 1 }, null, [10, 1, 11, 0]],
    ["messages", { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: null }, null, [10, 1, 11, 0]]
  ]) {
    const original = structuredClone(usage);
    const reported = getCacheWriteUsage(usage, protocol);
    assert.equal(reported.tokens, tokens);
    assert.equal(reported.usageStatus, tokens === null ? "unknown" : "observed");
    assert.deepEqual(counters.map(field => getUsageTotals(usage)[field]), totals);
    assert.deepEqual(usage, original);
  }
});

test("governance exposes actual cache-write costs without adding a second TPM charge or router write fee", () => {
  const actual = { id: "cache-write-backend", pricing: { inputPer1mTokens: 2, outputPer1mTokens: 10, cacheWritePer1mTokens: 3 } };
  const router = { id: "model-router", pricing: { inputPer1kTokens: 0.001 } };
  const usage = { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 5 };
  const pricingConfig = { models: [router, actual], access: { budgets: { enabled: false } } };
  const cost = recordGovernanceUsage(pricingConfig, { keyId: "cache-write-router-reporting", apiKey: {} }, router, usage,
    Date.now(), actual.id, { backendRouteKey: "messages" });
  assert.equal(cost.promptTokens, 15);
  assert.equal(cost.totalTokens, 16);
  assert.equal(cost.cacheWrite.tokens, 5);
  assert.equal(cost.cacheWrite.costStatus, "priced");
  assert.ok(Math.abs(cost.cacheWrite.knownCostAmount - 0.000015) < 1e-12);
  assert.ok(Math.abs(cost.modelRouterCostAmount - 0.000015) < 1e-12);
  const unresolved = recordGovernanceUsage(pricingConfig, { keyId: "cache-write-unresolved-reporting", apiKey: {} }, router, usage,
    Date.now(), "", { backendRouteKey: "messages" });
  assert.equal(unresolved.cacheWrite.tokens, 5);
  assert.equal(unresolved.cacheWrite.knownCostAmount, 0);
  assert.equal(unresolved.cacheWrite.costStatus, "unknown");
  const noConsumer = recordGovernanceUsage(pricingConfig, null, actual, usage, Date.now(), "", { backendRouteKey: "messages" });
  assert.equal(noConsumer.cacheWrite.tokens, 5);
  assert.equal(noConsumer.cacheWrite.costStatus, "unknown");
});

test("media usage preserves explicit zero and never infers time or cost from bytes", () => {
  const raw = { type: "tokens", input_tokens: 10, output_tokens: 0, total_tokens: 10,
    input_token_details: { audio_tokens: 8, text_tokens: 2, cached_tokens: 0 }, extension: { preserved: true } };
  const original = structuredClone(raw);
  const normalized = normalizeMediaUsage(raw);
  assert.equal(normalized.raw, raw);
  assert.deepEqual(normalized.counters, { inputTokens: 10, outputTokens: 0, totalTokens: 10, inputAudioTokens: 8, inputTextTokens: 2, cachedTokens: 0 });
  assert.equal(normalized.costStatus, "unknown");
  assert.equal(normalized.estimatedCostAmount, null);
  assert.deepEqual(normalizeMediaUsage({ type: "duration", seconds: 1.25 }).counters, { durationSeconds: 1.25 });
  assert.deepEqual(normalizeMediaUsage({ input_characters: 0 }).counters, { inputCharacters: 0 });
  assert.deepEqual(normalizeMediaUsage({ bytes: 32000 }).counters, {});
  assert.deepEqual(normalizeMediaUsage({ input_tokens: null, output_tokens: -1 }).counters, {});
  assert.equal(normalizeMediaUsage(null).usageStatus, "unknown");
  assert.deepEqual(raw, original);
});

test("media accounting deduplicates item terminals and records cumulative usage deltas without regressing", () => {
  const tracker = createMediaUsageTracker({ maxItems: 2 });
  assert.deepEqual(tracker.observe("response:1", { input_tokens: 4, output_tokens: 0, total_tokens: 4 }).counters, { inputTokens: 4, outputTokens: 0, totalTokens: 4 });
  assert.equal(tracker.observe("response:1", { input_tokens: 4, output_tokens: 0, total_tokens: 4 }), null);
  assert.deepEqual(tracker.observe("session", { type: "duration", seconds: 2 }, { cumulative: true }).counters, { durationSeconds: 2 });
  assert.deepEqual(tracker.observe("session", { type: "duration", seconds: 3.5 }, { cumulative: true }).counters, { durationSeconds: 1.5 });
  assert.equal(tracker.observe("session", { type: "duration", seconds: 2 }, { cumulative: true }), null);
  assert.deepEqual(tracker.snapshot().counters, { inputTokens: 4, outputTokens: 0, totalTokens: 4, durationSeconds: 3.5 });
  assert.throws(() => tracker.observe("response:2", { total_tokens: 1 }), { code: "MEDIA_USAGE_CAPACITY" });
});

test("media pricing separates modalities and caches and rejects incomplete counters", () => {
  const pricing = { currency: "USD", billingUnit: "1M tokens", inputPer1mTokens: 4, cachedInputPer1mTokens: 0.4,
    outputPer1mTokens: 24, channels: { audio: { inputPer1mTokens: 32, cachedInputPer1mTokens: 0.4, outputPer1mTokens: 64 },
      image: { inputPer1mTokens: 5, cachedInputPer1mTokens: 0.5 } } };
  const raw = { input_tokens: 100, output_tokens: 30, total_tokens: 130,
    input_token_details: { text_tokens: 20, audio_tokens: 70, image_tokens: 10, cached_tokens: 15,
      cached_tokens_details: { text_tokens: 5, audio_tokens: 8, image_tokens: 2 } },
    output_token_details: { text_tokens: 10, audio_tokens: 20 } };
  const original = structuredClone(raw);
  const cost = estimateMediaCost(normalizeMediaUsage(raw), pricing);
  assert.equal(cost.costStatus, "priced");
  assert.ok(Math.abs(cost.estimatedCostAmount - (15 * 4 + 5 * 0.4 + 62 * 32 + 8 * 0.4 + 8 * 5 + 2 * 0.5 + 10 * 24 + 20 * 64) / 1000000) < 1e-12);
  assert.deepEqual(raw, original);
  for (const broken of [
    { ...raw, total_tokens: 999 },
    { ...raw, output_token_details: { text_tokens: 10 } },
    { ...raw, input_token_details: { ...raw.input_token_details, cached_tokens_details: undefined } },
    { ...raw, input_token_details: { ...raw.input_token_details, image_tokens: 9 } }
  ]) assert.equal(estimateMediaCost(normalizeMediaUsage(broken), pricing).estimatedCostAmount, null);
  assert.equal(estimateMediaCost(normalizeMediaUsage(raw), { ...pricing, channels: {} }).estimatedCostAmount, null);
  assert.equal(estimateMediaCost({ ...normalizeMediaUsage(raw), usageStatus: "partial" }, pricing).estimatedCostAmount, null);
  const zero = normalizeMediaUsage({ input_tokens: 0, output_tokens: 0, total_tokens: 0, input_token_details: { cached_tokens: 0 } });
  assert.equal(estimateMediaCost(zero, pricing).estimatedCostAmount, 0);
});

test("media token pricing assigns unreported detail only to the route's native channel", () => {
  const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);
  const tts = { billingUnit: "1M tokens", inputPer1mTokens: 0.6, channels: { audio: { outputPer1mTokens: 12 } } };
  const speech = normalizeMediaUsage({ input_tokens: 20, output_tokens: 1000, total_tokens: 1020 });
  close(estimateMediaCost(speech, tts, { route: "audio/speech" }).estimatedCostAmount, (20 * 0.6 + 1000 * 12) / 1e6);
  assert.equal(estimateMediaCost(speech, tts).estimatedCostAmount, null);

  const stt = { billingUnit: "1M tokens", inputPer1mTokens: 1.25, outputPer1mTokens: 5, channels: { audio: { inputPer1mTokens: 3 } } };
  const transcript = normalizeMediaUsage({ type: "tokens", input_tokens: 110, output_tokens: 30, total_tokens: 140,
    input_token_details: { text_tokens: 10, audio_tokens: 100 } });
  const expected = (10 * 1.25 + 100 * 3 + 30 * 5) / 1e6;
  close(estimateMediaCost(transcript, stt, { route: "audio/transcriptions" }).estimatedCostAmount, expected);
  close(estimateMediaCost(transcript, stt).estimatedCostAmount, expected);

  const image = { billingUnit: "1M tokens", inputPer1mTokens: 5, channels: { image: { inputPer1mTokens: 8, outputPer1mTokens: 30 } } };
  const edit = normalizeMediaUsage({ input_tokens: 300, output_tokens: 4000,
    input_tokens_details: { text_tokens: 50, image_tokens: 250 } });
  close(estimateMediaCost(edit, image, { route: "images/edits" }).estimatedCostAmount, (50 * 5 + 250 * 8 + 4000 * 30) / 1e6);
  assert.equal(estimateMediaCost(normalizeMediaUsage({ input_tokens: 300, output_tokens: 4000 }), image,
    { route: "images/edits" }).estimatedCostAmount, null);

  const tracker = createMediaUsageTracker({ pricing: tts, route: "audio/speech" });
  tracker.observe("speech", { input_tokens: 20, output_tokens: 1000, total_tokens: 1020 });
  assert.equal(tracker.snapshot().costStatus, "priced");
});

test("media duration and character pricing use explicit units and distinguish unknown from free", () => {
  const duration = normalizeMediaUsage({ type: "duration", seconds: 90 });
  assert.ok(Math.abs(estimateMediaCost(duration, { currency: "USD", billingUnit: "minute", perMinute: 0.006 }).estimatedCostAmount - 0.009) < 1e-12);
  const realtime = { currency: "USD", billingUnit: "minute", realtimeAudioDurationPerMinute: 0.034, realtimeAudioDurationPerSecond: 0.00057 };
  assert.ok(Math.abs(estimateMediaCost(duration, realtime).estimatedCostAmount - 0.051) < 1e-12);
  assert.equal(estimateMediaCost(duration, { ...realtime, realtimeAudioDurationPerMinute: 0 }).estimatedCostAmount, 0);
  assert.equal(estimateMediaCost(normalizeMediaUsage({ input_characters: 1000 }), { currency: "USD", billingUnit: "1M characters", per1mCharacters: 15 }).estimatedCostAmount, 0.015);
  for (const pricing of [null, {}, { ...realtime, status: "unavailable" }, { currency: "USD", billingUnit: "image", perImage: 1 }]) {
    assert.equal(estimateMediaCost(duration, pricing).estimatedCostAmount, null);
  }
  assert.equal(estimateMediaCost(normalizeMediaUsage(null), realtime).estimatedCostAmount, null);
});

test("duration billing increments round each item without changing raw counters or unconfigured prices", () => {
  const pricing = { billingUnit: "second", perSecond: 0.10 / 3600, billingIncrementSeconds: 1 };
  for (const [seconds, billed] of [[0, 0], [0.001, 1], [0.999, 1], [1, 1], [1.001, 2], [1.5, 2], [2, 2]]) {
    const usage = normalizeMediaUsage({ type: "duration", seconds });
    const cost = estimateMediaCost(usage, pricing);
    assert.equal(cost.costStatus, "priced");
    assert.equal(cost.estimatedCostAmount, billed * pricing.perSecond, `${seconds} seconds`);
    assert.equal(cost.components[0].quantity, billed);
    assert.equal(usage.counters.durationSeconds, seconds);
    assert.equal(usage.raw.seconds, seconds);
  }
  const usage = normalizeMediaUsage({ type: "duration", seconds: 1.5 });
  assert.equal(estimateMediaCost(usage, { billingUnit: "second", perSecond: 1 }).estimatedCostAmount, 1.5);
  assert.equal(estimateMediaCost(usage, { billingUnit: "minute", perMinute: 60 }).estimatedCostAmount, 1.5);
  assert.equal(estimateMediaCost(usage, { billingUnit: "minute", perMinute: 60, billingIncrementSeconds: 1 }).estimatedCostAmount, 2);
  assert.equal(estimateMediaCost(usage, { ...pricing, perSecond: 0 }).estimatedCostAmount, 0);
  assert.equal(estimateMediaCost(normalizeMediaUsage(null), pricing).costStatus, "unknown");
  const tracker = createMediaUsageTracker({ pricing });
  pricing.billingIncrementSeconds = 10;
  tracker.observe("first", { type: "duration", seconds: 0.4 }, { cumulative: true });
  tracker.observe("first", { type: "duration", seconds: 0.9 }, { cumulative: true });
  tracker.observe("second", { type: "duration", seconds: 0.4 });
  assert.equal(tracker.snapshot().estimatedCostAmount, 2 * pricing.perSecond);
  assert.equal(tracker.observe("second", { type: "duration", seconds: 0.4 }), null);
  tracker.observe("first", { type: "duration", seconds: 1.1 }, { cumulative: true });
  assert.equal(tracker.snapshot().estimatedCostAmount, 3 * pricing.perSecond);
  assert.equal(tracker.snapshot().counters.durationSeconds, 1.5);
});

test("invalid duration billing increments are rejected rather than treated as continuous prices", () => {
  for (const value of [0, -1, "1", null, true, Infinity, NaN]) {
    const pricing = { billingUnit: "second", perSecond: 1, billingIncrementSeconds: value };
    assert.throws(() => compilePricingPolicy(pricing), /billingIncrementSeconds/);
    assert.throws(() => estimateMediaCost(normalizeMediaUsage({ type: "duration", seconds: 1.5 }), pricing), /billingIncrementSeconds/);
  }
  assert.throws(() => compilePricingPolicy({ billingUnit: "1M tokens", billingIncrementSeconds: 1 }), /billingIncrementSeconds/);
});

test("imported MAI transcription prices retain their second increment in Azure media accounting", () => {
  const card = findPricingDefinitionForModel({ pricingRef: "mai-transcribe-2" });
  const imported = {};
  upsertPricingCatalogEntry(imported, card);
  const model = { id: "transcribe", pricingRef: card.id, hostingMode: "azure" };
  const pricing = resolveMediaPricing(imported, model, { provider: "azure-speech" }, { definition: card },
    "https://resource.cognitiveservices.azure.com/speechtotext/transcriptions:transcribe");
  assert.equal(pricing.billingIncrementSeconds, 1);
  assert.equal(estimateMediaCost(normalizeMediaUsage({ type: "duration", seconds: 1.5 }), pricing).estimatedCostAmount, 2 * card.pricing.perSecond);
});

test("media tracker sums USD unit prices regardless of legacy labels and preserves unknowns and snapshots", () => {
  const pricing = { currency: "USD", billingUnit: "minute", perMinute: 0.006 };
  const tracker = createMediaUsageTracker({ pricing });
  tracker.observe("first", { type: "duration", seconds: 30 });
  pricing.perMinute = 100;
  tracker.observe("first", { type: "duration", seconds: 60 }, { cumulative: true });
  tracker.observe("first", { type: "duration", seconds: 10 }, { cumulative: true });
  assert.equal(tracker.snapshot().estimatedCostAmount, 0.006);
  assert.equal(tracker.observe("first", { type: "duration", seconds: 60 }), null);
  tracker.observe("second", { type: "duration", seconds: 60 }, { pricing: { currency: "EUR", billingUnit: "minute", perMinute: 0.01 } });
  tracker.observe("third", { type: "duration", seconds: 60 }, { pricing: { billingUnit: "minute", perMinute: 0.002 } });
  assert.equal(tracker.snapshot().estimatedCostAmount, 0.018000000000000002);
  assert.equal(tracker.snapshot().currency, "USD");
  assert.deepEqual(tracker.snapshot().knownCostAmounts, { USD: 0.018000000000000002 });
  tracker.observe("missing", null);
  assert.equal(tracker.snapshot().usageStatus, "partial");
  assert.equal(tracker.snapshot().unknownUsageItems, 1);
  assert.equal(tracker.snapshot().unknownCostItems, 1);
  recordMediaUsage("media-mixed", tracker.snapshot(), { keyId: "media-mixed-key" });
  assert.deepEqual(getStats().perModel["media-mixed"].media.costAmounts, { USD: 0.018000000000000002 });
  assert.equal(getStats().perModel["media-mixed"].media.estimatedCostAmount, null);
});

test("media settlement preserves hosting prices and sums USD amounts independent of budget labels", async () => {
  const voice = { id: "whisper-1", pricingRef: "whisper-1" };
  const upstream = { provider: "openai" };
  const pricing = resolveMediaPricing(config, voice, upstream, null, "https://api.openai.com/v1/audio/transcriptions");
  assert.equal(pricing.perMinute, 0.006);
  assert.equal(resolveMediaPricing(config, voice, { provider: "azure-openai" }, null, "https://resource.openai.azure.com/openai/v1/audio/transcriptions"), null);
  assert.equal(resolveMediaPricing(config, voice, upstream, null, "https://custom.example/openai/v1/audio/transcriptions"), null);
  assert.equal(resolveMediaPricing(config, { ...voice, pricing: { inputPer1kTokens: 1 } }, upstream, null, "https://api.openai.com/v1/audio/transcriptions"), null);
  const explicit = { ...voice, pricing: { currency: "EUR", billingUnit: "minute", perMinute: 0.01 } };
  assert.equal(resolveMediaPricing(config, explicit, { provider: "azure-openai" }, null, "https://example.com/speech").currency, "EUR");
  const tracker = createMediaUsageTracker({ pricing });
  tracker.observe("duration", { type: "duration", seconds: 60 });
  const consumer = { keyId: "media-settlement-key", apiKey: { budget: { currency: "EUR" } } };
  settleMediaUsage({ config, consumer, model: voice, usage: tracker.snapshot() });
  const snapshot = await getGovernanceSnapshot(config);
  const budget = snapshot.keys.find(key => key.keyId === consumer.keyId).runtime.budgetWindow;
  assert.equal(budget.spentAmount, 0.006);
  assert.equal(budget.mediaUnknownCostRequests, 0);
  assert.equal(checkUnmeteredRequestAccess(config, { ...consumer, apiKey: { rateLimit: { tpm: 100 } } }).ok, false);
  const foreign = createMediaUsageTracker({ pricing: explicit.pricing });
  foreign.observe("foreign", { type: "duration", seconds: 60 });
  settleMediaUsage({ config, consumer, model: voice, usage: foreign.snapshot() });
  const after = await getGovernanceSnapshot(config);
  assert.equal(after.keys.find(key => key.keyId === consumer.keyId).runtime.budgetWindow.spentAmount, 0.016);
  assert.equal(getStats().perKey[consumer.keyId].estimatedCostCurrency, "USD");
  assert.equal(consumer.apiKey.budget.currency, "EUR");
});

test("media statistics keep missing usage and unpriced requests separate from text pricing", () => {
  recordMediaUsage("media-observed", normalizeMediaUsage({ total_tokens: 0 }), { keyId: "media-key" });
  recordMediaUsage("media-observed", normalizeMediaUsage(null), { keyId: "media-key" });
  const bucket = getStats().perModel["media-observed"].media;
  assert.equal(bucket.requests, 2);
  assert.equal(bucket.observedRequests, 1);
  assert.equal(bucket.unknownUsageRequests, 1);
  assert.equal(bucket.unknownCostRequests, 2);
  assert.equal(bucket.estimatedCostAmount, null);
  assert.equal(bucket.counters.totalTokens, 0);
  assert.deepEqual(getStats().perKey["media-key"].media, bucket);
});