import { normalizeTokenChannelUsage, priceTokenChannels, splitTokenChannels } from "../channel-pricing.js";
import { compilePricingPolicy } from "../token-pricing.js";

export function normalizeMediaUsage(raw) {
  const counters = normalizeTokenChannelUsage(raw);
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if (raw.type === "duration" && typeof raw.seconds === "number" && Number.isFinite(raw.seconds) && raw.seconds >= 0) {
      counters.durationSeconds = raw.seconds;
    }
    if (Number.isSafeInteger(raw.input_characters) && raw.input_characters >= 0) counters.inputCharacters = raw.input_characters;
  }
  return { raw, counters, usageStatus: Object.keys(counters).length ? "observed" : "unknown", costStatus: "unknown", estimatedCostAmount: null };
}

export function estimateMediaCost(usage, pricing, { route = "" } = {}) {
  const unknown = { costStatus: "unknown", estimatedCostAmount: null, currency: "USD" };
  if (usage?.usageStatus !== "observed" || !pricing || pricing.status === "unavailable") return unknown;
  if (Object.hasOwn(pricing, "billingIncrementSeconds")) compilePricingPolicy(pricing);
  const counters = usage.counters;
  const valid = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
  let amount = 0;
  const components = [];
  const charge = (counter, quantity, rate, scale) => {
    if (!valid(quantity) || (quantity > 0 && !valid(rate))) return false;
    const cost = quantity === 0 ? 0 : quantity * rate / scale;
    if (!Number.isFinite(cost)) return false;
    amount += cost;
    components.push({ counter, quantity, rate: valid(rate) ? rate : null, scale, amount: cost });
    return true;
  };
  if (pricing.billingUnit === "minute" || pricing.billingUnit === "second") {
    const perMinute = pricing.perMinute ?? pricing.realtimeAudioDurationPerMinute;
    const perSecond = pricing.perSecond ?? pricing.realtimeAudioDurationPerSecond;
    const byMinute = pricing.billingUnit === "minute" && valid(perMinute);
    const seconds = counters.durationSeconds;
    const increment = pricing.billingIncrementSeconds;
    const billedSeconds = increment === undefined ? seconds : Math.ceil(seconds / increment) * increment;
    if (!valid(seconds) || !charge("durationSeconds", billedSeconds, byMinute ? perMinute : perSecond, byMinute ? 60 : 1)) return unknown;
  } else if (pricing.billingUnit === "1M characters") {
    if (!charge("inputCharacters", counters.inputCharacters, pricing.per1mCharacters, 1000000)) return unknown;
  } else if (pricing.billingUnit === "1M tokens" || pricing.billingUnit === "1K tokens") {
    const { split, error } = splitTokenChannels(counters, route);
    if (error) return unknown;
    const rateFor = (channel, name) => {
      const rates = channel === "text" ? pricing : pricing.channels?.[channel];
      return valid(rates?.[`${name}Per1mTokens`]) ? rates[`${name}Per1mTokens`]
        : valid(rates?.[`${name}Per1kTokens`]) ? rates[`${name}Per1kTokens`] * 1000 : undefined;
    };
    const priced = priceTokenChannels(split, rateFor);
    if (priced.error) return unknown;
    amount = priced.amount;
    components.push(...priced.components);
  } else return unknown;
  if (!Number.isFinite(amount)) return unknown;
  return { costStatus: "priced", estimatedCostAmount: amount, currency: "USD", components };
}

export function createMediaUsageTracker({ maxItems = 1024, pricing = null, route = "" } = {}) {
  const seen = new Map();
  const totals = {};
  const defaultPricing = structuredClone(pricing);
  return {
    observe(identity, usage, { cumulative = false, pricing: eventPricing = defaultPricing } = {}) {
      const normalized = normalizeMediaUsage(usage);
      if (typeof identity !== "string" || identity.length > 512) throw Object.assign(new Error("Media usage identity exceeded its limit"), { code: "MEDIA_USAGE_CAPACITY" });
      const entry = seen.get(identity);
      const previous = entry?.counters;
      if (previous && Object.keys(previous).length && !cumulative) return null;
      if (!entry && seen.size >= maxItems) throw Object.assign(new Error("Media usage event capacity exceeded"), { code: "MEDIA_USAGE_CAPACITY" });
      const counters = {};
      const snapshot = { ...previous };
      for (const [name, value] of Object.entries(normalized.counters)) {
        if (previous && Object.hasOwn(previous, name) && value <= previous[name]) continue;
        counters[name] = value - (previous?.[name] ?? 0);
        snapshot[name] = value;
        totals[name] = (totals[name] ?? 0) + counters[name];
      }
      seen.set(identity, { counters: snapshot, pricing: entry ? entry.pricing : structuredClone(eventPricing) });
      if (!Object.keys(counters).length) return null;
      return { ...normalized, counters };
    },
    snapshot() {
      const knownCostAmounts = {};
      const pricingSources = new Set();
      let unknownCostItems = 0;
      let unknownUsageItems = 0;
      for (const entry of seen.values()) {
        if (entry.pricing?.source) pricingSources.add(entry.pricing.source);
        const usageStatus = Object.keys(entry.counters).length ? "observed" : "unknown";
        if (usageStatus === "unknown") unknownUsageItems += 1;
        const cost = estimateMediaCost({ counters: entry.counters, usageStatus }, entry.pricing, { route });
        if (cost.costStatus !== "priced") unknownCostItems += 1;
        else knownCostAmounts[cost.currency] = (knownCostAmounts[cost.currency] ?? 0) + cost.estimatedCostAmount;
      }
      const currencies = Object.keys(knownCostAmounts);
      const priced = seen.size > 0 && unknownCostItems === 0 && currencies.length === 1;
      return { counters: { ...totals }, usageStatus: Object.keys(totals).length ? unknownUsageItems ? "partial" : "observed" : "unknown",
        costStatus: priced ? "priced" : currencies.length ? "partial" : "unknown",
        estimatedCostAmount: priced ? knownCostAmounts[currencies[0]] : null, currency: priced ? currencies[0] : null,
        knownCostAmounts, unknownCostItems, unknownUsageItems, pricingSources: [...pricingSources] };
    }
  };
}