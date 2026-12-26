import assert from "node:assert/strict";
import test from "node:test";
import { createElement, useState } from "react";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fireEvent, loadAdminModule, renderElement, setupWorkspaceFormTests } from "./lib/admin-workspace-form.js";
import { getAdminBasePath, fetchRuntime } from "../admin-ui/src/api.js";
import { createTestContext } from "./lib/harness.js";
import en from "../admin-ui/src/i18n/en.json" with { type: "json" };

setupWorkspaceFormTests();

async function diagnosticsPage(context, options = {}) {
  const { useModelDiagnostics } = await loadAdminModule("/admin-ui/src/features/diagnostics/use-model-diagnostics.js");
  const { default: Panel } = await loadAdminModule("/admin-ui/src/features/diagnostics/ModelDiagnostics.jsx");
  const requests = [];
  const items = ["chat-1", "chat-2", "image-a", "image-b", "speech", "other", "disabled"].map((modelId, index) => ({
    modelId, upstream: ["east", "east", "west", "south", "north", "central", "east"][index],
    modelStatus: modelId === "disabled" ? "disabled" : "active", state: "ok",
    backendRouteKey: modelId.startsWith("image") ? "images/generations" : modelId === "speech" ? "audio/transcriptions" : "responses"
  }));
  context.mock.method(globalThis, "fetch", async (url, init) => {
    const data = JSON.parse(init.body);
    assert.equal(init.headers["x-aoai-admin-csrf"], "1");
    if (url === "/admin/api/models/validate") {
      assert.deepEqual(data, { probe: false });
      return Response.json({ ok: true, mode: "static", items,
        diagnostics: options.legacy ? undefined : { version: 1, singleModel: true, revision: "active" } });
    }
    const pending = Promise.withResolvers();
    requests.push({ ...data, signal: init.signal, ...pending });
    assert.equal(url, "/admin/api/models/validate/one");
    return pending.promise;
  });
  const t = (key, fallback, values) => (en[key] || fallback || key).replace(/\{(\w+)\}/g, (_, name) => values[name]);
  function Page({ visible }) {
    const session = useModelDiagnostics(visible, "active", null);
    return visible ? createElement(Panel, { session, t }) : null;
  }
  const render = visible => createElement(Page, { visible });
  const ui = renderElement(render(true));
  await ui.findByLabelText("Select chat-1");
  return { ui, requests, navigate: visible => ui.rerender(render(visible)) };
}

test("diagnostics keep filtered selections, test only those models, and preserve prior results on retry", async context => {
  const { act, within } = await import("@testing-library/react/pure.js");
  const { ui, requests } = await diagnosticsPage(context);
  const start = () => ui.getByRole("button", { name: /Start diagnostics/ });
  const selectAll = ui.getByLabelText("Select all rows");
  const row = id => within(ui.getByLabelText(`Select ${id}`).closest("tr"));
  assert.ok(start().disabled);
  assert.equal(requests.length, 0);
  assert.equal(ui.queryByLabelText("Select disabled"), null);
  assert.equal(ui.getAllByText("Pending", { selector: "span" }).length, 6);
  fireEvent.click(ui.getByLabelText("Select speech"));
  assert.equal(selectAll.indeterminate, true);
  fireEvent.change(ui.getByRole("searchbox"), { target: { value: "chat-1" } });
  fireEvent.click(selectAll);
  assert.ok(ui.getByText("1 selected outside this filter"));
  fireEvent.change(ui.getByRole("searchbox"), { target: { value: "" } });
  fireEvent.click(start());
  assert.deepEqual(requests.map(req => req.modelId), ["chat-1", "speech"]);
  assert.ok(requests.every(req => req.revision === "active"));
  const complete = (request, state, probe) => act(async () => request.resolve(Response.json({
    ok: true, item: { modelId: request.modelId, state, probe }
  })));
  await complete(requests[0], "failed", { status: 404, upstreamCode: "DeploymentNotFound" });
  assert.equal(ui.getByRole("progressbar").value, 1);
  assert.ok(row("speech").getByText("Testing"));
  await complete(requests[1], "ok", { status: 200, transcript: "Hello.", audioDurationMs: 2000 });
  fireEvent.click(row("speech").getByText("Details"));
  assert.ok(ui.getByText("Recognized speech: Hello."));
  fireEvent.click(ui.getByText("Select failed only"));
  assert.ok(ui.getByLabelText("Select chat-1").checked);
  assert.equal(ui.getByLabelText("Select speech").checked, false);
  fireEvent.click(row("chat-1").getByText("Retest"));
  assert.equal(requests[2].modelId, "chat-1");
  assert.equal(ui.getByRole("progressbar").max, 1);
  await complete(requests[2], "ok", { status: 200 });
  assert.ok(row("speech").getByText("Passed"));
  assert.ok(ui.getByText("Select failed only").disabled);
});

