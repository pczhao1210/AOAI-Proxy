import assert from "node:assert/strict";
import test, { after, afterEach, before } from "node:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { installAdminDom } from "./lib/admin-dom.js";
import { createServer } from "vite";
import toast from "react-hot-toast";
import { resetModelStats } from "../admin-ui/src/api.js";
import { formatBillingTier, formatCacheHitRatio, formatDateTime, formatRuntimeNumber, formatTokenCountCompact, formatTokenSummary, getModelBillingRows } from "../admin-ui/src/utils.js";

let dom;
let vite;
let viteCacheDir;
let React;
let testing;
let RuntimeTab;
let I18nProvider;
let useI18n;
const fallback = (_key, value) => value;
const tokens = {
  promptTokens: 1000, cachedTokens: 250, completionTokens: 100, totalTokens: 1100,
  cacheWrite: { requests: 1, tokens: 50 },
  estimatedCostAmount: 0.75, estimatedCostCurrency: "USD"
};
const tier = (lower, upper) => ({ kind: "tier", promptTokensAtLeast: lower, promptTokensBelow: upper });
const row = (actualModelId, billingTier, extra = {}) => ({ ...tokens, actualModelId, tier: billingTier, requests: 1, ...extra });

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

before(async () => {
  dom = installAdminDom("http://localhost/admin/settings/service");
  React = await import("react");
  testing = await import("@testing-library/react/pure.js");
  viteCacheDir = await mkdtemp(`${tmpdir()}/aoai-runtime-stats-vite-`);
  vite = await createServer({
    configFile: fileURLToPath(new URL("../admin-ui/vite.config.js", import.meta.url)),
    root: fileURLToPath(new URL("..", import.meta.url)),
    cacheDir: viteCacheDir,
    resolve: { dedupe: ["react", "react-dom"] },
    server: { middlewareMode: true, watch: null, ws: false },
    appType: "custom"
  });
  ({ default: RuntimeTab } = await vite.ssrLoadModule("/admin-ui/src/components/RuntimeTab.jsx"));
  ({ I18nProvider, useI18n } = await vite.ssrLoadModule("/admin-ui/src/i18n.jsx"));
});

afterEach(async () => {
  await testing.act(async () => {
    toast.remove();
    testing.cleanup();
  });
  window.history.replaceState(null, "", "/admin/settings/service");
  window.localStorage.clear();
});

after(async () => {
  await vite?.close();
  if (viteCacheDir) await rm(viteCacheDir, { recursive: true, force: true });
  dom?.restore();
});

function runtimeProps(overrides = {}) {
  return {
    persistenceRuntime: {}, loggingRuntime: {}, runtimeStore: {},
    governanceKeys: [], perKeyStats: {}, modelStats: {},
    analytics: {}, recentSignals: {}, runtimeFilters: {}, runtimeKeyOptions: [],
    formatDateTime: value => value, t: fallback,
    ...overrides
  };
}

function renderRuntime(overrides = {}) {
  const view = testing.render(React.createElement(RuntimeTab, runtimeProps(overrides)));
  view.container.querySelector("#runtime-models").open = true;
  return view;
}

test("usage tabs expose their selected section outside the collapsed overview, including target-model grouping", async () => {
  const { PageSections } = await vite.ssrLoadModule("/admin-ui/src/components/ui.jsx");
  function Form() {
    const [tab, setTab] = React.useState("models");
    const [group, setGroup] = React.useState("public");
    return React.createElement("div", null,
      ...["models", "keys", "analytics", "signals"].map(id => React.createElement("button", { key: id, onClick: () => setTab(id) }, id)),
      React.createElement("button", { onClick: () => setGroup("canonical") }, "Target grouping"),
      React.createElement(PageSections, { sections: ["runtime-overview", `runtime-${tab}`] },
        React.createElement(RuntimeTab, runtimeProps({ usageTab: tab, grouping: group, canonicalModels: [] }))));
  }
  const view = testing.render(React.createElement(Form));
  const summary = view.container.querySelector(".runtime-overview-disclosure");
  assert.ok(summary);
  assert.equal(summary.open, false);
  for (const id of ["keys", "analytics", "signals", "models", "keys", "models"]) {
    testing.fireEvent.click(view.getByRole("button", { name: id, exact: true }));
    assert.ok(view.container.querySelector(`#runtime-${id}`));
    assert.equal(view.container.querySelector(`#runtime-${id}`).closest("details:not([open])"), null);
    assert.equal(view.container.querySelectorAll(".settings-section").length, 1);
  }
  testing.fireEvent.click(view.getByRole("button", { name: "Target grouping" }));
  const table = view.container.querySelector("#runtime-models .runtime-channel-accounting");
  assert.ok(table);
  assert.equal(table.closest("[hidden], details:not([open])"), null);
  assert.equal(view.getAllByRole("combobox", { name: "Key", exact: true }).length, 1);
  assert.equal(view.getByRole("combobox", { name: "Key", exact: true }).closest("details"), null);
});

test("canonical model expansion shows recorded channel subtotals and unknown history without repricing it", () => {
  const amounts = { requests: 2, errors: 0, promptTokens: 20000, cachedTokens: 10, cacheWrite: { observedTokens: 1234, tokens: null }, completionTokens: 5000,
    totalTokens: 25000, knownCostAmounts: { USD: 1.25 }, unknownCostRequests: 1 };
  const view = renderRuntime({ canonicalModels: [
    { canonicalModelId: "canonical-name", ...amounts, channels: [
      { channelId: "retired-east", ...amounts, promptTokens: 12000, details: [{ ...amounts, modelId: "old-public", sourceModelId: "old-deployment" }] },
      { channelId: "west", ...amounts, promptTokens: 8000, details: [] }
    ] }, { canonicalModelId: null, channels: [], knownCostAmounts: {}, unknownCostRequests: null }
  ], canonicalWindowTruncated: true, canonicalFilters: { keyId: "team", timeRange: "24h" } });
  const panel = testing.within(view.container.querySelector(".runtime-channel-accounting"));
  const button = panel.getByRole("button", { name: "canonical-name" });
  assert.equal(button.getAttribute("aria-expanded"), "false");
  assert.equal(panel.getByText("20 K").title, "20,000 tokens");
  assert.equal(panel.getByText("1.23 K").closest("td").textContent, "1.23 K *");
  assert.ok(panel.getByText("25 K"));
  assert.ok(panel.getByText("Not recorded"));
  assert.ok(panel.getByRole("status").textContent.includes("Partial time window"));
  assert.equal(panel.queryByText("retired-east"), null);
  testing.fireEvent.click(button);
  assert.equal(button.getAttribute("aria-expanded"), "true");
  assert.ok(panel.getByText("12 K"));
  assert.ok(panel.getByText("8 K"));
  assert.ok(panel.getByText(/old-public · old-deployment/));
  assert.ok(panel.getByText("team · 24h"));
  testing.fireEvent.click(button);
  assert.equal(panel.queryByText("west"), null);
});

test("overview separates scoped metrics, dated buckets and unfiltered system health", () => {
  const view = renderRuntime({
    totals: { ...tokens, requests: 12, errors: 2 },
    snapshotFilters: { keyId: "key", timeRange: "24h" },
    runtimeFilters: { keyId: "key", timeRange: "24h" },
    persistenceRuntime: { databaseAccessState: "ready" },
    analytics: { rollups: { hourly: [{ ...tokens, bucketStart: "2026-01-01T00:00:00.000Z" }] } }
  });
  const overview = view.container.querySelector("#runtime-overview");
  const metrics = overview.querySelector(".runtime-metrics");
  assert.deepEqual([...metrics.querySelectorAll(".stat-label")].map(label => label.textContent), [
    "Requests", "Errors", "Reference Cost", "Input Total (Including Cache)", "Output Tokens", "Cache Hit Ratio"
  ]);
  assert.ok(testing.within(metrics).getByText("1 K"));
  assert.ok(testing.within(metrics).getByText("100"));
  assert.equal(metrics.querySelector(".stat-note").textContent, "Cost estimates may be incomplete.");
  assert.match(overview.querySelector(".runtime-periods").textContent, /2026-01-01T00:00:00.000Z/);
  assert.ok(overview.querySelector(".runtime-health-grid"));
  assert.equal(overview.querySelector(".runtime-sync-details").open, false);
});

