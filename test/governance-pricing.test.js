import assert from "node:assert/strict";
import test from "node:test";
import { acquireRequestGovernance, getGovernanceSnapshot, recordGovernanceMediaUsage, recordGovernanceUsage } from "../src/governance.js";
import { listPricingDefinitions } from "../src/pricing-library.js";

const ROUTER = { id: "model-router", targetModel: "model-router", pricingRef: "model-router" };
const ACTUAL = { id: "gpt-4o", targetModel: "gpt-4o", pricingRef: "gpt-4o" };
const USAGE = { prompt_tokens: 1000, completion_tokens: 1000 };
let consumerIndex = 0;

test("settlement after a budget policy change preserves the new window and the request's original price", async t => {
  const now = Date.parse("2026-10-14T10:00:00Z");
  t.mock.method(Date, "now", () => now);
  const keyId = "hot-budget";
  const make = (windowType, price) => {
    const apiKey = { id: keyId, budget: { limitAmount: 1, windowType } };
    const model = { id: "sample", pricing: { inputPer1kTokens: price, outputPer1kTokens: 1 } };
    return { config: { models: [model], apiKeys: [apiKey] }, consumer: { keyId, apiKey }, model };
  };
  const old = make("monthly", 3);
  const current = make("daily", 1);
  const admit = ({ config, consumer, model }) => acquireRequestGovernance(config, consumer, model);
  const settle = ({ config, consumer, model }, prompt_tokens) =>
    recordGovernanceUsage(config, consumer, model, { prompt_tokens, completion_tokens: 0 });
  const pending = await admit(old);
  settle(old, 100);
  const next = await admit(current);
  assert.equal(next.ok, true);
  settle(current, 1200);
  next.lease.release();
  assert.equal((await admit(current)).code, "KEY_BUDGET_EXCEEDED");
  settle(old, 100);
  pending.lease.release();
  recordGovernanceMediaUsage(old.config, old.consumer, { knownCostAmounts: { USD: 0.2 }, costStatus: "priced" });
  const snapshot = await getGovernanceSnapshot(current.config, { readOnly: true });
  const { budgetWindow } = snapshot.keys[0].runtime;
  assert.equal(budgetWindow.key, "2026-10-14");
  assert.equal(budgetWindow.requests, 4);
  assert.equal(budgetWindow.spentAmount, 2);
  assert.equal((await admit(current)).code, "KEY_BUDGET_EXCEEDED");
});

function calculateCost(models, actualModelName, access = {}) {
  consumerIndex += 1;
  return recordGovernanceUsage({
    models,
    access: { budgets: { enabled: false, defaultCurrency: "USD" }, ...access }
  }, {
    keyId: `pricing-regression-${consumerIndex}`, apiKey: {}
  }, models[0], USAGE, Date.now(), actualModelName);
}

test("Model Router pricing does not require an actual-model route", () => {
  const configured = calculateCost([ROUTER, ACTUAL], "gpt-4o");
  for (const actualModelName of ["gpt-4o", "gpt-4o-2024-11-20"]) {
    const libraryOnly = calculateCost([ROUTER], actualModelName);
    assert.equal(libraryOnly.amount, configured.amount);
    assert.equal(libraryOnly.actualModelCostAmount, configured.actualModelCostAmount);
    assert.equal(libraryOnly.modelRouterCostAmount, configured.modelRouterCostAmount);
    assert.equal(libraryOnly.configured, true);
    assert.match(libraryOnly.source, /actual:pricing-library\.gpt-4o/);
  }
});

test("Model Router unknown actual pricing remains explicitly unmetered", () => {
  for (const actualModelName of ["unknown-router-backend", "model-router", ""]) {
    const cost = calculateCost([ROUTER], actualModelName);
    assert.equal(cost.actualModelCostAmount, 0);
    assert.equal(cost.amount, cost.modelRouterCostAmount);
    assert.equal(cost.configured, false);
    assert.doesNotMatch(cost.source, /actual:/);
  }
});

test("Model Router custom pricing is not inherited by an actual-model catalog entry", () => {
  const router = { ...ROUTER, pricing: { inputPer1kTokens: 2, outputPer1kTokens: 77 } };
  const cost = calculateCost([router], "custom-backend", {
    pricingCatalog: { "custom-backend": { inputPer1kTokens: 0.003, outputPer1kTokens: 0.004 } }
  });
  assert.equal(cost.modelRouterCostAmount, 2);
  assert.equal(cost.actualModelCostAmount, 0.007);
  assert.equal(cost.amount, 2.007);
  assert.equal(cost.configured, true);
});

test("direct models retain their configured pricing overrides", () => {
  const model = { ...ACTUAL, pricing: { inputPer1kTokens: 1, outputPer1kTokens: 2 } };
  const cost = calculateCost([model], "gpt-4o");
  assert.equal(cost.amount, 3);
  assert.equal(cost.actualModelCostAmount, 3);
  assert.equal(cost.modelRouterCostAmount, 0);
});

test("text and router rates are USD units without rewriting legacy currency metadata", () => {
  const router = { ...ROUTER, pricing: { currency: "EUR", inputPer1kTokens: 2 } };
  const access = { budgets: { enabled: false, defaultCurrency: "CNY" },
    pricingCatalog: { custom: { currency: "usd", inputPer1kTokens: 0.003, outputPer1kTokens: 0.004 } } };
  const before = structuredClone({ router, access });
  const cost = calculateCost([router], "custom", access);
  assert.equal(cost.amount, 2.007);
  assert.equal(cost.currency, "USD");
  assert.deepEqual({ router, access }, before);
});

test("Copilot bindings share the canonical model's catalog and card prices unless the mapping row sets its own", () => {
  const definition = listPricingDefinitions().find(card => card.id === "gemini-4-carbon");
  const metadata = { modelDescriptor: { provider: "github-copilot", definition }, backendRouteKey: "chat/completions" };
  const selectedBinding = { channelId: "copilot-a", sourceModelId: "gemini-4-carbon" };
  const model = { id: "carbon", targetModel: "gemini-4-carbon", pricingRef: "gemini-4-carbon", selectedBinding };
  const access = { budgets: { enabled: false, defaultCurrency: "USD" } };
  const record = (config, effective) => {
    consumerIndex += 1;
    return recordGovernanceUsage(config, { keyId: `copilot-pricing-${consumerIndex}`, apiKey: {} }, effective, USAGE,
      Date.now(), "", metadata);
  };
  const config = { models: [{ id: "carbon", selectedBinding }], access };
  const card = record(config, model);
  assert.equal(card.costStatus, "priced");
  assert.ok(Math.abs(card.amount - (1000 * 4 + 1000 * 20) / 1e6) < 1e-12);
  assert.equal(card.source, "actual:pricing-library.gemini-4-carbon");
  const catalog = record({ ...config, access: { ...access, pricingCatalog: { "gemini-4-carbon": { inputPer1mTokens: 1, outputPer1mTokens: 2 } } } }, model);
  assert.ok(Math.abs(catalog.amount - 0.003) < 1e-12);
  assert.equal(catalog.source, "actual:access.pricingCatalog.gemini-4-carbon");
  const row = record(config, { ...model, pricing: { inputPer1mTokens: 10, outputPer1mTokens: 10 } });
  assert.ok(Math.abs(row.amount - 0.02) < 1e-12);
  assert.equal(row.source, "actual:channel.copilot-a");
});