test("diagnostics bound concurrent probes by upstream and image, survive navigation and discard late results after stopping", async context => {
  const { act } = await import("@testing-library/react/pure.js");
  const { ui, requests, navigate } = await diagnosticsPage(context);
  fireEvent.click(ui.getByLabelText("Select all rows"));
  fireEvent.click(ui.getByRole("button", { name: /Start diagnostics/ }));
  assert.deepEqual(requests.map(req => req.modelId), ["chat-1", "image-a", "speech"]);
  navigate(false);
  await act(async () => requests[0].resolve(Response.json({ ok: true, item: { modelId: "chat-1", state: "ok" } })));
  assert.equal(requests[3].modelId, "chat-2");
  navigate(true);
  assert.equal(ui.getByRole("progressbar").value, 1);
  fireEvent.click(ui.getByText("Stop diagnostics"));
  assert.ok(requests.slice(1).every(req => req.signal.aborted));
  await act(async () => {
    for (const request of requests.slice(1)) request.resolve(Response.json({ ok: true, item: { modelId: request.modelId, state: "failed" } }));
  });
  assert.equal(requests.length, 4);
  assert.equal(ui.getByRole("progressbar").value, 1);
  assert.equal(ui.getAllByText("Pending", { selector: "span" }).length, 5);
  assert.ok(ui.getByText("Select failed only").disabled);
});

test("legacy and stale backends cannot authorize a diagnostic batch", async context => {
  const { act } = await import("@testing-library/react/pure.js");
  const options = { legacy: true };
  const { ui, requests } = await diagnosticsPage(context, options);
  assert.ok(ui.getByLabelText("Select all rows").disabled);
  assert.equal(requests.length, 0);
  options.legacy = false;
  await act(async () => fireEvent.click(ui.getByText("Refresh list")));
  fireEvent.click(ui.getByLabelText("Select all rows"));
  fireEvent.click(ui.getByRole("button", { name: /Start diagnostics/ }));
  await act(async () => requests[0].resolve(Response.json({ code: "DIAGNOSTICS_STALE" }, { status: 409 })));
  assert.match(ui.getByRole("alert").textContent, /configuration or catalog changed/);
  assert.ok(requests[1].signal.aborted);
  assert.ok(ui.getByRole("button", { name: /Start diagnostics/ }).disabled);
});