test("disabled Log Analytics upload hides historical counters without hiding the statistics event queue", () => {
  for (const loggingRuntime of [
    { logAnalyticsEnabled: false, logAnalyticsConfigured: false },
    { logAnalyticsEnabled: false, logAnalyticsConfigured: true, enabled: true, configured: true },
    { enabled: false, configured: false },
    {}
  ]) {
    const view = renderRuntime({
      loggingRuntime: { ...loggingRuntime, queueLength: 0, queueBytes: 0, droppedEntries: 73, flushFailures: 91 },
      runtimeStore: { queueLength: 12 }
    });
    const card = view.getByText("Log Analytics Upload").closest("div");
    assert.equal(card.querySelector("dd").textContent, "Disabled");
    assert.equal(card.querySelector("small"), null);
    assert.equal(card.textContent.includes("73"), false);
    assert.equal(card.textContent.includes("91"), false);
    assert.equal(view.getByText("Event Queue").closest("div").querySelector("dd").textContent, "12");
    view.unmount();
  }
});

test("enabled Log Analytics upload retains queue, drops and failures for configured and incomplete states", () => {
  for (const loggingRuntime of [
    { logAnalyticsEnabled: true, logAnalyticsConfigured: true },
    { logAnalyticsEnabled: true, logAnalyticsConfigured: false },
    { enabled: true, configured: true }
  ]) {
    const noteCalls = [];
    const view = renderRuntime({
      loggingRuntime: { ...loggingRuntime, queueLength: 2, queueBytes: 100, droppedEntries: 3, flushFailures: 4 },
      t: (key, value, params) => {
        if (key === "runtime.logSinkNote") noteCalls.push(params);
        return value;
      }
    });
    const card = view.getByText("Log Analytics Upload").closest("div");
    assert.equal(card.querySelector("dd").textContent,
      (loggingRuntime.logAnalyticsConfigured ?? loggingRuntime.configured) ? "configured" : "incomplete");
    assert.ok(card.querySelector("small"));
    assert.match(card.querySelector("small").textContent, /Queue.*Drops.*Failures/);
    assert.deepEqual(noteCalls, [{ count: 2, bytes: 100, drops: 3, failures: 4 }]);
    view.unmount();
  }
});

test("overview keeps aligned filters below its heading and timestamp out of the filter row", () => {
  const changes = [];
  let syncs = 0;
  const view = renderRuntime({
    statsUpdatedAt: "2026-10-10T03:23:53.555Z",
    runtimeKeyOptions: [{ value: "key", label: "Example Key" }],
    onRuntimeFilterChange: patch => changes.push(patch),
    onSyncRuntime: () => { syncs += 1; }
  });
  const overview = view.container.querySelector("#runtime-overview");
  assert.equal(overview.querySelector(".panel-head .runtime-filter-toolbar"), null);
  const toolbar = overview.querySelector(".section-body > .runtime-filter-toolbar");
  assert.ok(toolbar);
  assert.match(overview.querySelector(".panel-head").textContent, /Updated: 2026-10-10T03:23:53.555Z/);
  assert.equal(toolbar.textContent.includes("Updated:"), false);
  assert.deepEqual([...toolbar.querySelectorAll(".field-label")].map(label => label.textContent), ["Key", "Time Range"]);
  testing.fireEvent.change(view.getByLabelText("Key"), { target: { value: "key" } });
  testing.fireEvent.change(view.getByLabelText("Time Range"), { target: { value: "7d" } });
  testing.fireEvent.click(view.getByRole("button", { name: "Sync Now" }));
  assert.deepEqual(changes, [{ keyId: "key" }, { timeRange: "7d" }]);
  assert.equal(syncs, 1);
  view.rerender(React.createElement(RuntimeTab, runtimeProps({ runtimeSyncBusy: true })));
  assert.equal(view.getByRole("button", { name: "Syncing..." }).disabled, true);
});

test("partial memory snapshots and unloaded governance balances are explicit instead of zero-cost success", () => {
  const view = renderRuntime({
    statsSnapshot: { source: "memory", partial: true, error: { message: "database unavailable" } },
    governanceKeys: [{ keyId: "unloaded-key", budget: { enabled: true, limitAmount: 5 },
      runtime: { known: false, totalRequests: 0, totalErrors: 0, budgetWindow: { spentAmount: 0 } } }]
  });
  assert.ok(view.getByText(/Current-process cumulative counters/));
  assert.ok(view.getByText(/database unavailable/));
  const row = view.getByText("unloaded-key").closest("tr");
  assert.match(row.textContent, /Not loaded/);
  assert.doesNotMatch(row.textContent, /0\.0000/);
});

test("runtime numbers retain exact small rates and large integer token counters", () => {
  assert.equal(formatRuntimeNumber(123456789), "123,456,789");
  assert.equal(formatRuntimeNumber(0.0028), "0.0028");
  assert.equal(formatRuntimeNumber(0), "0");
  for (const value of [undefined, null, NaN, Infinity, -1, "100"]) assert.equal(formatRuntimeNumber(value), "—");
});

test("usage tables compact input, cache and output like the overview while retaining exact counts", () => {
  const usage = {
    ...tokens, requests: 2441, errors: 10, promptTokens: 226591147, cachedTokens: 200783853,
    cacheWrite: { requests: 2441, tokens: null, observedTokens: 21475725 }, completionTokens: 1336997
  };
  const view = renderRuntime({
    modelStats: { model: usage }, governanceKeys: [{ keyId: "team" }], perKeyStats: { team: usage },
    analytics: { rollups: { hourly: [{ ...usage, bucketStart: "2026-12-25T08:00:00Z" }] } }
  });
  for (const id of ["runtime-models", "runtime-keys", "runtime-analytics"]) {
    const cells = testing.within(view.container.querySelector(`#${id} tbody tr`));
    assert.equal(cells.getByText("226.59 M").title, "226,591,147 tokens");
    assert.equal(cells.getByText("200.78 M").title, "200,783,853 tokens");
    assert.equal(cells.getByText("21.48 M").title, "21,475,725 tokens");
    assert.equal(cells.getByText("1.34 M").title, "1,336,997 tokens");
    assert.ok(cells.getByText("88.6%"));
    assert.ok(cells.getByText("2,441"));
  }
  assert.match(formatTokenSummary(usage), /226\.59 M.*200\.78 M.*21\.48 M.*1\.34 M/);
});

