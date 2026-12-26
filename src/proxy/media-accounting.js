import { recordGovernanceMediaUsage } from "../governance.js";
import { findPricingDefinitionForModel } from "../pricing-library.js";
import { recordRuntimeMediaUsage } from "../runtime-store.js";
import { recordMediaUsage, recordUsage } from "../stats.js";

export function resolveMediaPricing(config, model, upstream, descriptor, targetUrl) {
  const overrides = [[model?.pricing, "model.pricing"],
    [config?.access?.pricingCatalog?.[model?.pricingRef], `access.pricingCatalog.${model?.pricingRef}`]];
  for (const [pricing, source] of overrides) {
    if (pricing && Object.keys(pricing).length) return pricing.billingUnit ? structuredClone({ ...pricing, source }) : null;
  }
  const definition = descriptor?.definition || findPricingDefinitionForModel(model);
  const pricing = definition?.pricing;
  let target = null;
  try {
    target = new URL(targetUrl);
  } catch {}
  const azureHost = !!target && /\.(azure\.com|microsoft\.com)$/.test(target.hostname);
  if (["azure-retail-prices-api", "azure-official"].includes(pricing?.sourceType)) {
    // Azure-published card rates apply only when the request is evidently served by Azure.
    const azure = azureHost || model?.hostingMode === "azure" || String(upstream?.provider || "").startsWith("azure");
    if (!azure || pricing.status !== "published" || !pricing.billingUnit) return null;
    return structuredClone({ ...pricing, source: `pricing-library.${definition.id}` });
  }
  const azureEndpoint = !target || azureHost || target.pathname.startsWith("/openai/");
  if (azureEndpoint || model?.hostingMode === "azure" || !["openai", "openai-api"].includes(upstream?.provider)
    || pricing?.sourceType !== "openai-official" || pricing.status !== "published") return null;
  return structuredClone({ ...pricing, source: `pricing-library.${definition.id}` });
}

export function settleMediaUsage({ config, consumer, model, usage, requestContext = {}, routeKey = "", backendRouteKey = "", completed = true }) {
  const snapshot = { ...usage };
  if (!completed) {
    snapshot.usageStatus = "partial";
    snapshot.costStatus = Object.keys(snapshot.knownCostAmounts || {}).length ? "partial" : "unknown";
    snapshot.estimatedCostAmount = null;
  }
  const cost = recordGovernanceMediaUsage(config, consumer, snapshot);
  const occurredAt = new Date().toISOString();
  recordMediaUsage(model.id, snapshot, consumer);
  recordUsage(model.id, { prompt_tokens: cost.promptTokens, completion_tokens: cost.completionTokens,
    total_tokens: cost.totalTokens, cached_tokens: cost.cachedTokens }, { ...requestContext, routeKey, backendRouteKey,
    occurredAt, keyId: consumer?.keyId, cost, mediaUsage: snapshot, usageSource: "upstream" });
  recordRuntimeMediaUsage(config, { ...requestContext, occurredAt, keyId: consumer?.keyId, modelId: model.id,
    routeKey, backendRouteKey, ...cost, estimatedCostAmount: cost.amount, mediaUsage: snapshot });
  return snapshot;
}