test("language files have matching keys and interpolation variables", async () => {
  const [en, zh] = await Promise.all(["en", "zh-CN"].map(async code => {
    const text = await readFile(new URL(`../admin-ui/src/i18n/${code}.json`, import.meta.url), "utf8");
    const keys = [...text.matchAll(/^  "([^"]+)":/gm)].map(match => match[1]);
    assert.equal(keys.length, new Set(keys).size, `${code} contains duplicate translation keys`);
    return JSON.parse(text);
  }));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  for (const key of Object.keys(en)) {
    const variables = value => [...value.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
    assert.deepEqual(variables(en[key]), variables(zh[key]), key);
  }
});

test("admin bundle resolves shared React packages from the root install through package exports", async () => {
  const { createServer } = await import("vite");
  const cacheDir = await mkdtemp(path.join(tmpdir(), "aoai-proxy-vite-resolve-"));
  const vite = await createServer({
    configFile: fileURLToPath(new URL("../admin-ui/vite.config.js", import.meta.url)),
    cacheDir,
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, watch: null, ws: false },
    appType: "custom"
  });
  try {
    const importer = fileURLToPath(new URL("../admin-ui/src/main.jsx", import.meta.url));
    const resolve = async id => (await vite.environments.client.pluginContainer.resolveId(id, importer)).id.split("?")[0];
    const rootModule = file => fileURLToPath(new URL(`../node_modules/${file}`, import.meta.url));
    assert.equal(await resolve("react-hot-toast"), rootModule("react-hot-toast/dist/index.mjs"));
    assert.equal(await resolve("react-dom/client"), rootModule("react-dom/client.js"));
  } finally {
    await vite.close();
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test("grouped tables keep bulk selection scoped to model identities, not group summaries", async () => {
  const { default: DataTable } = await loadAdminModule("/admin-ui/src/components/ui/DataTable.jsx");
  const { within } = await import("@testing-library/react/pure.js");
  const rows = [{ id: "one", canonical: "shared" }, { id: "two", canonical: "shared" }, { id: "three", canonical: "other" }];
  let affected;
  const ui = renderElement(createElement(DataTable, {
    rows, columns: [{ accessorKey: "id", header: "Model" }, { accessorKey: "canonical", header: "Canonical" }],
    groupBy: "canonical", getRowId: row => row.id, label: "Models", t: key => key,
    onBulkStatus: (models, status) => { affected = { models, status }; }
  }));
  assert.ok(ui.getByRole("rowheader", { name: "shared · 2" }));
  const first = ui.getByRole("row", { name: /one shared/ });
  fireEvent.click(within(first).getByRole("checkbox"));
  fireEvent.click(ui.getByRole("button", { name: "ui.disable" }));
  assert.deepEqual(affected, { models: [rows[0]], status: "disabled" });
  fireEvent.click(ui.getByRole("checkbox", { name: "ui.selectAll" }));
  fireEvent.click(ui.getByRole("button", { name: "ui.enable" }));
  assert.deepEqual(affected, { models: rows, status: "active" });
});

test("every persistence entry point rejects unapplied entity drafts before issuing a save", async context => {
  const { ConfigDraftProvider, useConfigDraft, useConfigActions } = await loadAdminModule("/admin-ui/src/lib/config-draft.jsx");
  let requests = 0;
  context.mock.method(globalThis, "fetch", async () => { requests++; return Response.json({ config: {} }); });
  function Form() {
    const { setEntityDrafts } = useConfigDraft();
    const [outcome, setOutcome] = useState("");
    const { persistConfig } = useConfigActions({
      t: key => key, setError: setOutcome, setMessage: setOutcome, loadRequestRef: { current: 0 },
      applyLoadedConfig() {}, async loadSecondaryData() {}
    });
    return createElement("div", null,
      createElement("button", { onClick: () => setEntityDrafts({ "apiKeys:team": { value: { id: "team" } } }) }, "Edit entity"),
      createElement("button", { onClick: () => persistConfig({}, "saved").catch(error => setOutcome(error.message)) }, "Save compression"),
      createElement("output", null, outcome));
  }
  const ui = renderElement(createElement(ConfigDraftProvider, null, createElement(Form)));
  fireEvent.click(ui.getByRole("button", { name: "Edit entity" }));
  fireEvent.click(ui.getByRole("button", { name: "Save compression" }));
  await ui.findByText("ui.unapplied");
  assert.equal(requests, 0);
});

test("pending full JSON blocks other saves and replacement writes the whole candidate through the save API", async context => {
  const { ConfigDraftProvider, useConfigActions } = await loadAdminModule("/admin-ui/src/lib/config-draft.jsx");
  let sent;
  let accepted;
  const candidate = { models: [], upstreams: [], apiKeys: [], hidden: { value: 0 } };
  context.mock.method(globalThis, "fetch", async (_url, options) => {
    sent = JSON.parse(options.body);
    assert.equal(options.headers["x-aoai-admin-csrf"], "1");
    return Response.json({ config: candidate });
  });
  function Form() {
    const [error, setError] = useState("");
    const actions = useConfigActions({
      t: key => key, pendingConfigJson: true, setError, setMessage() {}, loadRequestRef: { current: 0 },
      applyLoadedConfig: value => { accepted = value; }, async loadSecondaryData() {}
    });
    return createElement("div", null,
      createElement("button", { onClick: () => actions.persistConfig({ unwanted: true }, "saved").catch(e => setError(e.message)) }, "Other save"),
      createElement("button", { onClick: () => actions.persistConfig(candidate, "saved", true).catch(e => setError(e.message)) }, "Replace JSON"),
      createElement("output", null, error));
  }
  const ui = renderElement(createElement(ConfigDraftProvider, null, createElement(Form)));
  fireEvent.click(ui.getByRole("button", { name: "Other save" }));
  await ui.findByText("advanced.pending");
  assert.equal(sent, undefined);
  fireEvent.click(ui.getByRole("button", { name: "Replace JSON" }));
  const { waitFor } = await import("@testing-library/dom");
  await waitFor(() => assert.deepEqual(accepted, candidate));
  assert.deepEqual(sent, candidate);
});

test("injected admin basename is shared by deep-link APIs, including nested roots", async context => {
  const meta = document.createElement("meta");
  meta.name = "aoai-admin-base";
  meta.content = "/ops/logs";
  document.head.append(meta);
  context.after(() => meta.remove());
  const requests = [];
  context.mock.method(globalThis, "fetch", async url => { requests.push(url); return Response.json({}); });
  window.history.replaceState(null, "", "/ops/logs/keys?edit=team");
  assert.equal(getAdminBasePath(), "/ops/logs");
  await fetchRuntime();
  assert.deepEqual(requests, ["/ops/logs/api/runtime"]);
  window.history.replaceState(null, "", "/admin/");
});

test("custom admin HTML injects basename for root and deep links while API misses stay non-HTML", async () => {
  const context = await createTestContext({ configureConfig: config => { config.server.adminPath = "/ops/logs"; } });
  try {
    for (const path of ["/ops/logs/", "/ops/logs/channels?edit=test", "/ops/logs/settings/persistence"]) {
      const result = await context.adminRequest(path);
      assert.equal(result.status, 200, result.text);
      assert.match(result.text, /<meta name="aoai-admin-base" content="\/ops\/logs">/);
      assert.match(result.headers.get("content-type"), /text\/html/);
    }
    const missing = await context.adminRequest("/ops/logs/api/no-such-endpoint");
    assert.equal(missing.status, 404);
    assert.doesNotMatch(missing.headers.get("content-type"), /text\/html/);
    const alias = await context.adminRequest("/admin/channels?edit=test", { redirect: "manual" });
    assert.equal(alias.status, 302);
    assert.equal(alias.headers.get("location"), "/ops/logs/channels?edit=test");
    const runtime = await context.adminRequest("/ops/logs/api/runtime");
    assert.equal(runtime.json.runtime.configuration.fieldMetadata["server.port"].restartRequired, true);
    const unsupported = await context.adminRequest("/ops/logs/api/logs?view=operations&keyId=team");
    assert.equal(unsupported.status, 400);
  } finally { await context.cleanup(); }
});

test("Key list separates access, budget percentage and current-period costs without inventing zero balances", async () => {
  const { MemoryRouter } = await import("react-router");
  const { ConfigDraftProvider } = await loadAdminModule("/admin-ui/src/lib/config-draft.jsx");
  const { default: KeysTab } = await loadAdminModule("/admin-ui/src/components/KeysTab.jsx");
  const zh = JSON.parse(await readFile(new URL("../admin-ui/src/i18n/zh-CN.json", import.meta.url), "utf8"));
  const config = { apiKeys: [
    { id: "legacy", budget: { limitAmount: 0 } },
    { id: "all", modelAccessMode: "all", budget: { limitAmount: 20 } },
    { id: "empty", modelAccessMode: "selected", allowedModels: [], budget: { limitAmount: 10 } },
    { id: "scoped", allowedModels: ["one"], budget: { limitAmount: 10 } },
    { id: "unloaded", budget: { limitAmount: 5 } },
    { id: "unpriced", budget: { limitAmount: 5 } },
    { id: "new" }
  ] };
  const governanceKeys = [
    { keyId: "scoped", runtime: { budgetWindow: { spentAmount: 3.526, mediaUnknownCostRequests: 1 } } },
    { keyId: "legacy", runtime: { budgetWindow: { spentAmount: 0.39203972777777796, textUnknownCostRequests: 1 } } },
    { keyId: "all", budget: { limitAmount: 10, windowType: "weekly" }, runtime: { known: true, budgetWindow: { spentAmount: 12.53 } } },
    { keyId: "empty", runtime: { budgetWindow: { spentAmount: 0 } } },
    { keyId: "unloaded", runtime: { known: false, budgetWindow: { spentAmount: 0 } } },
    { keyId: "unpriced", runtime: { budgetWindow: { spentAmount: 0, textUnknownCostRequests: 1 } } }
  ];
  const loadedConfig = structuredClone(config);
  loadedConfig.apiKeys.find(key => key.id === "all").budget.limitAmount = 10;
  const view = renderElement(createElement(MemoryRouter, { initialEntries: ["/keys"] },
    createElement(ConfigDraftProvider, null, createElement(KeysTab, { config, loadedConfig, governanceKeys, t: key => zh[key] }))));
  const table = view.getByRole("table");
  const columns = ["模型访问权限", "预算使用率", "本期总费用"].map(name => view.getByRole("columnheader", { name }).cellIndex);
  const summary = id => {
    const cells = view.getByRole("button", { name: id }).closest("tr").cells;
    return columns.map(index => cells[index].textContent);
  };
  assert.deepEqual(summary("legacy"), ["未限制", "未配置预算", "0.3920 USD"]);
  assert.deepEqual(summary("all"), ["未限制", "125.30%", "12.5300 USD"]);
  assert.deepEqual(summary("empty"), ["有限制", "0.00%", "0.0000 USD"]);
  assert.deepEqual(summary("scoped"), ["有限制", "35.26%", "3.5260 USD"]);
  assert.deepEqual(summary("unloaded").slice(1), ["—", "—"]);
  assert.deepEqual(summary("unpriced").slice(1), ["—", "—"]);
  assert.deepEqual(summary("new").slice(1), ["未配置预算", "—"]);
  assert.match(view.getByText("125.30%").title, /每周.*12\.5300 \/ 10\.00 USD/);
  assert.match(view.getByText("3.5260 USD").title, /费用估算可能不完整/);
  assert.match(view.getByText("0.3920 USD").title, /费用估算可能不完整/);
  assert.equal(table.querySelector("progress"), null);
  fireEvent.click(view.getByText("显示列"));
  fireEvent.click(view.getByRole("checkbox", { name: "本期总费用" }));
  assert.equal(table.textContent.includes("0.3920 USD"), false);
});

test("Key sheets retain unapplied edits across history navigation and preserve complete objects on apply", async context => {
  const { MemoryRouter, useNavigate, useLocation } = await import("react-router");
  const { act } = await import("@testing-library/react/pure.js");
  const { ConfigDraftProvider } = await loadAdminModule("/admin-ui/src/lib/config-draft.jsx");
  const { default: KeysTab } = await loadAdminModule("/admin-ui/src/components/KeysTab.jsx");
  const initial = { apiKeys: [{ id: "team", key: "__AOAI_PROXY_REDACTED__", modelAccessMode: "selected",
    allowedModels: [], owner: "original", hidden: { enabled: false }, rateLimit: { windowSeconds: 0, rpm: 0 }, budget: { limitAmount: 0 } }], models: [] };
  let latest = initial;
  let goBack;
  context.mock.method(window, "confirm", () => true);
  function Form() {
    const [config, setConfig] = useState(initial);
    const navigate = useNavigate();
    goBack = () => navigate(-1);
    const location = useLocation();
    latest = config;
    return createElement("div", null,
      createElement("button", { onClick: () => navigate(-1) }, "Back"),
      createElement("output", null, location.search),
      createElement(KeysTab, { config, loadedConfig: initial, t: (key, fallback) => fallback || key,
        updateConfig: mutate => setConfig(current => { const next = structuredClone(current); mutate(next); return next; }) }));
  }
  const ui = renderElement(createElement(MemoryRouter, { initialEntries: ["/keys"] }, createElement(ConfigDraftProvider, null, createElement(Form))));
  fireEvent.click(ui.getByRole("button", { name: "team", exact: true }));
  fireEvent.change(await ui.findByRole("textbox", { name: "field.owner" }), { target: { value: "draft-owner" } });
  assert.equal(latest.apiKeys[0].owner, "original");
  await act(async () => goBack());
  fireEvent.click(ui.getByRole("button", { name: "team", exact: true }));
  assert.equal((await ui.findByRole("textbox", { name: "field.owner" })).value, "draft-owner");
  fireEvent.click(ui.getByRole("button", { name: "ui.applyDraft" }));
  assert.deepEqual(latest, { ...initial, apiKeys: [{ ...initial.apiKeys[0], owner: "draft-owner" }] });
  assert.doesNotMatch(ui.container.querySelector("output").textContent, /edit=/, "applying closes the sheet");
  fireEvent.click(ui.getByRole("button", { name: "team", exact: true }));
  fireEvent.change(await ui.findByRole("textbox", { name: "field.id" }), { target: { value: "renamed" } });
  fireEvent.click(ui.getByRole("button", { name: "ui.applyDraft" }));
  assert.equal(latest.apiKeys[0].id, "renamed");
  assert.doesNotMatch(ui.container.querySelector("output").textContent, /edit=/);
  assert.equal(latest.apiKeys[0].rateLimit.windowSeconds, 0);
});

test("new Key edits survive closing and reopening Add without granting access or changing the global draft", async context => {
  const { MemoryRouter } = await import("react-router");
  const { ConfigDraftProvider } = await loadAdminModule("/admin-ui/src/lib/config-draft.jsx");
  const { default: KeysTab } = await loadAdminModule("/admin-ui/src/components/KeysTab.jsx");
  const initial = { apiKeys: [], models: [{ id: "published" }], access: { budgets: { softLimitRatio: 0 } } };
  let latest = initial;
  context.mock.method(window, "confirm", () => true);
  function Form() {
    const [config, setConfig] = useState(initial);
    latest = config;
    return createElement(KeysTab, { config, loadedConfig: initial, t: (key, fallback) => fallback || key,
      updateConfig: mutate => setConfig(current => { const next = structuredClone(current); mutate(next); return next; }) });
  }
  const ui = renderElement(createElement(MemoryRouter, { initialEntries: ["/keys"] },
    createElement(ConfigDraftProvider, null, createElement(Form))));
  fireEvent.click(ui.getByRole("button", { name: "keys.add" }));
  fireEvent.change(await ui.findByRole("textbox", { name: "field.owner" }), { target: { value: "new-owner" } });
  assert.equal(latest.apiKeys.length, 0);
  fireEvent.click(ui.getByRole("button", { name: "common.close" }));
  fireEvent.click(ui.getByRole("button", { name: "keys.add" }));
  assert.equal((await ui.findByRole("textbox", { name: "field.owner" })).value, "new-owner");
  fireEvent.click(ui.getByRole("button", { name: "ui.applyDraft" }));
  assert.equal(latest.apiKeys.length, 1);
  assert.equal(latest.apiKeys[0].owner, "new-owner");
  assert.equal(latest.apiKeys[0].modelAccessMode, "selected");
  assert.deepEqual(latest.apiKeys[0].allowedModels, []);
  assert.equal(latest.apiKeys[0].budget.softLimitRatio, 0);
});

test("settings search and modified-only filters preserve zero values and keep environment fields locked", async () => {
  const { SettingsFieldsProvider } = await loadAdminModule("/admin-ui/src/lib/settings-fields.jsx");
  const { Field, SettingLabel } = await loadAdminModule("/admin-ui/src/components/ui.jsx");
  const baseline = { server: { port: 0 }, admin: { auth: { enabled: true } } };
  function Form() {
    const [config, setConfig] = useState(baseline);
    const [modifiedOnly, setModifiedOnly] = useState(false);
    const [search, setSearch] = useState("");
    return createElement("div", null,
      createElement("button", { onClick: () => setModifiedOnly(true) }, "Changed"),
      createElement("button", { onClick: () => setSearch("unmatched") }, "Search"),
      createElement(SettingsFieldsProvider, { value: { config, loadedConfig: baseline, search, modifiedOnly, t: key => key,
        metadata: { "admin.auth.enabled": { source: "environment", variable: "ADMIN_AUTH_ENABLED", readOnly: true } } } },
      createElement(Field, { path: "server.port", label: "Port" }, createElement("input", { type: "number", value: config.server.port,
        onChange: event => setConfig({ ...config, server: { port: Number(event.target.value) } }) })),
      createElement(SettingLabel, { path: "admin.auth.enabled" }, createElement("input", { type: "checkbox", checked: true, onChange() {} }), "Auth")));
  }
  const ui = renderElement(createElement(Form));
  assert.equal(ui.getByRole("spinbutton", { name: "Port" }).value, "0");
  assert.equal(ui.getByRole("checkbox", { name: "Auth" }).matches(":disabled"), true);
  fireEvent.change(ui.getByRole("spinbutton", { name: "Port" }), { target: { value: "3000" } });
  fireEvent.click(ui.getByRole("button", { name: "Changed" }));
  assert.ok(!ui.queryByRole("checkbox"));
  assert.equal(ui.getByRole("spinbutton").value, "3000");
  fireEvent.click(ui.getByRole("button", { name: "Search" }));
  assert.ok(!ui.queryByRole("spinbutton"));
});

test("model route editing writes deployment-bound overrides without changing native membership or hidden fields", async () => {
  const { default: Editor } = await loadAdminModule("/admin-ui/src/features/channels/RoutePolicyEditor.jsx");
  const initial = { id: "public", selectedBinding: { channelId: "one", sourceModelId: "source" },
    clientNativeRoute: { codex: true }, hidden: { zero: 0 }, requestPolicy: { blockedParams: ["private"] } };
  let latest = initial;
  function Form() {
    const [item, setItem] = useState(initial);
    latest = item;
    return createElement(Editor, { item, channels: false, tab: "routes", t: key => key,
      update: mutate => setItem(current => { const next = structuredClone(current); mutate(next); return next; }) });
  }
  const ui = renderElement(createElement(Form));
  fireEvent.change(ui.getByLabelText("chat/completions"), { target: { value: "responses" } });
  assert.deepEqual(latest, { ...initial, bindingOverride: { ...initial.selectedBinding, routes: { "chat/completions": "responses" } } });
  assert.equal(Object.hasOwn(latest, "routes"), false);
});

test("selected settings sections remain expanded after switching away and returning", async () => {
  const { PageSections, AccordionSection } = await loadAdminModule("/admin-ui/src/components/ui.jsx");
  const { act } = await import("@testing-library/react/pure.js");
  function Form() {
    const [section, setSection] = useState("service");
    return createElement("div", null,
      ...["service", "persistence", "media"].map(id => createElement("button", { key: id, onClick: () => setSection(id) }, id)),
      createElement(PageSections, { sections: [section] },
        ...["service", "persistence", "media"].map(id => createElement(AccordionSection, {
          key: id, id, title: id, defaultOpen: id === "service", group: "settings-test"
        }, createElement("input", { "aria-label": `${id} input` })))));
  }
  const ui = renderElement(createElement(Form));
  for (const id of ["service", "persistence", "media", "service", "persistence", "service"]) {
    await act(async () => fireEvent.click(ui.getByRole("button", { name: id, exact: true })));
    const input = ui.getByRole("textbox", { name: `${id} input` });
    assert.ok(!input.closest("details:not([open])"), `${id} must not be hidden in a closed accordion`);
    assert.equal(ui.getAllByRole("textbox").length, 1);
  }
});

test("one channel creation entry selects five providers and opens conditional Copilot authorization without saving", async context => {
  const { MemoryRouter } = await import("react-router");
  const { ConfigDraftProvider } = await loadAdminModule("/admin-ui/src/lib/config-draft.jsx");
  const { default: RoutingPage } = await loadAdminModule("/admin-ui/src/features/channels/RoutingPage.jsx");
  const { within } = await import("@testing-library/react/pure.js");
  const calls = [];
  context.mock.method(globalThis, "fetch", async (url, options = {}) => {
    calls.push({ url, method: options.method });
    return Response.json(String(url).includes("/copilot/")
      ? { state: "idle", discovery: { state: "not_loaded", models: [] } }
      : { capabilities: { preview: { models: [], upstreams: [] } } });
  });
  const initial = { models: [], upstreams: [], apiKeys: [] };
  let latest = initial;
  function Form() {
    const [config, setConfig] = useState(initial);
    latest = config;
    return createElement(RoutingPage, { view: "channels", config, loadedConfig: initial, t: key => key,
      pricingLibrary: [{ id: "mini", provider: "unrelated-card-vendor" }],
      updateConfig: mutate => setConfig(current => { const next = structuredClone(current); mutate(next); return next; }) });
  }
  const ui = renderElement(createElement(MemoryRouter, { initialEntries: ["/channels"] },
    createElement(ConfigDraftProvider, null, createElement(Form))));
  assert.ok(!ui.queryByRole("button", { name: "copilot.add" }));
  fireEvent.click(ui.getByRole("button", { name: "routing.addUpstream" }));
  const chooser = within(await ui.findByRole("dialog"));
  const provider = chooser.getByRole("combobox", { name: "field.provider" });
  assert.deepEqual([...provider.options].map(option => option.value), ["azure-openai", "azure-speech", "github-copilot", "openai", "anthropic"]);
  fireEvent.change(provider, { target: { value: "azure-speech" } });
  assert.ok(chooser.getByText("ui.azureSpeechSetupHint"));
  fireEvent.change(provider, { target: { value: "github-copilot" } });
  fireEvent.click(chooser.getByRole("button", { name: "ui.configureChannel" }));
  const editor = within(await ui.findByRole("dialog"));
  await editor.findByRole("button", { name: "copilot.login" });
  assert.ok(!editor.queryByRole("combobox", { name: "field.upstreamAuthMode" }));
  assert.deepEqual(latest, initial);
  assert.equal(calls.some(call => call.method === "PUT"), false);
  fireEvent.click(editor.getByRole("button", { name: "ui.applyDraft" }));
  assert.equal(ui.queryByRole("button", { name: "ui.applyDraft" }), null, "applying closes the channel sheet");
  assert.equal(latest.upstreams.length, 1);
  assert.equal(latest.upstreams[0].provider, "github-copilot");
  assert.equal(latest.upstreams[0].auth.mode, "githubCopilot");
  assert.deepEqual(latest.upstreams[0].modelMappings, []);
  assert.deepEqual(latest.models, []);
});