test("compact token counts switch to K and M with at most two rounded decimals", () => {
  for (const [value, expected] of [
    [0, "0"], [999, "999"], [1000, "1 K"], [1004, "1 K"], [1005, "1.01 K"], [1234, "1.23 K"], [1500, "1.5 K"],
    [272001, "272 K"], [999994, "999.99 K"], [999995, "1 M"], [1234500, "1.23 M"], [1235000, "1.24 M"],
    [12458632, "12.46 M"], [123456789012, "123,456.79 M"], [Number.MAX_SAFE_INTEGER, "9,007,199,254.74 M"]
  ]) assert.equal(formatTokenCountCompact(value), expected, String(value));
  for (const value of [undefined, null, NaN, Infinity, -1, 0.5, "1000", Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(formatTokenCountCompact(value), "—");
  }
});

test("tiered cards expose flat history without fabricating short tiers and require explicit price repair", async () => {
  const definition = { id: "gpt-6-astra", pricing: {
    tiering: { basis: "inputTokensIncludingCache", method: "whole-request" },
    tiers: [{ id: "short <=272K", promptTokensBelow: 272001, inputPer1mTokens: 10 },
      { id: "long >272K", promptTokensAtLeast: 272001, inputPer1mTokens: 20 }]
  } };
  let repairs = 0;
  const view = renderRuntime({
    pricingLibrary: [definition],
    config: { models: [{ id: "gpt-6-astra", pricing: { inputPer1mTokens: 10 } }] },
    modelStats: { "gpt-6-astra": { ...tokens, billingTiers: [row("gpt-6-astra", { kind: "flat" })] } },
    onApplyCardPricing: ids => { repairs += 1; assert.deepEqual(ids, ["gpt-6-astra"]); }
  });
  assert.equal(repairs, 0);
  testing.fireEvent.click(view.getByRole("button", { name: "Expand gpt-6-astra" }));
  assert.equal(view.container.querySelector(".model-breakdown tbody tr").children[1].textContent, "Historical non-tiered");
  assert.equal(view.container.querySelector(".model-tier-label").textContent, "Tiered billing");
  assert.equal(view.container.querySelector(".model-cell").textContent.includes("short"), false);
  testing.fireEvent.click(view.getByRole("button", { name: "Review tier pricing" }));
  const dialog = testing.within(view.getByRole("dialog"));
  assert.match(dialog.getByText(/Replaces model-level prices/).textContent, /Save configuration/);
  testing.fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  assert.equal(repairs, 0);
  testing.fireEvent.click(view.getByRole("button", { name: "Review tier pricing" }));
  await testing.act(async () => testing.fireEvent.click(view.getByRole("button", { name: "Apply card prices to draft" })));
  assert.equal(repairs, 1);
  assert.equal(view.queryByRole("dialog"), null);
});

test("collapsed models show only a tiered marker while expansion preserves recorded tier statistics", () => {
  const definition = { id: "tiered", pricing: {
    tiering: { basis: "inputTokensIncludingCache", method: "whole-request" },
    tiers: [{ id: "short <=272K", promptTokensBelow: 272001, inputPer1mTokens: 1 },
      { id: "long >272K", promptTokensAtLeast: 272001, inputPer1mTokens: 2 }]
  } };
  const modelStats = {
    "public-model": { ...tokens, billingTiers: [
      row("tiered", { ...tier(0, 272001), id: "short <=272K" }),
      row("tiered", { ...tier(272001, null), id: "long >272K" }, { promptTokens: 272001, completionTokens: 1 })
    ] },
    flat: { ...tokens, billingTiers: [row("flat", { kind: "flat" })] }
  };
  const before = structuredClone(modelStats);
  const view = renderRuntime({
    pricingLibrary: [definition],
    config: { models: [{ id: "public-model", targetModel: "tiered" }] },
    modelStats
  });
  assert.equal(view.container.querySelectorAll(".model-tier-label").length, 1);
  assert.equal(view.container.querySelector(".model-tier-label").textContent, "Tiered billing");
  assert.equal(view.container.querySelector(".model-breakdown"), null);
  testing.fireEvent.click(view.getByRole("button", { name: "Expand public-model" }));
  const rows = view.container.querySelectorAll(".model-breakdown tbody tr");
  assert.equal(rows[0].children[1].textContent, "short <=272K");
  assert.equal(rows[1].children[1].textContent, "long >272K");
  assert.equal(rows[1].children[3].textContent, "272 K");
  assert.equal(rows[1].children[3].querySelector("span").title, "272,001 tokens");
  assert.equal(rows[1].children[6].textContent, "1");
  assert.deepEqual(modelStats, before);
  assert.match(formatTokenSummary(tokens), /Input Total \(Including Cache\) 1 K.*Output Tokens 100/);
});

test("GPT-6.1 Sol card updates explain unrecorded tiers without reclassifying historical usage", () => {
  const definition = JSON.parse(readFileSync(new URL("../pricing/gpt-6.1-sol.json", import.meta.url), "utf8"));
  const modelStats = {
    "gpt-6.1-sol": { ...tokens, billingTiers: [row("gpt-6.1-sol", { kind: "unknown" }, { requests: null })] }
  };
  const before = structuredClone(modelStats);
  const view = renderRuntime({
    pricingLibrary: [definition],
    config: { models: [{ id: definition.id }] },
    modelStats
  });
  assert.equal(view.container.querySelector(".model-tier-label").textContent, "Tiered billing");
  testing.fireEvent.click(view.getByRole("button", { name: "Expand gpt-6.1-sol" }));
  const unknown = view.getByText("Tier not recorded");
  assert.match(unknown.title, /pricing was unavailable or disabled.*historical/);
  assert.equal(unknown.closest("tr").children[2].textContent, "—");
  assert.deepEqual(modelStats, before);
});

test("billing breakdown aligns labels and numbers separately and allows headers and long labels to wrap", context => {
  const style = document.createElement("style");
  style.textContent = readFileSync(new URL("../admin-ui/src/legacy.css", import.meta.url), "utf8");
  document.head.append(style);
  context.after(() => style.remove());
  const actualModelId = "a-very-long-provider-deployment-name-without-short-aliases";
  const id = "a-long-custom-billing-tier-name <=272K";
  const view = renderRuntime({ modelStats: {
    model: { ...tokens, billingTiers: [row(actualModelId, { ...tier(0, 272001), id })] }
  } });
  testing.fireEvent.click(view.getByRole("button", { name: "Expand model" }));
  const breakdown = view.container.querySelector(".model-breakdown");
  assert.equal(window.getComputedStyle(breakdown).textAlign, "left");
  for (const header of breakdown.querySelectorAll("th")) {
    assert.equal(window.getComputedStyle(header).whiteSpace, "normal");
  }
  const cells = breakdown.querySelectorAll("tbody tr > td");
  for (const cell of [...cells].slice(0, 2)) {
    const computed = window.getComputedStyle(cell);
    assert.equal(computed.textAlign, "left");
    assert.equal(computed.whiteSpace, "normal");
    assert.equal(computed.overflowWrap, "anywhere");
    assert.ok(cell.querySelector(".model-billing-label"));
  }
  for (const cell of [...cells].slice(2)) {
    const computed = window.getComputedStyle(cell);
    assert.equal(computed.textAlign, "right");
    assert.equal(computed.whiteSpace, "nowrap");
  }
  assert.equal(cells[0].textContent, actualModelId);
  assert.equal(cells[1].textContent, id);
});

test("cache hit ratio uses aggregate recorded input including cache without inventing coverage", () => {
  assert.equal(formatCacheHitRatio({ promptTokens: 1000, cachedTokens: 250 }), "25.0%");
  assert.equal(formatCacheHitRatio({ promptTokens: 3, cachedTokens: 1 }), "33.3%");
  assert.equal(formatCacheHitRatio({ promptTokens: 10, cachedTokens: 0 }), "0.0%");
  assert.equal(formatCacheHitRatio({ promptTokens: 10, cachedTokens: 10 }), "100.0%");
  // 5/10 and 9/90 aggregate to 14%, not the 30% mean of request ratios.
  assert.equal(formatCacheHitRatio({ promptTokens: 100, cachedTokens: 14 }), "14.0%");
  for (const value of [null, undefined, NaN, Infinity, -1, 1.5, "10", Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(formatCacheHitRatio({ promptTokens: value, cachedTokens: 0 }), "—");
    assert.equal(formatCacheHitRatio({ promptTokens: 100, cachedTokens: value }), "—");
  }
  for (const value of [{}, { promptTokens: 0, cachedTokens: 0 }, { promptTokens: 1, cachedTokens: 2 }]) {
    assert.equal(formatCacheHitRatio(value), "—");
  }
});

test("billing tier labels preserve integer inclusivity and arbitrary intervals without rounding", () => {
  assert.equal(formatBillingTier({ ...tier(0, 272001), id: "short <=272K" }), "short <=272K");
  assert.equal(formatBillingTier({ ...tier(200000, null), id: "long >=200K" }), "long >=200K");
  assert.equal(formatBillingTier({ ...tier(null, null), id: "custom tier" }), "custom tier");
  for (const [bounds, label] of [
    [[0, 272001], "≤272K"], [[272001, null], ">272K"],
    [[0, 200000], "<200K"], [[200000, null], "≥200K"],
    [[200000, 272001], "≥200K · ≤272K"],
    [[12345, 98765], "≥12345 · <98765"],
    [[272002, 500001], "≥272002 · ≤500K"],
    [[0, 1], "<1"], [[1, 2], "≥1 · <2"],
    [[0, null], "≥0"], [[null, 100], "<100"]
  ]) assert.equal(formatBillingTier(tier(...bounds)), label);
  assert.equal(formatBillingTier({ kind: "flat" }), "Not tiered");
  assert.equal(formatBillingTier({ kind: "unknown" }), "Tier not recorded");
  assert.equal(formatBillingTier({ ...tier(0, 272001), kind: "assumed", id: "short <=272K" }), "short <=272K (estimated)");
  assert.equal(formatBillingTier({ ...tier(0, 272001), kind: "assumed" },
    (key, fallback) => ({ "runtime.tierAssumed": "{tier}（估算）" })[key] ?? fallback), "≤272K（估算）");
  assert.equal(formatBillingTier({ kind: "assumed" }), "Tier not recorded");
  for (const invalid of [undefined, tier(null, null), tier(3, 3), tier(-1, 3), tier(0, 1.5), tier("0", 10)]) {
    assert.equal(formatBillingTier(invalid), "Tier not recorded");
  }
});

test("billing rows preserve recorded tiers and settlement counts and sort unknown last per actual model", () => {
  const billingTiers = [
    row("z", { kind: "flat" }),
    row("a", { kind: "unknown" }, { requests: null }),
    row("a", { ...tier(0, 272001), kind: "assumed" }),
    row("a", tier(272001, null)),
    row("a", tier(0, 272001), { requests: 0 })
  ];
  const stats = { ...tokens, billingTiers, actualModels: { ignored: tokens } };
  const before = structuredClone(stats);
  const rows = getModelBillingRows("router", stats);
  assert.deepEqual(rows.map(item => [item.actualModelId, formatBillingTier(item.tier), item.requests]), [
    ["a", "≤272K", 0], ["a", ">272K", 1], ["a", "≤272K (estimated)", 1], ["a", "Tier not recorded", null], ["z", "Not tiered", 1]
  ]);
  assert.deepEqual(stats, before);
  for (const legacy of [
    { ...tokens, requests: 5, errors: 1 },
    { actualModels: { model: { ...tokens, requests: 4 } } },
    { ...tokens, billingTiers: [] }
  ]) {
    const [entry] = getModelBillingRows("model", legacy);
    assert.equal(entry.actualModelId, "model");
    assert.equal(entry.requests, null);
    assert.equal(formatBillingTier(entry.tier), "Tier not recorded");
    assert.equal(entry.promptTokens, 1000);
  }
});

test("model rows and horizontal tier breakdown expose four token counters, ratio, and only final cost", () => {
  const view = renderRuntime({
    modelStats: {
      "model-router": {
        ...tokens, requests: 8, errors: 2,
        billingTiers: [
          row("grok", tier(200000, null)),
          row("gpt", { kind: "unknown" }, { requests: null, textUnknownCostRequests: 1 }),
          row("gpt", { ...tier(272001, null), id: "long >272K" }),
          row("gpt", { ...tier(0, 272001), id: "short <=272K" }, { requests: 3 }),
          row("grok", tier(0, 200000))
        ]
      },
      direct: { ...tokens, requests: 1, errors: 0, billingTiers: [row("direct", { kind: "flat" })] }
    }
  });
  const modelSection = view.container.querySelector("#runtime-models");
  const mainRow = modelSection.querySelector("tbody tr");
  assert.deepEqual([...mainRow.children].slice(1).map(cell => cell.textContent), [
    "8", "2", "1 K", "250", "50", "100", "25.0%", "0.7500 USD"
  ]);
  testing.fireEvent.click(view.getByRole("button", { name: "Expand model-router" }));
  const breakdown = modelSection.querySelector(".model-breakdown");
  assert.deepEqual([...breakdown.querySelectorAll("th")].map(th => th.textContent), [
    "Actual Model", "Billing Tier", "Settled Requests", "Input Total (Including Cache)",
    "Cache Read Tokens", "Cache Write Tokens", "Output Tokens", "Cache Hit Ratio", "Reference Cost"
  ]);
  assert.deepEqual([...breakdown.querySelectorAll(":scope table > tbody > tr")].map(tr => [...tr.children].slice(0, 3).map(td => td.textContent)), [
    ["gpt", "short <=272K", "3"], ["gpt", "long >272K", "1"], ["gpt", "Tier not recorded", "—"],
    ["grok", "<200K", "1"], ["grok", "≥200K", "1"]
  ]);
  assert.equal(breakdown.querySelectorAll(":scope table > tbody > tr")[2].lastElementChild.textContent, "0.7500 USD");
  for (const label of ["Total Tokens", "Cache Write Cost", "Model Router Cost", "Actual Model Cost"]) {
    assert.equal(modelSection.textContent.includes(label), false);
  }
  const help = testing.within(breakdown).getByRole("columnheader", { name: "Cache Hit Ratio" }).title;
  assert.match(help, /do not add them again/);
  assert.match(help, /Legacy missing cache reads may already be recorded as 0/);
  testing.fireEvent.click(view.getByRole("button", { name: "Expand direct" }));
  assert.ok(view.getByText("Not tiered"));
  assert.equal(modelSection.querySelectorAll(".model-breakdown .field-hint").length, 0);
  assert.match(modelSection.querySelector(".accordion-copy p").textContent, /incomplete.*reference.*Azure/);
});

test("legacy model expansion stays unclassified and does not infer tiers or settled requests", () => {
  const view = renderRuntime({ modelStats: {
    historical: { ...tokens, requests: 50, errors: 5, actualModels: { legacy: { ...tokens, promptTokens: 9999999, requests: 45 } } },
    "legacy-direct": { ...tokens, requests: 9, errors: 1 }
  } });
  for (const model of ["historical", "legacy-direct"]) {
    testing.fireEvent.click(view.getByRole("button", { name: `Expand ${model}` }));
  }
  const rows = view.container.querySelectorAll(".model-breakdown tbody tr");
  assert.equal(rows.length, 2);
  for (const entry of rows) {
    assert.equal(entry.children[1].textContent, "Tier not recorded");
    assert.equal(entry.children[2].textContent, "—");
  }
});

test("reset confirmation ignores active filters, cancels without requests, and disables duplicates until refresh", async () => {
  const pending = deferred();
  let resets = 0;
  const view = renderRuntime({
    runtimeFilters: { keyId: "filtered-key", timeRange: "24h" },
    onResetModelStats: () => { resets += 1; return pending.promise; }
  });
  testing.fireEvent.click(view.getByRole("button", { name: "Reset all model stats" }));
  let dialog = testing.within(view.getByRole("dialog"));
  assert.match(dialog.getByText(/Active Key and time filters/).textContent, /always affects all models/);
  assert.match(dialog.getByText(/Request logs, Key statistics/).textContent, /governance quotas, and global totals are retained/);
  assert.match(dialog.getByText(/Request logs, Key statistics/).textContent, /database mode this reset is persisted/);
  testing.fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  assert.equal(resets, 0);
  assert.equal(view.queryByRole("dialog"), null);
  testing.fireEvent.click(view.getByRole("button", { name: "Reset all model stats" }));
  dialog = testing.within(view.getByRole("dialog"));
  const confirm = dialog.getByRole("button", { name: "Reset all models" });
  testing.fireEvent.click(confirm);
  testing.fireEvent.click(confirm);
  assert.equal(resets, 1);
  assert.equal(confirm.disabled, true);
  assert.equal(view.container.querySelector("#runtime-models .toolbar button").disabled, true);
  testing.fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  assert.ok(view.getByRole("dialog"));
  await testing.act(async () => pending.resolve());
  assert.equal(view.queryByRole("dialog"), null);
  assert.match(view.getByRole("status").textContent, /All model statistics have been reset/);
  assert.equal(view.getByRole("button", { name: "Reset all model stats" }).disabled, false);
});

test("reset failures are explicit and restore the action", async () => {
  const view = renderRuntime({ onResetModelStats: async () => { throw new Error("Database unavailable"); } });
  testing.fireEvent.click(view.getByRole("button", { name: "Reset all model stats" }));
  await testing.act(async () => testing.fireEvent.click(view.getByRole("button", { name: "Reset all models" })));
  assert.match(view.getByRole("alert").textContent, /Database unavailable/);
  assert.equal(view.queryByRole("status"), null);
  assert.equal(view.getByRole("button", { name: "Reset all model stats" }).disabled, false);
});

test("model stats reset API uses POST, custom admin paths and CSRF without filter parameters", async context => {
  const timestamp = "2026-09-23T04:00:00.000Z";
  const fetchMock = context.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, modelsResetAt: timestamp }));
  for (const path of ["/admin/", "/private-console/"]) {
    window.history.replaceState(null, "", path);
    assert.deepEqual(await resetModelStats(), { ok: true, modelsResetAt: timestamp });
    const [url, options] = fetchMock.mock.calls.at(-1).arguments;
    assert.equal(url, `${path}api/stats/models/reset`);
    assert.equal(options.method, "POST");
    assert.equal(options.headers["x-aoai-admin-csrf"], "1");
    assert.equal(options.body, undefined);
  }
  fetchMock.mock.mockImplementation(async () => Response.json({ error: { message: "Reset rejected" } }, { status: 503 }));
  await assert.rejects(resetModelStats(), error => error.message === "Reset rejected" && error.status === 503);
});

test("Chinese runtime labels, tier statuses, reset explanation and timestamp are localized", async () => {
  function LocalizedRuntime() {
    const { t, setLanguage } = useI18n();
    return React.createElement(React.Fragment, null,
      React.createElement("button", { onClick: () => setLanguage("zh-CN") }, "中文"),
      React.createElement(RuntimeTab, runtimeProps({
        t, onResetModelStats: async () => {},
        loggingRuntime: { logAnalyticsEnabled: false, droppedEntries: 73, flushFailures: 91 },
        modelsResetAt: "2026-09-23T04:00:00.000Z",
        modelStats: { model: { ...tokens, billingTiers: [row("model", { kind: "flat" }), row("model", { kind: "unknown" }, { requests: null })] } }
      }))
    );
  }
  const view = testing.render(React.createElement(I18nProvider, null, React.createElement(LocalizedRuntime)));
  testing.fireEvent.click(view.getByRole("button", { name: "中文" }));
  await testing.waitFor(() => assert.ok(view.getByRole("button", { name: "清空模型统计" })));
  view.container.querySelector("#runtime-models").open = true;
  testing.fireEvent.click(view.getByRole("button", { name: "展开 model" }));
  assert.ok(view.getByText("不分档"));
  assert.ok(view.getByText("未记录档位"));
  assert.ok(view.getByText("模型统计清空时间: 2026-09-23T04:00:00.000Z"));
  assert.ok(view.getByText("费用估算可能不完整"));
  const uploadCard = view.getByText("Log Analytics 上传").closest("div");
  assert.equal(uploadCard.querySelector("dd").textContent, "未启用");
  assert.equal(uploadCard.querySelector("small"), null);
  for (const label of ["输入总量（含缓存）", "缓存命中率", "计费档位", "已结算请求"]) {
    assert.ok(view.getAllByRole("columnheader", { name: label }).length);
  }
  testing.fireEvent.click(view.getByRole("button", { name: "清空模型统计" }));
  const dialog = testing.within(view.getByRole("dialog"));
  assert.match(dialog.getByText(/当前 Key 和时间筛选/).textContent, /始终清空全部模型/);
  assert.ok(dialog.getByText(/请求日志、Key 统计、治理配额和全局总计均保留/));
});

test("App reset refreshes with latest filters and fences pre-reset responses while retaining global totals", async context => {
  const { default: App } = await vite.ssrLoadModule("/admin-ui/src/App.jsx");
  const stale = deferred();
  const refreshed = deferred();
  const timestamp = "2026-09-23T04:00:00.000Z";
  const originalStats = {
    totals: { ...tokens, requests: 99 }, perModel: { "old-model": { ...tokens, requests: 5 } },
    perKey: { key: tokens }, governance: { keys: [{ keyId: "key" }] }
  };
  let statsCalls = 0;
  let resets = 0;
  const fetchMock = context.mock.method(globalThis, "fetch", async (url, options) => {
    const parsed = new URL(url, "http://localhost");
    if (parsed.pathname.endsWith("/stats/models/reset")) {
      resets += 1;
      assert.equal(options.method, "POST");
      return Response.json({ ok: true, modelsResetAt: timestamp });
    }
    if (parsed.pathname.endsWith("/stats")) {
      statsCalls += 1;
      if (statsCalls === 1) return Response.json(originalStats);
      if (statsCalls === 2) return stale.promise;
      if (statsCalls > 3) {
        assert.equal(parsed.searchParams.get("timeRange"), "all");
        return Response.json({ ...originalStats, perModel: {}, modelsResetAt: timestamp });
      }
      assert.equal(parsed.searchParams.get("timeRange"), "24h");
      return refreshed.promise;
    }
    if (parsed.pathname.endsWith("/pricing-library")) return Response.json({ items: [{ id: "unused" }] });
    if (parsed.pathname.endsWith("/runtime")) return Response.json({ runtime: {} });
    if (parsed.pathname.endsWith("/caddy/status")) return Response.json({ status: {} });
    if (parsed.pathname.endsWith("/config")) return Response.json({});
    throw new Error(`Unexpected request ${url}`);
  });

  const view = testing.render(React.createElement(I18nProvider, null, React.createElement(App)));
  await testing.waitFor(() => assert.ok(view.container.querySelector(".shell-sidebar")));
  testing.fireEvent.click(view.getByRole("link", { name: "Usage", exact: true }));
  await testing.waitFor(() => assert.ok(view.container.querySelector("#runtime-models")));
  view.container.querySelector("#runtime-models").open = true;
  assert.ok(view.getByText("old-model"));
  testing.fireEvent.change(view.getByLabelText("Time Range"), { target: { value: "24h" } });
  assert.equal(statsCalls, 2);
  testing.fireEvent.click(view.getByRole("button", { name: "Reset all model stats" }));
  testing.fireEvent.click(view.getByRole("button", { name: "Reset all models" }));
  await testing.waitFor(() => assert.equal(statsCalls, 3));
  assert.equal(view.queryByText("old-model"), null);
  assert.equal(resets, 1);
  await testing.act(async () => refreshed.resolve(Response.json({ ...originalStats, perModel: {}, modelsResetAt: timestamp })));
  assert.match(view.getByRole("status").textContent, /All model statistics have been reset/);
  await testing.act(async () => stale.resolve(Response.json(originalStats)));
  assert.equal(view.queryByText("old-model"), null);
  assert.ok(view.getByText(`Model stats reset at: ${formatDateTime(timestamp)}`));
  testing.fireEvent.click(view.getByRole("link", { name: "Overview", exact: true }));
  await testing.waitFor(() => assert.ok(view.container.querySelector(".status-strip")));
  const summary = view.container.querySelector(".status-strip");
  assert.ok(testing.within(summary).getByText("99"));
  assert.equal(testing.within(summary).getByText("1 K").title, "1,000 tokens");
  assert.equal(testing.within(summary).getByText("100").title, "");
  assert.match(summary.textContent, /Cost estimates may be incomplete\./);
  assert.equal(summary.textContent.includes("Azure"), false);
  assert.equal(summary.textContent.includes("Input Total (Including Cache)"), false);
  assert.equal(summary.textContent.includes("Cache Write Cost"), false);
  const mutation = fetchMock.mock.calls.find(call => String(call.arguments[0]).endsWith("/stats/models/reset"));
  assert.equal(mutation.arguments[1].headers["x-aoai-admin-csrf"], "1");
});

test("App tier repair stays in the draft until reviewed save and preserves shared prices and historical tiers", async context => {
  const { default: App } = await vite.ssrLoadModule("/admin-ui/src/App.jsx");
  const pricing = {
    tiering: { basis: "inputTokensIncludingCache", method: "whole-request" },
    tiers: [{ id: "short", promptTokensBelow: 101, inputPer1mTokens: 1, cachedInputPer1mTokens: 0, cacheWritePer1mTokens: 1.25, outputPer1mTokens: 2 },
      { id: "long", promptTokensAtLeast: 101, inputPer1mTokens: 2, cachedInputPer1mTokens: 0, cacheWritePer1mTokens: 2.5, outputPer1mTokens: 3 }]
  };
  const original = {
    models: [{ id: "public-model", targetModel: "tiered", pricingRef: "shared", upstream: "mock",
      pricing: { inputPer1mTokens: 7 }, routes: { "*": "responses" }, defaultParams: { temperature: 0 } }],
    upstreams: [{ name: "mock", baseUrl: "http://localhost" }],
    access: { pricingCatalog: { shared: { inputPer1mTokens: 9 } } }
  };
  let saved;
  context.mock.method(window, "confirm", () => true);
  const fetchMock = context.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const path = new URL(url, "http://localhost").pathname;
    if (path.endsWith("/config")) {
      if (options.method === "PUT") {
        saved = JSON.parse(options.body);
        assert.equal(options.headers["x-aoai-admin-csrf"], "1");
        return Response.json({ config: saved });
      }
      return Response.json(original);
    }
    if (path.endsWith("/pricing-library")) return Response.json({ items: [{ id: "tiered", pricing }] });
    if (path.endsWith("/stats")) return Response.json({
      totals: tokens, perModel: { "public-model": { ...tokens, billingTiers: [row("tiered", { kind: "flat" })] } }
    });
    if (path.endsWith("/runtime")) return Response.json({ runtime: {} });
    if (path.endsWith("/caddy/status")) return Response.json({ status: {} });
    throw new Error(`Unexpected request ${url}`);
  });
  const view = testing.render(React.createElement(I18nProvider, null, React.createElement(App)));
  await testing.waitFor(() => assert.ok(view.container.querySelector(".shell-sidebar")));
  testing.fireEvent.click(view.getByRole("link", { name: "Usage", exact: true }));
  await testing.waitFor(() => assert.ok(view.container.querySelector("#runtime-models")));
  view.container.querySelector("#runtime-models").open = true;
  testing.fireEvent.click(view.getByRole("button", { name: "Review tier pricing" }));
  testing.fireEvent.click(view.getByRole("button", { name: "Apply card prices to draft" }));
  assert.equal(saved, undefined);
  await testing.waitFor(() => assert.match(testing.within(view.container.querySelector("#runtime-models")).getByRole("status").textContent, /applied to the draft/));
  testing.fireEvent.click(view.getByRole("button", { name: "Review & Save" }));
  testing.fireEvent.click(testing.within(view.getByRole("dialog")).getByRole("button", { name: "Save", exact: true }));
  await testing.waitFor(() => assert.ok(saved));
  assert.deepEqual(saved.models[0].pricing, pricing);
  assert.deepEqual(saved.access, original.access);
  assert.deepEqual(saved.models[0].routes, original.models[0].routes);
  assert.deepEqual(saved.models[0].defaultParams, { temperature: 0 });
  assert.equal(fetchMock.mock.calls.filter(call => call.arguments[1]?.method === "PUT").length, 1);
  await testing.waitFor(() => assert.ok(!view.container.querySelector(".save-dock")));
});

test("App preserves edits made during save and submits the next draft against the new revision", async context => {
  const { default: App } = await vite.ssrLoadModule("/admin-ui/src/App.jsx");
  const original = { server: { host: "initial" }, models: [], upstreams: [], access: {} };
  const first = deferred();
  const writes = [];
  context.mock.method(window, "confirm", () => true);
  context.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const path = new URL(url, "http://localhost").pathname;
    if (path.endsWith("/config")) {
      if (options.method !== "PUT") return Response.json(original, { headers: { etag: '"v1"' } });
      const config = JSON.parse(options.body);
      writes.push([config.server.host, options.headers["If-Match"]]);
      if (writes.length === 1) await first.promise;
      return Response.json({ config }, { headers: { etag: '"v2"' } });
    }
    if (path.endsWith("/pricing-library")) return Response.json({ items: [{ id: "unused" }] });
    if (path.endsWith("/runtime")) return Response.json({ runtime: {} });
    return Response.json({});
  });
  const view = testing.render(React.createElement(I18nProvider, null, React.createElement(App)));
  const host = await view.findByLabelText("Server Host");
  const save = () => {
    testing.fireEvent.click(view.getByRole("button", { name: "Review & Save" }));
    testing.fireEvent.click(testing.within(view.getByRole("dialog")).getByRole("button", { name: "Save", exact: true }));
  };
  testing.fireEvent.change(host, { target: { value: "first" } });
  save();
  testing.fireEvent.change(host, { target: { value: "second" } });
  await testing.act(async () => first.resolve());
  assert.equal(view.getByLabelText("Server Host").value, "second");
  save();
  await testing.waitFor(() => assert.ok(!view.container.querySelector(".save-dock")));
  assert.deepEqual(writes, [["first", '"v1"'], ["second", '"v2"']]);
});

test("configuration conflict compares latest settings without replacing the draft or revision", async context => {
  const { default: App } = await vite.ssrLoadModule("/admin-ui/src/App.jsx");
  const original = { server: { host: "old-host" }, models: [], upstreams: [], access: {} };
  const latest = { ...original, server: { host: "remote-host" } };
  const revisions = [];
  context.mock.method(window, "confirm", () => true);
  context.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const requestPath = new URL(url, "http://localhost").pathname;
    if (requestPath.endsWith("/config/latest")) return Response.json(latest);
    if (requestPath.endsWith("/config")) {
      if (options.method === "PUT") {
        revisions.push(options.headers["If-Match"]);
        return Response.json({ code: "CONFIG_REVISION_CONFLICT", error: "stale" }, { status: 409 });
      }
      return Response.json(original, { headers: { etag: '"original-revision"' } });
    }
    if (requestPath.endsWith("/pricing-library")) return Response.json({ items: [] });
    if (requestPath.endsWith("/stats")) return Response.json({});
    if (requestPath.endsWith("/runtime")) return Response.json({ runtime: {} });
    if (requestPath.endsWith("/caddy/status")) return Response.json({ status: {} });
    throw new Error(`Unexpected request ${url}`);
  });
  const view = testing.render(React.createElement(I18nProvider, null, React.createElement(App)));
  await testing.waitFor(() => assert.ok(view.getByLabelText("Server Host")));
  testing.fireEvent.change(view.getByLabelText("Server Host"), { target: { value: "draft-host" } });
  testing.fireEvent.click(view.getByRole("button", { name: "Review & Save" }));
  testing.fireEvent.click(testing.within(view.getByRole("dialog")).getByRole("button", { name: "Save", exact: true }));
  await testing.waitFor(() => assert.match(view.getByRole("dialog").textContent, /server\.host/));
  assert.equal(view.getByLabelText("Server Host").value, "draft-host");
  testing.fireEvent.click(testing.within(view.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
  testing.fireEvent.click(view.getByRole("button", { name: "Review & Save" }));
  testing.fireEvent.click(testing.within(view.getByRole("dialog")).getByRole("button", { name: "Save", exact: true }));
  await testing.waitFor(() => assert.equal(revisions.length, 2));
  assert.deepEqual(revisions, ['"original-revision"', '"original-revision"']);
});

test("closed configuration comparisons stay closed and pending reload uses the reviewed active revision", async context => {
  const { default: App } = await vite.ssrLoadModule("/admin-ui/src/App.jsx");
  const original = { server: { host: "old-host" }, models: [], upstreams: [], access: {} };
  const latest = { ...original, server: { host: "remote-host" } };
  const late = deferred();
  let comparisons = 0;
  let reloaded = false;
  context.mock.method(window, "confirm", () => true);
  context.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const path = new URL(url, "http://localhost").pathname;
    if (path.endsWith("/config/latest")) {
      comparisons++;
      if (comparisons === 1) return late.promise;
      return Response.json(latest, { headers: { "x-aoai-active-config-revision": '"reviewed-active"' } });
    }
    if (path.endsWith("/config")) return Response.json(original, { headers: { etag: '"draft-revision"' } });
    if (path.endsWith("/reload")) {
      assert.deepEqual(JSON.parse(options.body), { discardPendingDatabaseSync: true });
      assert.equal(options.headers["If-Match"], '"reviewed-active"');
      assert.equal(options.headers["x-aoai-admin-csrf"], "1");
      reloaded = true;
      return Response.json({ config: latest, apply: { caddy: { ok: false, error: "Caddy unavailable" } } }, { headers: { etag: '"new-revision"' } });
    }
    if (path.endsWith("/runtime")) return Response.json({ runtime: { persistence: { pendingDatabaseSync: !reloaded } } });
    if (path.endsWith("/stats")) return Response.json({});
    if (path.endsWith("/pricing-library")) return Response.json({ items: [{ id: "unused" }] });
    if (path.endsWith("/caddy/status")) return Response.json({ status: {} });
    throw new Error(`Unexpected request ${url}`);
  });
  const view = testing.render(React.createElement(I18nProvider, null, React.createElement(App)));
  await testing.waitFor(() => assert.ok(view.getByRole("button", { name: "Compare latest configuration" })));
  testing.fireEvent.click(view.getByRole("button", { name: "Compare latest configuration" }));
  let dialog = testing.within(view.getByRole("dialog"));
  assert.equal(dialog.getByRole("button", { name: "Reload from store", exact: true }).disabled, true);
  testing.fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  await testing.act(async () => late.resolve(Response.json(latest)));
  assert.equal(view.queryByRole("dialog"), null);
  testing.fireEvent.click(view.getByRole("button", { name: "Compare latest configuration" }));
  await testing.waitFor(() => assert.match(view.getByRole("dialog").textContent, /server\.host/));
  dialog = testing.within(view.getByRole("dialog"));
  testing.fireEvent.click(dialog.getByRole("button", { name: "Reload from store", exact: true }));
  await testing.waitFor(() => assert.equal(view.getByLabelText("Server Host").value, "remote-host"));
  assert.ok(reloaded);
  assert.ok(view.getByRole("button", { name: "Retry Caddy only" }));
});

test("application retry keeps the draft and history rollback is on demand and revision protected", async context => {
  const { default: App } = await vite.ssrLoadModule("/admin-ui/src/App.jsx");
  const original = { server: { host: "old-host" }, models: [], upstreams: [], access: {} };
  const historical = { ...original, server: { host: "historical-host" } };
  let historyReads = 0;
  let retried = false;
  let restored = false;
  context.mock.method(window, "confirm", () => true);
  context.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const path = new URL(url, "http://localhost").pathname;
    if (path.endsWith("/config")) return Response.json(original, { headers: { etag: '"loaded-revision"' } });
    if (path.endsWith("/config/apply")) {
      assert.equal(options.headers["If-Match"], '"loaded-revision"');
      assert.equal(options.headers["x-aoai-admin-csrf"], "1");
      assert.deepEqual(JSON.parse(options.body), { stage: "caddy" });
      retried = true;
      return Response.json({ config: original, apply: { caddy: { ok: true } } });
    }
    if (path.endsWith("/config/history")) {
      historyReads++;
      return Response.json({ items: [{ id: "old-version", createdAt: "2026-01-01T00:00:00Z", actor: "admin", action: "save" }] });
    }
    if (path.endsWith("/config/history/old-version")) return Response.json({ entry: { config: historical } });
    if (path.endsWith("/config/history/old-version/rollback")) {
      assert.equal(options.headers["If-Match"], '"loaded-revision"');
      assert.equal(options.headers["x-aoai-admin-csrf"], "1");
      restored = true;
      return Response.json({ config: historical, apply: { proxy: { ok: true }, caddy: { ok: true } } }, { headers: { etag: '"restored-revision"' } });
    }
    if (path.endsWith("/runtime")) return Response.json({ runtime: { configuration: { application: { caddy: { ok: retried } } } } });
    if (path.endsWith("/stats")) return Response.json({});
    if (path.endsWith("/pricing-library")) return Response.json({ items: [{ id: "unused" }] });
    if (path.endsWith("/caddy/status")) return Response.json({ status: {} });
    throw new Error(`Unexpected request ${url}`);
  });
  const view = testing.render(React.createElement(I18nProvider, null, React.createElement(App)));
  await testing.waitFor(() => assert.ok(view.getByRole("button", { name: "Retry Caddy only" })));
  testing.fireEvent.change(await view.findByLabelText("Server Host"), { target: { value: "unsaved-host" } });
  testing.fireEvent.click(view.getByRole("button", { name: "Retry Caddy only" }));
  await testing.waitFor(() => assert.ok(retried));
  assert.equal(view.getByLabelText("Server Host").value, "unsaved-host");
  assert.equal(historyReads, 0);
  testing.fireEvent.click(view.getByRole("link", { name: "Configuration center", exact: true }));
  await testing.waitFor(() => assert.ok(view.getByRole("option", { name: /admin/ })), { timeout: 5000 });
  testing.fireEvent.change(view.getByLabelText("Historical version"), { target: { value: "old-version" } });
  await testing.waitFor(() => assert.match(view.getByRole("region", { name: "Configuration history" }).textContent, /server\.host/));
  assert.match(view.getByRole("region", { name: "Configuration history" }).textContent, /current credentials and storage settings/);
  testing.fireEvent.click(testing.within(view.getByRole("region", { name: "Configuration history" })).getByRole("button", { name: "Restore as new revision" }));
  await testing.waitFor(() => assert.ok(!view.queryByRole("dialog")));
  testing.fireEvent.click(view.getByRole("link", { name: "Settings", exact: true }));
  await testing.waitFor(() => assert.equal(view.getByLabelText("Server Host").value, "historical-host"));
  assert.ok(restored);
  assert.equal(historyReads, 1);
  assert.equal(view.queryByRole("dialog"), null);
});

test("pending full JSON uses the editor review action without a competing floating save dock", async context => {
  window.history.replaceState(null, "", "/admin/settings/json");
  const { default: App } = await vite.ssrLoadModule("/admin-ui/src/App.jsx");
  const config = { models: [], upstreams: [], server: { host: "localhost" } };
  context.mock.method(globalThis, "fetch", async url => {
    const path = new URL(url, "http://localhost").pathname;
    if (path.endsWith("/config")) return Response.json(config);
    if (path.endsWith("/runtime")) return Response.json({ runtime: {} });
    if (path.endsWith("/pricing-library")) return Response.json({ items: [] });
    if (path.endsWith("/stats") || path.endsWith("/caddy/status")) return Response.json({});
    throw new Error(`Unexpected request ${url}`);
  });
  const view = testing.render(React.createElement(I18nProvider, null, React.createElement(App)));
  const editor = await view.findByRole("textbox", { name: "Advanced JSON" });
  testing.fireEvent.change(editor, { target: { value: JSON.stringify({ ...config, server: { host: "updated" } }) } });
  assert.ok(!view.queryByRole("button", { name: "Review & Save" }));
  testing.fireEvent.click(view.getByRole("button", { name: "Review & replace configuration" }));
  assert.ok(testing.within(view.getByRole("dialog")).getByRole("button", { name: "Confirm replacement and save" }));
});

test("App allows reviewed canonical cleanup without editing unrelated settings", async context => {
  const { default: App } = await vite.ssrLoadModule("/admin-ui/src/App.jsx");
  const canonical = { models: [], upstreams: [], persistence: { compatibilityExport: { enabled: false } } };
  const deprecatedFlags = [{
    path: "persistence.compatibilityExport.exportLegacyConfigOnChange",
    replacement: "persistence.compatibilityExport.enabled", kind: "migrated"
  }];
  let saved = false;
  context.mock.method(window, "confirm", () => true);
  context.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const path = new URL(url, "http://localhost").pathname;
    if (path.endsWith("/config")) {
      if (options.method === "PUT") {
        assert.deepEqual(JSON.parse(options.body), canonical);
        assert.equal(options.headers["x-aoai-admin-csrf"], "1");
        saved = true;
        return Response.json({ config: canonical });
      }
      return Response.json(canonical);
    }
    if (path.endsWith("/runtime")) return Response.json({ runtime: {
      configuration: { cleanupRequired: !saved, deprecatedFlags: saved ? [] : deprecatedFlags }
    } });
    if (path.endsWith("/stats")) return Response.json({});
    if (path.endsWith("/pricing-library")) return Response.json({ items: [{ id: "unused" }] });
    if (path.endsWith("/caddy/status")) return Response.json({ status: {} });
    throw new Error(`Unexpected request ${url}`);
  });
  const view = testing.render(React.createElement(I18nProvider, null, React.createElement(App)));
  await testing.waitFor(() => assert.ok(view.getByRole("button", { name: "Review & Save" })));
  const dock = testing.within(view.container.querySelector(".save-dock"));
  assert.ok(dock.getByText("Configuration cleanup pending"));
  assert.equal(dock.queryByRole("button", { name: "Discard" }), null);
  testing.fireEvent.click(dock.getByRole("button", { name: "Review & Save" }));
  const dialog = testing.within(view.getByRole("dialog"));
  assert.ok(dialog.getByText(/Existing disabled states are retained/));
  assert.ok(dialog.getByText(deprecatedFlags[0].path));
  assert.equal(saved, false);
  await testing.act(async () => testing.fireEvent.click(dialog.getByRole("button", { name: "Save", exact: true })));
  await testing.waitFor(() => assert.ok(!view.container.querySelector(".save-dock")));
  assert.equal(view.container.querySelector(".save-dock"), null);
  assert.equal(saved, true);
});

test("App capability previews fence stale responses and preserve legacy labels, hidden fields and zeros through save/reload", async context => {
  const { default: App } = await vite.ssrLoadModule("/admin-ui/src/App.jsx");
  let persisted = {
    models: [{ id: "legacy", pricingRef: "legacy-card", targetModel: "deployment", upstream: "provider",
      capabilities: ["reasoning"], defaultParams: { temperature: 0 }, routes: {} }],
    upstreams: [{ name: "provider", capabilities: ["old-summary"], auth: { mode: "apiKey", apiKey: "********" } }]
  };
  const original = structuredClone(persisted);
  const pending = [deferred(), deferred()];
  let previews = 0;
  let saved;
  const capabilityView = config => ({
    sourceDigest: "catalog-generation",
    models: [{ modelId: "legacy", source: "model-config", capabilities: config.models[0].capabilities,
      configuredCapabilities: config.models[0].capabilities, configurationMismatch: false }],
    upstreams: [{ name: "provider", capabilities: config.models[0].capabilities }]
  });
  const previewResult = config => ({
    ok: true, items: [], capabilities: { active: capabilityView(persisted), preview: capabilityView(config) }
  });
  context.mock.method(window, "confirm", () => true);
  context.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const path = new URL(url, "http://localhost").pathname;
    if (path.endsWith("/harness/eligibility")) {
      previews += 1;
      assert.equal(options.headers["x-aoai-admin-csrf"], "1");
      if (previews === 2 || previews === 3) return pending[previews - 2].promise;
      return Response.json(previewResult(JSON.parse(options.body).config));
    }
    if (path.endsWith("/config")) {
      if (options.method === "PUT") {
        assert.equal(options.headers["x-aoai-admin-csrf"], "1");
        saved = JSON.parse(options.body);
        persisted = saved;
        return Response.json({ config: saved });
      }
      return Response.json(persisted);
    }
    if (path.endsWith("/runtime")) return Response.json({ runtime: {} });
    if (path.endsWith("/stats")) return Response.json({});
    if (path.endsWith("/pricing-library")) return Response.json({ items: [{ id: "unused" }] });
    if (path.endsWith("/caddy/status")) return Response.json({ status: {} });
    throw new Error(`Unexpected request ${url}`);
  });
  const view = testing.render(React.createElement(I18nProvider, null, React.createElement(App)));
  await testing.waitFor(() => assert.ok(view.container.querySelector(".shell-sidebar")));
  testing.fireEvent.click(view.getByRole("link", { name: "Exposed models", exact: true }));
  testing.fireEvent.click(await view.findByRole("button", { name: "legacy", exact: true }));
  await testing.waitFor(() => assert.ok(view.getByText("Active configuration")));
  const input = view.getByRole("textbox", { name: /Legacy configuration capabilities/ });
  input.focus();
  testing.fireEvent.change(input, { target: { value: "vision" } });
  await testing.waitFor(() => assert.equal(previews, 2));
  assert.equal(document.activeElement, input);
  assert.equal(input.disabled, false);
  testing.fireEvent.change(input, { target: { value: "function-calling" } });
  await testing.waitFor(() => assert.equal(previews, 3));
  const latest = structuredClone(original);
  latest.models[0].capabilities = ["function-calling"];
  await testing.act(async () => pending[1].resolve(Response.json(previewResult(latest))));
  assert.equal(view.getByRole("textbox", { name: /Effective capabilities/ }).value, "function-calling");
  const stale = structuredClone(original);
  stale.models[0].capabilities = ["vision"];
  await testing.act(async () => pending[0].resolve(Response.json(previewResult(stale))));
  assert.equal(view.getByRole("textbox", { name: /Effective capabilities/ }).value, "function-calling");
  assert.ok(view.getByText("Draft preview (not saved)"));
  testing.fireEvent.click(view.getByRole("button", { name: "Apply to draft" }));
  assert.equal(view.queryByRole("button", { name: "Apply to draft" }), null);
  testing.fireEvent.click(view.getByRole("button", { name: "Review & Save" }));
  await testing.act(async () => testing.fireEvent.click(testing.within(view.getByRole("dialog")).getByRole("button", { name: "Save", exact: true })));
  await testing.waitFor(() => assert.ok(saved));
  assert.deepEqual(saved.models[0].capabilities, ["function-calling"]);
  assert.deepEqual(saved.models[0].defaultParams, { temperature: 0 });
  assert.deepEqual(saved.upstreams[0].auth, original.upstreams[0].auth);
  assert.equal(Object.hasOwn(saved, "capabilityView"), false);
  await testing.waitFor(() => assert.ok(!view.container.querySelector(".save-dock")));
});

test("App Harness cancels obsolete eligibility requests and fences late responses across tabs", async context => {
  const { default: App } = await vite.ssrLoadModule("/admin-ui/src/App.jsx");
  const saveAttempts = [];
  const config = { models: [{ id: "native", clientCompatibility: { codex: true } }], upstreams: [] };
  const requests = [];
  const result = eligible => ({
    items: [{ modelId: "native", clients: { codex: { eligible, reasons: [] } } }]
  });
  context.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const path = new URL(url, "http://localhost").pathname;
    if (path.endsWith("/harness/eligibility")) {
      const pending = deferred();
      requests.push({ ...pending, signal: options.signal });
      return pending.promise;
    }
    if (path.endsWith("/config")) {
      if (options.method === "PUT") {
        saveAttempts.push(JSON.parse(options.body));
        return Response.json({ error: "Harness save failed" }, { status: 400 });
      }
      return Response.json(config);
    }
    if (path.endsWith("/runtime")) return Response.json({ runtime: {} });
    if (path.endsWith("/stats")) return Response.json({});
    if (path.endsWith("/pricing-library")) return Response.json({ items: [{ id: "unused" }] });
    if (path.endsWith("/caddy/status")) return Response.json({ status: {} });
    throw new Error(`Unexpected request ${url}`);
  });
  const view = testing.render(React.createElement(I18nProvider, null, React.createElement(App)));
  await testing.waitFor(() => assert.ok(view.container.querySelector(".shell-sidebar")));
  testing.fireEvent.click(view.getByRole("link", { name: "Client access", exact: true }));
  await testing.waitFor(() => assert.equal(requests.length, 1));
  testing.fireEvent.click(view.getByRole("link", { name: "Channels", exact: true }));
  assert.equal(requests[0].signal?.aborted, true);
  testing.fireEvent.click(view.getByRole("link", { name: "Client access", exact: true }));
  await testing.waitFor(() => assert.equal(requests.length, 2));
  await testing.act(async () => requests[1].resolve(Response.json(result(false))));
  await testing.act(async () => requests[0].resolve(Response.json(result(true))));
  assert.equal(view.queryAllByText(/^(Eligible|Configuration matches native routing)$/).length, 0);
  testing.fireEvent.click(view.getByRole("button", { name: "Refresh eligibility" }));
  await testing.waitFor(() => assert.equal(requests.length, 3));
  assert.equal(requests[2].signal.aborted, false, "The explicit refresh must be the current request");
  await testing.act(async () => requests[2].reject(new Error("Eligibility offline")));
  await testing.waitFor(() => assert.ok(view.queryByRole("alert")?.textContent.includes("Eligibility offline"), JSON.stringify({
    aborted: requests.map(request => request.signal.aborted),
    text: view.container.querySelector(".tab-content")?.textContent?.slice(0,650)
  })));
  assert.ok(view.getAllByRole("button", { name: "Select models", exact: true }).every(button => button.disabled));
  testing.fireEvent.click(view.getByRole("button", { name: "Refresh eligibility" }));
  await testing.waitFor(() => assert.equal(requests.length, 4));
  await testing.act(async () => requests[3].resolve(Response.json(result(true))));
  assert.ok(view.getByText("Configuration matches native routing"));
  assert.equal(view.queryByRole("alert"), null);
  testing.fireEvent.click(testing.within(view.container.querySelector("#harness-codex")).getByRole("checkbox", { name: "Publish catalog" }));
  context.mock.method(window, "confirm", () => true);
  testing.fireEvent.click(view.getByRole("button", { name: "Review & Save", exact: true }));
  await testing.act(async () => testing.fireEvent.click(testing.within(view.getByRole("dialog")).getByRole("button", { name: "Save", exact: true })));
  await testing.waitFor(() => assert.equal(saveAttempts.length, 1));
  await testing.waitFor(() => assert.equal(view.getByRole("button", { name: "Review & Save", exact: true }).disabled, false));
  assert.equal(saveAttempts[0].compatibility.codex.enabled, false);
  assert.ok(view.getByText("Draft changes: review and save to apply."));
  assert.equal(config.compatibility, undefined);
  view.unmount();
  assert.equal(requests[3].signal.aborted, true);
});
