import assert from "node:assert/strict";
import test from "node:test";
import { createElement, useState } from "react";
import { waitFor, within } from "@testing-library/dom";
import { fireEvent, loadAdminModule, renderElement, setupWorkspaceFormTests } from "./lib/admin-workspace-form.js";
import { resolveChannelModels } from "../src/channel-bindings.js";
import { getPricingLibraryStatus, listPricingDefinitions } from "../src/pricing-library.js";

setupWorkspaceFormTests();

test("same-name upstream and target model IDs work with either implicit or explicit mappings", async () => {
  const { MappingEditor } = await loadAdminModule("/admin-ui/src/components/ChannelModels.jsx");
  for (const mappings of [[], [{ sourceModelId: "same", canonicalModelId: "same", enabled: false }]]) {
    let latest;
    function Form() {
      const [config, setConfig] = useState({ upstreams: [{ name: "One", channelId: "one", modelMappings: mappings }], models: [] });
      const [drafts, setDrafts] = useState({});
      latest = config;
      return createElement(MappingEditor, { config, up: config.upstreams[0], index: 0,
        definitions: [{ id: "same" }], drafts, setDrafts, t: key => key,
        updateConfig: mutate => setConfig(current => { const next = structuredClone(current); mutate(next); return next; }) });
    }
    const ui = renderElement(createElement(Form));
    fireEvent.change(ui.getByRole("combobox", { name: "channel.modelIds" }), { target: { value: "same" } });
    fireEvent.click(ui.getByRole("button", { name: "channel.addModels" }));
    assert.deepEqual(latest.upstreams[0].modelMappings, [{ sourceModelId: "same", canonicalModelId: "same", enabled: true }]);
    assert.deepEqual(latest.models, []);
    ui.unmount();
  }
});

test("channel model IDs create identity bindings or enable deployment mappings without publishing models", async () => {
  const { MappingEditor } = await loadAdminModule("/admin-ui/src/components/ChannelModels.jsx");
  const initial = { upstreams: [{ channelId: "one", name: "One", modelMappings: [
    { sourceModelId: "mini-jpeast", canonicalModelId: "mini", enabled: false, pricing: { inputPer1mTokens: 0 } },
    { sourceModelId: "large-west", canonicalModelId: "large", enabled: false }
  ] }], models: [], apiKeys: [{ allowedModels: [] }] };
  let latest;
  function Form() {
    const [config, setConfig] = useState(initial);
    const [drafts, setDrafts] = useState({});
    latest = config;
    return createElement(MappingEditor, { config, up: config.upstreams[0], index: 0,
      definitions: ["mini", "large", "direct"].map(id => ({ id })), drafts, setDrafts, t: key => key,
      updateConfig: change => setConfig(prev => { const next = structuredClone(prev); change(next); return next; }) });
  }
  const ui = renderElement(createElement(Form));
  const input = ui.getByRole("combobox", { name: "channel.modelIds" });
  fireEvent.change(input, { target: { value: "not-in-catalog" } });
  fireEvent.click(ui.getByRole("button", { name: "channel.addModels" }));
  assert.match(ui.getByRole("alert").textContent, /channel.unknownModelIds/);
  assert.deepEqual(latest, initial);
  fireEvent.change(input, { target: { value: "mini, direct" } });
  fireEvent.click(ui.getByRole("button", { name: "channel.addModels" }));
  assert.deepEqual(latest.upstreams[0].modelMappings, [
    { ...initial.upstreams[0].modelMappings[0], enabled: true },
    initial.upstreams[0].modelMappings[1],
    { sourceModelId: "direct", canonicalModelId: "direct", enabled: true }
  ]);
  fireEvent.click(ui.getByRole("button", { name: "channel.addMappedModels" }));
  assert.ok(latest.upstreams[0].modelMappings.every(row => row.enabled));
  assert.deepEqual(latest.models, []);
  assert.deepEqual(latest.apiKeys, initial.apiKeys);
  fireEvent.click(ui.getByRole("button", { name: "entity.delete direct" }));
  assert.equal(latest.upstreams[0].modelMappings.find(row => row.sourceModelId === "direct").enabled, false);
});

test("mapping edits flag broken bindings and deleting a bound deployment requires migration first", async () => {
  const { act } = await import("@testing-library/react/pure.js");
  const { MappingEditor } = await loadAdminModule("/admin-ui/src/components/ChannelModels.jsx");
  const channelId = "ds";
  const bound = { sourceModelId: "DeepSeek-V4.1-Flash", canonicalModelId: "DeepSeek-V4.1-Flash", enabled: true };
  const replacement = { ...bound, sourceModelId: "DeepSeek-V4.1-Flash-1017" };
  const model = { id: "DeepSeek-V4.1-Flash", canonicalModelId: bound.canonicalModelId, selectedBinding: { channelId, sourceModelId: bound.sourceModelId } };
  const initial = { upstreams: [{ name: "DS", channelId, modelMappings: [bound] }], models: [model],
    apiKeys: [{ id: "legacy", allowedModels: [model.id] }, { id: "other", modelAccessMode: "selected", allowedModels: ["kept"] }],
    media: { generation: { defaultModel: model.id } } };
  const opened = [];
  let latest;
  let setConfigFromTest;
  function Form() {
    const [config, setConfig] = useState(initial);
    const [drafts, setDrafts] = useState({});
    latest = config;
    setConfigFromTest = setConfig;
    return createElement(MappingEditor, { config, up: config.upstreams[0], index: 0, onOpenModel: id => opened.push(id),
      definitions: [{ id: "DeepSeek-V4.1-Flash" }, { id: "DeepSeek-V4.1-Flash-1017" }], drafts, setDrafts,
      t: key => key,
      updateConfig: mutate => setConfig(current => { const next = structuredClone(current); mutate(next); return next; }) });
  }
  const ui = renderElement(createElement(Form));
  const reset = () => act(async () => setConfigFromTest(initial));
  const rows = () => latest.upstreams[0].modelMappings;
  for (const [edit, expected] of [
    [() => fireEvent.change(ui.getByRole("combobox", { name: "channel.source 1" }), { target: { value: replacement.sourceModelId } }), [replacement]],
    [() => fireEvent.change(ui.getByRole("combobox", { name: "channel.canonical 1" }), { target: { value: replacement.sourceModelId } }),
      [{ ...bound, canonicalModelId: replacement.sourceModelId }]],
    [() => fireEvent.click(ui.getByRole("checkbox", { name: "channel.enabled 1" })), [{ ...bound, enabled: false }]],
    [() => fireEvent.click(ui.getByRole("button", { name: "channel.disableAll" })), [{ ...bound, enabled: false }]]
  ]) {
    edit();
    assert.deepEqual(rows(), expected);
    assert.deepEqual(latest.models, initial.models);
    assert.ok(ui.getByText("channel.bindingUnresolved"));
    assert.ok(ui.getByText("channel.bindingUnresolvedLinkHint"));
    fireEvent.click(ui.getByRole("button", { name: model.id }));
    await reset();
  }
  assert.deepEqual(opened, Array(4).fill(model.id));
  assert.equal(ui.queryByText("channel.bindingUnresolved"), null);

  fireEvent.click(ui.getByRole("button", { name: "channel.json" }));
  fireEvent.change(ui.container.querySelector("textarea"), { target: { value: JSON.stringify([replacement]) } });
  fireEvent.click(ui.getByRole("button", { name: "channel.useJson" }));
  assert.deepEqual(rows(), [replacement]);
  assert.deepEqual(latest.models, initial.models);
  assert.ok(ui.getByText("channel.bindingUnresolved"));
  await reset();

  for (const name of ["entity.delete", `entity.delete ${bound.canonicalModelId}`]) {
    fireEvent.click(ui.getByRole("button", { name, exact: true }));
    assert.deepEqual(latest, initial);
    const warning = ui.getByRole("alert");
    assert.match(warning.textContent, /publish.moveFirst.*Key: legacy.*media.generation.defaultModel/);
    fireEvent.click(within(warning).getByRole("button", { name: model.id }));
    assert.equal(opened.at(-1), model.id);
  }

  fireEvent.click(ui.getByRole("button", { name: "channel.addRow" }));
  fireEvent.change(ui.getByRole("combobox", { name: "channel.source 2" }), { target: { value: replacement.sourceModelId } });
  fireEvent.change(ui.getByRole("combobox", { name: "channel.canonical 2" }), { target: { value: replacement.canonicalModelId } });
  fireEvent.click(ui.getByRole("checkbox", { name: "channel.enabled 2" }));
  await act(async () => setConfigFromTest(current => ({ ...current,
    models: [{ ...current.models[0], selectedBinding: { channelId, sourceModelId: replacement.sourceModelId } }] })));
  fireEvent.click(ui.getAllByRole("button", { name: "entity.delete", exact: true })[0]);
  assert.deepEqual(rows(), [replacement]);
  assert.equal(latest.models.length, 1);
  assert.equal(ui.queryByText("channel.bindingUnresolved"), null);
});

test("an already stale binding is flagged in the channel and model editors without blocking repairs", async () => {
  const { BindingSelect, MappingEditor } = await loadAdminModule("/admin-ui/src/components/ChannelModels.jsx");
  const channelId = "ds";
  const stale = { channelId, sourceModelId: "DeepSeek-V4.1-Flash" };
  const initial = { upstreams: [{ name: "DS", channelId, modelMappings: [
    { sourceModelId: "DeepSeek-V4.1-Flash-1017", canonicalModelId: "DeepSeek-V4.1-Flash", enabled: true }] }],
  models: [{ id: "DeepSeek-V4.1-Flash", canonicalModelId: "DeepSeek-V4.1-Flash", selectedBinding: stale }] };
  let latest;
  function Form() {
    const [config, setConfig] = useState(initial);
    const [drafts, setDrafts] = useState({});
    latest = config;
    return createElement(MappingEditor, { config, up: config.upstreams[0], index: 0,
      definitions: [{ id: "DeepSeek-V4.1-Flash" }], drafts, setDrafts, t: key => key,
      updateConfig: mutate => setConfig(current => { const next = structuredClone(current); mutate(next); return next; }) });
  }
  const ui = renderElement(createElement(Form));
  assert.ok(ui.getByText("channel.bindingUnresolved"));
  fireEvent.change(ui.getByRole("combobox", { name: "channel.source 1" }), { target: { value: stale.sourceModelId } });
  assert.equal(latest.upstreams[0].modelMappings[0].sourceModelId, stale.sourceModelId);
  assert.equal(ui.queryByText("channel.bindingUnresolved"), null);
  ui.unmount();

  const select = renderElement(createElement(BindingSelect, { value: stale, onChange() {}, t: key => key, choices: [
    { ref: { channelId, sourceModelId: "DeepSeek-V4.1-Flash-1017" }, label: "DS → DeepSeek-V4.1-Flash-1017", available: true }] }));
  const combobox = select.getByRole("combobox", { name: "channel.binding" });
  assert.equal(combobox.value, JSON.stringify([channelId, stale.sourceModelId]));
  assert.equal(combobox.selectedOptions[0].disabled, true);
  assert.match(combobox.selectedOptions[0].textContent, /DeepSeek-V4\.1-Flash \(channel\.unavailable\)/);
});

test("legacy channels show the same model list and only migrate bindings when edited", async () => {
  const { MappingEditor } = await loadAdminModule("/admin-ui/src/components/ChannelModels.jsx");
  const initial = { upstreams: [{ name: "Legacy" }], apiKeys: [{ allowedModels: ["public"] }],
    models: [{ id: "public", upstream: "Legacy", targetModel: "mini-east", pricingRef: "mini", pricing: { inputPer1mTokens: 0 } }] };
  let latest;
  function Form() {
    const [config, setConfig] = useState(initial);
    const [drafts, setDrafts] = useState({});
    latest = config;
    return createElement(MappingEditor, { up: config.upstreams[0], config, index: 0,
      capabilityView: { models: [{ modelId: "public", canonicalModelId: "mini" }] },
      definitions: [{ id: "mini" }, { id: "direct" }], drafts, setDrafts, t: key => key,
      updateConfig: mutate => setConfig(current => { const next = structuredClone(current); mutate(next); return next; }) });
  }
  const ui = renderElement(createElement(Form));
  const input = ui.getByRole("combobox", { name: "channel.modelIds" });
  assert.deepEqual(latest, initial);
  fireEvent.change(input, { target: { value: "direct" } });
  fireEvent.click(ui.getByRole("button", { name: "channel.addModels" }));
  const resolved = resolveChannelModels(latest, new Set(["mini", "direct"]));
  assert.equal(resolved[0].id, "public");
  assert.equal(resolved[0].targetModel, "mini-east");
  assert.deepEqual(resolved[0].pricing, { inputPer1mTokens: 0 });
  assert.deepEqual(latest.apiKeys, initial.apiKeys);
  assert.equal(latest.upstreams[0].modelMappings.length, 2);
});

test("migrating shared deployments retains public order, private per-alias overrides and zero prices", async () => {
  const { migrateChannel } = await loadAdminModule("/admin-ui/src/components/ChannelModels.jsx");
  const config = {
    upstreams: [{ name: "Original" }, { name: "Other", channelId: "other", modelMappings: [
      { sourceModelId: "b", canonicalModelId: "mini", enabled: true, routes: { "*": "responses" } }
    ] }],
    models: ["public", "alias"].map(id => ({ id, upstream: "Original", targetModel: "a", pricingRef: "mini" })),
    apiKeys: [{ id: "key", allowedModels: ["alias"] }]
  };
  config.models[0].pricing = { inputPer1mTokens: 0 };
  config.models[0].routes = { "*": "chat/completions" };
  const view = { models: config.models.map(m => ({ modelId: m.id, canonicalModelId: "mini" })) };
  migrateChannel(config, 0, "original", view);
  assert.equal(config.upstreams[0].modelMappings.length, 1);
  const resolve = () => resolveChannelModels(config, new Set(["mini"]));
  const original = resolve();
  assert.deepEqual(original.map(m => m.id), ["public", "alias"]);
  assert.deepEqual(original[0].pricing, { inputPer1mTokens: 0 });
  assert.equal(original[1].pricing, undefined);
  config.models[0].selectedBinding = { channelId: "other", sourceModelId: "b" };
  assert.equal(resolve()[0].pricing, undefined);
  assert.deepEqual(resolve()[0].routes, { "*": "responses" });
  config.models[0].selectedBinding = { channelId: "original", sourceModelId: "a" };
  assert.deepEqual(resolve(), original);
  assert.deepEqual(config.apiKeys, [{ id: "key", allowedModels: ["alias"] }]);
});

test("mapping editor keeps invalid JSON, and exposure requires an explicit deployment when the canonical ID is ambiguous", async () => {
  const { MappingEditor, ExposurePicker, channelCandidates } = await loadAdminModule("/admin-ui/src/components/ChannelModels.jsx");
  const definitions = [{ id: "mini" }];
  const makeRow = sourceModelId => ({ sourceModelId, canonicalModelId: "mini", enabled: true });
  const initial = { upstreams: [{ channelId: "c", name: "C", modelMappings: [makeRow("a"), makeRow("b")] }],
    models: [], apiKeys: [{ id: "key", modelAccessMode: "selected", allowedModels: [] }] };
  let latest;
  function Form() {
    const [config, setConfig] = useState(initial);
    const [drafts, setDrafts] = useState({});
    latest = config;
    const updateConfig = change => setConfig(prev => { const next = structuredClone(prev); change(next); return next; });
    const t = key => key;
    return createElement("div", null,
      createElement(MappingEditor, { config, definitions, index: 0, up: config.upstreams[0], updateConfig, drafts, setDrafts, t }),
      createElement(ExposurePicker, { groups: channelCandidates(config.upstreams, definitions), models: config.models, search: "", updateConfig, t }));
  }
  const ui = renderElement(createElement(Form));
  fireEvent.click(ui.getByRole("button", { name: "channel.json" }));
  const editor = ui.getByRole("textbox", { name: "channel.json" });
  fireEvent.change(editor, { target: { value: "[" } });
  assert.equal(editor.value, "[");
  assert.equal(ui.getByRole("button", { name: "channel.useJson" }).disabled, true);
  assert.deepEqual(latest, initial);
  const edited = [makeRow("a"), { ...makeRow("b"), routes: { "*": "responses" } }];
  fireEvent.change(editor, { target: { value: JSON.stringify(edited) } });
  fireEvent.click(ui.getByRole("button", { name: "channel.useJson" }));
  assert.deepEqual(latest.upstreams[0].modelMappings, edited);
  fireEvent.click(ui.getByRole("checkbox", { name: "mini" }));
  const publish = ui.getByRole("button", { name: /channel.publish/ });
  assert.equal(publish.disabled, true);
  const binding = ui.getByRole("combobox", { name: "channel.binding" });
  fireEvent.change(binding, { target: { value: "" } });
  assert.equal(binding.value, "", "the blank option clears the preselected binding");
  assert.equal(publish.disabled, true, "cannot publish until an available binding is selected");
  assert.ok(ui.getByText("ui.exposureBindingRequired"));
  fireEvent.change(binding, { target: { value: '["c","b"]' } });
  fireEvent.click(publish);
  assert.deepEqual(latest.models, [{ id: "mini", canonicalModelId: "mini", selectedBinding: { channelId: "c", sourceModelId: "b" } }]);
  fireEvent.click(ui.getByRole("checkbox", { name: "mini (mini)" }));
  fireEvent.click(publish);
  assert.deepEqual(latest.models, []);
  assert.deepEqual(latest.apiKeys, initial.apiKeys);
  assert.deepEqual(latest.upstreams[0].modelMappings, edited);
});

test("a single available exposure binding is explanatory text, distinct from the publish checkbox", async () => {
  const { ExposurePicker, channelCandidates } = await loadAdminModule("/admin-ui/src/components/ChannelModels.jsx");
  const config = { upstreams: [{ channelId: "east", name: "Azure-East", modelMappings: [
    { sourceModelId: "deployment", canonicalModelId: "mini", enabled: true }
  ] }], models: [] };
  let latest = config;
  const ui = renderElement(createElement(ExposurePicker, {
    groups: channelCandidates(config.upstreams, [{ id: "mini" }]), models: config.models, search: "",
    updateConfig: mutate => { const next = structuredClone(latest); mutate(next); latest = next; }, t: key => key
  }));
  assert.ok(ui.getByText("ui.exposureBatchHint"));
  assert.ok(ui.getByText(/ui.onlyAvailableBinding/));
  assert.equal(ui.queryByRole("combobox", { name: "channel.binding" }), null);
  assert.equal(ui.getByRole("checkbox", { name: "mini" }).checked, false);
  assert.equal(ui.getByRole("button", { name: /channel.publish/ }).disabled, true);
  fireEvent.click(ui.getByRole("checkbox", { name: "mini" }));
  assert.equal(ui.getByRole("button", { name: /channel.publish/ }).disabled, false);
  assert.deepEqual(latest.models, [], "checking creates only a draft selection until explicitly applied");
});

test("key form removes orphaned permissions without widening a legacy restricted key", async () => {
  const { MemoryRouter } = await import("react-router");
  const { default: KeysTab } = await loadAdminModule("/admin-ui/src/components/KeysTab.jsx");
  const { ConfigDraftProvider } = await loadAdminModule("/admin-ui/src/lib/config-draft.jsx");
  let latest;
  function Form() {
    const [config, setConfig] = useState({ models: [{ id: "published" }], apiKeys: [{ id: "team", allowedModels: ["removed"] }] });
    latest = config;
    return createElement(KeysTab, { config, t: (key, fallback) => fallback || key,
      updateConfig: change => setConfig(prev => { const next = structuredClone(prev); change(next); return next; }) });
  }
  const ui = renderElement(createElement(MemoryRouter, { initialEntries: ["/keys?edit=team&tab=access"] },
    createElement(ConfigDraftProvider, null, createElement(Form))));
  fireEvent.click(await ui.findByRole("button", { name: "entity.delete removed" }));
  assert.deepEqual(latest.apiKeys[0].allowedModels, ["removed"], "entity edits do not modify the global draft");
  fireEvent.click(ui.getByRole("button", { name: "ui.applyDraft" }));
  assert.equal(latest.apiKeys[0].modelAccessMode, "selected");
  assert.deepEqual(latest.apiKeys[0].allowedModels, []);
  assert.equal(ui.queryByRole("button", { name: "ui.applyDraft" }), null, "applying closes the sheet");
  fireEvent.click(ui.getByRole("button", { name: "team", exact: true }));
  fireEvent.click(await ui.findByRole("tab", { name: "ui.access" }));
  const picker = ui.getByRole("combobox", { name: "field.allowedModels" });
  picker.focus();
  fireEvent.click(picker);
  fireEvent.input(picker, { target: { value: "pub" }, inputType: "insertText" });
  fireEvent.click(await ui.findByRole("option", { name: "published" }));
  fireEvent.click(ui.getByRole("button", { name: "ui.applyDraft" }));
  assert.deepEqual(latest.apiKeys[0].allowedModels, ["published"]);
});

test("saved direct OpenAI discovery imports exact IDs only as disabled draft rows and discards late results after rename", async ctx => {
  const { act } = await import("@testing-library/react/pure.js");
  const { default: RoutingTab } = await loadAdminModule("/admin-ui/src/components/RoutingTab.jsx");
  const makeChannel = (channelId, provider, baseUrl, mode = "apiKey") => ({
    channelId, name: channelId, provider, baseUrl, auth: { mode, apiKey: "masked-fixture" }, modelMappings: []
  });
  const saved = { upstreams: [
    makeChannel("direct", "openai", "https://api.openai.com/v1/"),
    makeChannel("azure", "azure-openai", "https://api.openai.com"),
    makeChannel("other", "openai", "https://api.openai.com.evil.example/v1"),
    makeChannel("identity", "openai", "https://api.openai.com", "managedIdentity")
  ], models: [] };
  let latest;
  const calls = [];
  let resolve;
  ctx.mock.method(globalThis, "fetch", (path, options) => {
    calls.push({ path, options });
    return new Promise(done => { resolve = () => done(Response.json({
      channelId: "direct", models: [{ id: "exact" }, { id: "Exact" }], updatedAt: new Date().toISOString()
    })); });
  });
  function Form() {
    const [config, setConfig] = useState({ ...saved, upstreams: [...saved.upstreams, makeChannel("new", "openai", "https://api.openai.com/v1")] });
    latest = config;
    return createElement(RoutingTab, { config, loadedConfig: saved, t: k => k,
      pricingLibrary: [{ id: "exact" }, { id: "another" }], updateConfig: change => setConfig(prev => {
        const next = structuredClone(prev); change(next); return next;
      }) });
  }
  const ui = renderElement(createElement(Form));
  for (const card of ui.container.querySelectorAll("details")) card.open = true;
  const fetchButton = () => ui.queryByRole("button", { name: "channel.fetchIds" });
  assert.equal(ui.getAllByRole("button", { name: "channel.fetchIds" }).length, 1);
  assert.equal(ui.getAllByRole("button", { name: "channel.addRow" }).length, 5);
  fireEvent.click(fetchButton());
  assert.match(calls[0].path, /\/api\/channels\/direct\/discover$/);
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.headers["x-aoai-admin-csrf"], "1");
  assert.deepEqual(JSON.parse(calls[0].options.body), {});
  await act(async () => { resolve(); });
  const results = within(ui.getByRole("group", { name: "channel.availableIds" }));
  assert.deepEqual(latest.upstreams[0].modelMappings, []);
  assert.equal(results.getByRole("checkbox", { name: "Exact" }).disabled, true, "case-insensitive IDs never match implicitly");
  fireEvent.change(results.getByRole("combobox", { name: "channel.canonical · Exact" }), { target: { value: "another" } });
  fireEvent.click(results.getByRole("checkbox", { name: "exact" }));
  fireEvent.click(results.getByRole("checkbox", { name: "Exact" }));
  fireEvent.click(results.getByRole("button", { name: /channel.importIds/ }));
  const expected = [
    { sourceModelId: "exact", canonicalModelId: "exact", enabled: false },
    { sourceModelId: "Exact", canonicalModelId: "another", enabled: false }
  ];
  assert.deepEqual(latest.upstreams[0].modelMappings, expected);
  assert.deepEqual(latest.models, []);
  fireEvent.click(fetchButton());
  const name = within(ui.container.querySelector("#upstream-card-0")).getByRole("textbox", { name: "field.name" });
  fireEvent.change(name, { target: { value: "renamed" } });
  assert.equal(fetchButton(), null);
  assert.equal(calls[1].options.signal.aborted, true);
  await act(async () => { resolve(); });
  fireEvent.change(name, { target: { value: "direct" } });
  await waitFor(() => assert.ok(fetchButton()));
  assert.equal(ui.queryByRole("group", { name: "channel.availableIds" }), null);
  assert.deepEqual(latest.upstreams[0].modelMappings, expected);
});

test("deleting an unused legacy channel does not list models bound to another legacy channel", async () => {
  const { MemoryRouter } = await import("react-router");
  const { default: RoutingPage } = await loadAdminModule("/admin-ui/src/features/channels/RoutingPage.jsx");
  const { ConfigDraftProvider } = await loadAdminModule("/admin-ui/src/lib/config-draft.jsx");
  const initial = { upstreams: [{ name: "east" }, { name: "unused-west" }], models: [{ id: "public", upstream: "east", targetModel: "mini" }] };
  let latest;
  function Form() {
    const [config, setConfig] = useState(initial);
    latest = config;
    return createElement(RoutingPage, { config, loadedConfig: initial, view: "channels", t: (key, fallback) => fallback || key,
      updateConfig: change => setConfig(prev => { const next = structuredClone(prev); change(next); return next; }) });
  }
  const prompt = globalThis.window.prompt;
  globalThis.window.prompt = () => "unused-west";
  try {
    const ui = renderElement(createElement(MemoryRouter, { initialEntries: ["/channels"] },
      createElement(ConfigDraftProvider, null, createElement(Form))));
    const rowFor = name => ui.getAllByRole("row").find(row => within(row).queryByRole("button", { name }));
    fireEvent.click(within(rowFor("east")).getByRole("button", { name: "entity.delete" }));
    assert.match(ui.getByText(/ui\.references/).textContent, /public/, "a bound channel still reports its model");
    fireEvent.click(within(rowFor("unused-west")).getByRole("button", { name: "entity.delete" }));
    await waitFor(() => assert.deepEqual(latest.upstreams, [{ name: "east" }]));
    assert.deepEqual(latest.models, initial.models);
  } finally {
    globalThis.window.prompt = prompt;
  }
});

async function renderRoutingPage(ctx, initial, path, props = {}) {
  const { MemoryRouter, useLocation } = await import("react-router");
  const { default: RoutingPage } = await loadAdminModule("/admin-ui/src/features/channels/RoutingPage.jsx");
  const { ConfigDraftProvider } = await loadAdminModule("/admin-ui/src/lib/config-draft.jsx");
  ctx.mock.method(globalThis, "fetch", async () => Response.json({ capabilities: { preview: { models: [], upstreams: [] } } }));
  const state = {};
  function Form() {
    const location = useLocation();
    const [config, setConfig] = useState(initial);
    Object.assign(state, { config, location: `${location.pathname}${location.search}` });
    return createElement(RoutingPage, { config, loadedConfig: initial, view: location.pathname.slice(1), t: key => key, ...props,
      updateConfig: mutate => setConfig(current => { const next = structuredClone(current); mutate(next); return next; }) });
  }
  const ui = renderElement(createElement(MemoryRouter, { initialEntries: [path] },
    createElement(ConfigDraftProvider, null, createElement(Form))));
  return { ui, state };
}

const sharedDeployments = () => {
  const row = sourceModelId => ({ sourceModelId, canonicalModelId: "gpt-5.5", enabled: true });
  const bind = (id, sourceModelId) => ({ id, canonicalModelId: "gpt-5.5", selectedBinding: { channelId: "east", sourceModelId } });
  return { upstreams: [{ name: "East", channelId: "east", modelMappings: [row("dep-a"), row("dep-b")] }],
    models: [bind("solo", "dep-a"), bind("shared-1", "dep-b"), bind("shared-2", "dep-b")],
    apiKeys: [{ id: "legacy", allowedModels: ["solo"] }] };
};

const astra = { id: "gpt-6.3-astra", displayName: "Astra", pricingCatalogEntry: null, pricing: { inputPer1mTokens: 3 },
  proxyTemplate: { routes: { "chat/completions": "responses" } } };

function publicationUI(ui) {
  const dialog = () => within(ui.getByRole("dialog"));
  const button = name => dialog().getByRole("button", { name });
  const click = name => fireEvent.click(button(name));
  const change = (name, value, role = "textbox") => fireEvent.change(dialog().getByRole(role, { name }), { target: { value } });
  const start = () => {
    fireEvent.click(ui.getByRole("button", { name: "publish.action" }));
    change("ui.search", "6.3", "searchbox");
    click(/Astra/);
    click("publish.next");
  };
  return { dialog, button, click, change, start };
}

test("publishing from Catalog adds a deployment atomically to a managed channel without creating a legacy upstream", async ctx => {
  const initial = { upstreams: [{ channelId: "az", name: "Japan", modelMappings: [] }], models: [],
    apiKeys: [{ id: "restricted", modelAccessMode: "selected", allowedModels: [] }] };
  const { ui, state } = await renderRoutingPage(ctx, initial, "/models", { pricingLibrary: [astra] });
  const { dialog, button, click, change, start } = publicationUI(ui);
  for (const cancel of [true, false]) {
    start();
    assert.ok(dialog().getByText(/Japan/));
    assert.ok(button("publish.next").disabled);
    click("publish.addDeployment");
    change("channel.source", "astra-japan-prod");
    click("publish.next");
    assert.ok(dialog().getByText("publish.noImport"));
    assert.equal(dialog().queryByRole("checkbox"), null);
    assert.deepEqual(state.config, initial);
    click(cancel ? "common.cancel" : "ui.applyDraft");
    if (cancel) assert.deepEqual(state.config, initial);
  }
  assert.equal(state.config.upstreams.length, 1);
  assert.deepEqual(state.config.upstreams[0].modelMappings, [{ sourceModelId: "astra-japan-prod", canonicalModelId: astra.id,
    enabled: true, routes: astra.proxyTemplate.routes }]);
  assert.deepEqual(state.config.models, [{ id: astra.id, canonicalModelId: astra.id, displayName: "Astra",
    selectedBinding: { channelId: "az", sourceModelId: "astra-japan-prod" } }]);
  assert.equal(resolveChannelModels(state.config, new Set([astra.id]))[0].targetModel, "astra-japan-prod");
  assert.deepEqual(state.config.apiKeys, initial.apiKeys);
  assert.equal(state.config.access, undefined);
});

test("publication accepts archived mappings without offering them as new templates", async ctx => {
  const archived = "gpt-chat-latest";
  const id = "gpt-image-2.6-flare";
  const card = listPricingDefinitions().find(item => item.id === id);
  const existing = { sourceModelId: archived, canonicalModelId: archived, enabled: true };
  const initial = { upstreams: [{ channelId: "az", name: "East", modelMappings: [existing] }], models: [] };
  const { ui, state } = await renderRoutingPage(ctx, initial, "/models", {
    pricingLibrary: [card], archivedModelIds: getPricingLibraryStatus().archivedModelIds
  });
  const { dialog, button, click } = publicationUI(ui);
  fireEvent.click(ui.getByRole("button", { name: "publish.action" }));
  assert.equal(dialog().queryByText(archived), null);
  click(/GPT-Image-2.6-Flare/);
  click("publish.next");
  click("publish.addDeployment");
  fireEvent.click(dialog().getByRole("checkbox", { name: "publish.sameId" }));
  assert.equal(button("publish.next").disabled, false, dialog().queryByRole("alert")?.textContent);
  click("publish.next");
  click("ui.applyDraft");
  assert.deepEqual(state.config.upstreams[0].modelMappings, [existing,
    { sourceModelId: id, canonicalModelId: id, enabled: true, routes: { "*": "openai-image" } }]);
  assert.deepEqual(state.config.models[0].selectedBinding, { channelId: "az", sourceModelId: id });
  fireEvent.click(ui.getByRole("button", { name: "publish.action" }));
  click(/GPT-Image-2.6-Flare/);
  click("publish.next");
  assert.ok(dialog().getByRole("radio", { name: /gpt-image-2.6-flare/ }).checked);
});

test("publication still rejects an unknown canonical ID elsewhere in the channel", async ctx => {
  const row = { sourceModelId: "legacy", canonicalModelId: "not-in-catalog", enabled: true };
  const initial = { upstreams: [{ channelId: "az", name: "East", modelMappings: [row] }], models: [] };
  const { ui, state } = await renderRoutingPage(ctx, initial, "/models", {
    pricingLibrary: [astra], archivedModelIds: ["gpt-chat-latest"]
  });
  const { dialog, button, click, start } = publicationUI(ui);
  start();
  click("publish.addDeployment");
  fireEvent.click(dialog().getByRole("checkbox", { name: "publish.sameId" }));
  assert.ok(button("publish.next").disabled);
  assert.match(dialog().getByRole("alert").textContent, /modelMappings\[0\].canonicalModelId requires an exact Model Catalog ID/);
  assert.deepEqual(state.config, initial);
});

test("channel mapping actions keep archived rows but only offer active cards for batch publication", async ctx => {
  const archived = "gpt-chat-latest";
  const existing = { sourceModelId: archived, canonicalModelId: archived, enabled: true };
  const initial = { upstreams: [{ channelId: "az", name: "East", modelMappings: [existing] }], models: [] };
  const { ui } = await renderRoutingPage(ctx, initial, "/channels?edit=az&tab=mappings", {
    pricingLibrary: [astra], archivedModelIds: [archived]
  });
  const { dialog, change, click } = publicationUI(ui);
  change("channel.modelIds", astra.id, "combobox");
  click("channel.addModels");
  assert.ok(dialog().getByRole("checkbox", { name: `publish.batch ${archived}` }).disabled);
  assert.equal(dialog().getByRole("checkbox", { name: `publish.batch ${astra.id}` }).disabled, false);
});

test("publication lists disabled, legacy and Copilot channels, requires explicit deployment and refuses duplicate sources", async ctx => {
  const row = sourceModelId => ({ sourceModelId, canonicalModelId: astra.id, enabled: true });
  const initial = { upstreams: [
    { channelId: "az", name: "East", modelMappings: [row("a"), row("b"), { ...row("c"), enabled: false, pricing: { inputPer1mTokens: 0 } }] },
    { channelId: "off", name: "Off", status: "disabled", modelMappings: [row("disabled")] },
    { name: "Legacy" }, { name: "GH", provider: "github-copilot", channelId: "gh", modelMappings: [row("not-discovered")] }
  ], models: [] };
  const { ui, state } = await renderRoutingPage(ctx, initial, "/models", { pricingLibrary: [astra] });
  const { dialog, button, click, change, start } = publicationUI(ui);
  start();
  assert.equal(dialog().getByRole("link", { name: "publish.migrate" }).getAttribute("href"), "/channels?edit=Legacy&tab=mappings");
  assert.equal(dialog().getAllByRole("radio").length, 5);
  assert.ok(dialog().getByRole("radio", { name: /not-discovered/ }).disabled);
  assert.ok(dialog().getByRole("radio", { name: /disabled/ }).disabled);
  assert.ok(button("publish.next").disabled);
  click("publish.addDeployment");
  change("channel.source", "a");
  assert.ok(button("publish.next").disabled);
  assert.match(dialog().getByRole("alert").textContent, /duplicates/);
  fireEvent.click(dialog().getByRole("radio", { name: /publish.enableSelect/ }));
  click("publish.next");
  click("ui.applyDraft");
  assert.deepEqual(state.config.upstreams[0].modelMappings[2], { ...initial.upstreams[0].modelMappings[2], enabled: true });
  assert.equal(state.config.models[0].selectedBinding.sourceModelId, "c");
  assert.deepEqual(state.config.upstreams.slice(1), initial.upstreams.slice(1));
});

test("switching from model details preserves alias policies and Key permissions and discards only route confirmations", async ctx => {
  const initial = sharedDeployments();
  const model = initial.models[0];
  Object.assign(model, { clientCompatibility: { codex: true }, confirmedRouteBinding: model.selectedBinding, clientConversion: { codex: true },
    bindingOverride: { ...model.selectedBinding, pricing: { inputPer1mTokens: 0 } }, accessTags: ["private"] });
  const { ui, state } = await renderRoutingPage(ctx, initial, "/models", { pricingLibrary: [{ id: model.canonicalModelId }] });
  fireEvent.click(ui.getAllByRole("button", { name: "ui.expandDetails" })[0]);
  fireEvent.click(ui.getByRole("button", { name: "publish.switchHere" }));
  const { dialog, click } = publicationUI(ui);
  click("publish.next");
  assert.ok(dialog().getByText("channel.switchHint"));
  assert.ok(dialog().getByText("bindingOverride.pricing"));
  assert.deepEqual(state.config, initial);
  click("ui.applyDraft");
  const expected = structuredClone(initial);
  expected.models[0].selectedBinding = { channelId: "east", sourceModelId: "dep-b" };
  delete expected.models[0].clientConversion;
  delete expected.models[0].confirmedRouteBinding;
  assert.deepEqual(state.config, expected);
});

test("channel publication carries unsaved edits, supports aliases and cancels back to the original sheet", async ctx => {
  const initial = sharedDeployments();
  const { ui, state } = await renderRoutingPage(ctx, initial, "/channels?edit=east&tab=mappings", { pricingLibrary: [{ id: "gpt-5.5" }] });
  const { button, click, change, dialog } = publicationUI(ui);
  fireEvent.click(dialog().getByRole("tab", { name: "ui.connection" }));
  change("field.name", "Renamed");
  fireEvent.click(dialog().getByRole("tab", { name: "ui.mappings" }));
  for (const cancel of [true, false]) {
    fireEvent.click(dialog().getAllByRole("button", { name: "publish.alias" })[0]);
    click("publish.next");
    change("routing.field.proxyModelId", "solo");
    assert.ok(button("ui.applyDraft").disabled);
    change("routing.field.proxyModelId", "other");
    assert.deepEqual(state.config, initial);
    click(cancel ? "common.cancel" : "ui.applyDraft");
    if (cancel) assert.ok(ui.getByRole("dialog", { name: "Renamed" }));
  }
  assert.equal(state.config.upstreams[0].name, "Renamed");
  assert.deepEqual(state.config.models.at(-1), { ...initial.models[0], id: "other" });
  assert.deepEqual(state.config.apiKeys, initial.apiKeys);
});

test("batch publication from a channel retains the selected deployment even with another candidate", async ctx => {
  const initial = sharedDeployments();
  initial.models = [];
  const { ui, state } = await renderRoutingPage(ctx, initial, "/channels?edit=east&tab=mappings", { pricingLibrary: [{ id: "gpt-5.5" }] });
  const { dialog, click } = publicationUI(ui);
  fireEvent.click(dialog().getByRole("checkbox", { name: "publish.batch dep-b" }));
  click("publish.batch (1)");
  assert.ok(dialog().getByRole("checkbox", { name: "gpt-5.5" }).checked);
  click(/channel.publish/);
  assert.deepEqual(state.config.models, [{ id: "gpt-5.5", canonicalModelId: "gpt-5.5", selectedBinding: { channelId: "east", sourceModelId: "dep-b" } }]);
  assert.deepEqual(state.config.upstreams, initial.upstreams);
});

test("an explicitly created channel and optional pricing import are applied with the publication, never on cancel", async ctx => {
  const initial = { upstreams: [], models: [], apiKeys: [] };
  const card = { ...astra, pricingCatalogEntry: { inputPer1mTokens: 0 } };
  const { ui, state } = await renderRoutingPage(ctx, initial, "/models", { pricingLibrary: [card] });
  const { dialog, button, click, change, start } = publicationUI(ui);
  for (const cancel of [true, false]) {
    start();
    change("routing.addUpstream", "azure-openai", "combobox");
    change("field.name", "Azure-Test");
    fireEvent.click(dialog().getByRole("checkbox", { name: "publish.sameId" }));
    assert.ok(button("publish.next").disabled);
    change("field.baseUrl", "https://example.invalid");
    click("publish.next");
    fireEvent.click(dialog().getByRole("checkbox", { name: "routing.template.importPricing" }));
    assert.deepEqual(state.config, initial);
    click(cancel ? "common.cancel" : "ui.applyDraft");
    if (cancel) assert.deepEqual(state.config, initial);
  }
  const up = state.config.upstreams[0];
  assert.equal(up.name, "Azure-Test");
  assert.ok(up.channelId);
  assert.deepEqual(state.config.models[0].selectedBinding, { channelId: up.channelId, sourceModelId: card.id });
  assert.deepEqual(state.config.access.pricingCatalog, { [card.id]: card.pricingCatalogEntry });
});

test("an already published model can receive only a deployment without changing its public binding", async ctx => {
  const initial = sharedDeployments();
  initial.upstreams.push({ name: "Japan", channelId: "jp", modelMappings: [] });
  const { ui, state } = await renderRoutingPage(ctx, initial, "/models", { pricingLibrary: [{ id: "gpt-5.5" }] });
  const { click, change, button } = publicationUI(ui);
  fireEvent.click(ui.getAllByRole("button", { name: "ui.expandDetails" })[0]);
  fireEvent.click(ui.getByRole("button", { name: "publish.addDeployment" }));
  change("channel.source", "Japan-Mini");
  click("publish.next");
  assert.ok(button("ui.applyDraft").disabled);
  change("ui.actions", "deploy", "combobox");
  click("ui.applyDraft");
  assert.deepEqual(state.config.upstreams[1].modelMappings, [{ sourceModelId: "Japan-Mini", canonicalModelId: "gpt-5.5", enabled: true }]);
  assert.deepEqual(state.config.models, initial.models);
  assert.deepEqual(state.config.apiKeys, initial.apiKeys);
});

test("advanced channel JSON edits one draft, retains invalid text, and keeps legacy model names in sync", async ctx => {
  const initial = { upstreams: [{ name: "One", auth: { mode: "apiKey", apiKey: "__AOAI_PROXY_REDACTED__" }, priority: 1 },
    { name: "Two", routes: {} }], models: [{ id: "legacy", upstream: "One" }], apiKeys: [{ id: "untouched" }] };
  const { ui, state } = await renderRoutingPage(ctx, initial, "/channels?edit=One&tab=advanced");
  const editor = () => ui.getByRole("textbox", { name: "channel.editJson" });
  const apply = () => fireEvent.click(ui.getByRole("button", { name: "ui.applyDraft" }));
  const change = value => fireEvent.change(editor(), { target: { value } });
  assert.deepEqual(JSON.parse(editor().value), initial.upstreams[0]);
  change("{");
  apply();
  assert.ok(within(ui.getByRole("dialog")).getByRole("alert"));
  assert.deepEqual(state.config, initial);
  fireEvent.click(ui.getByRole("tab", { name: "ui.policy" }));
  fireEvent.click(ui.getByRole("tab", { name: "ui.advanced" }));
  assert.equal(editor().value, "{");
  change(JSON.stringify({ ...initial.upstreams[0], name: "Two" }));
  apply();
  assert.ok(within(ui.getByRole("dialog")).getByText("ui.identityRequired"));
  const updated = { ...initial.upstreams[0], name: "Renamed", priority: 0 };
  change(JSON.stringify(updated));
  assert.deepEqual(state.config, initial);
  apply();
  await waitFor(() => assert.equal(state.location, "/channels"));
  assert.deepEqual(state.config, { ...initial, upstreams: [updated, initial.upstreams[1]], models: [{ id: "legacy", upstream: "Renamed" }] });
});

test("Copilot channel JSON can edit mapping routes but not the managed connection or the channel ID", async ctx => {
  const { newCopilotChannel } = await import("../admin-ui/src/copilot.js");
  const channel = newCopilotChannel("gh", "GitHub");
  channel.auth.credentialRef = "test-ref";
  const initial = { upstreams: [channel], models: [], apiKeys: [] };
  const { ui, state } = await renderRoutingPage(ctx, initial, "/channels?edit=gh&tab=advanced",
    { pricingLibrary: [{ id: "claude-sonnet-5-5" }] });
  const apply = value => {
    fireEvent.change(ui.getByRole("textbox", { name: "channel.editJson" }), { target: { value: JSON.stringify(value) } });
    fireEvent.click(ui.getByRole("button", { name: "ui.applyDraft" }));
  };
  for (const patch of [{ auth: { mode: "apiKey" } }, { channelId: "other" }, { modelMappings: {} }]) {
    apply({ ...channel, ...patch });
    assert.ok(within(ui.getByRole("dialog")).getByRole("alert"));
    assert.deepEqual(state.config, initial);
  }
  const updated = { ...channel, modelMappings: [{ enabled: true, sourceModelId: "claude-sonnet-5.5", canonicalModelId: "claude-sonnet-5-5",
    routes: { "chat/completions": "messages", responses: "messages", messages: "messages" } }] };
  apply(updated);
  await waitFor(() => assert.deepEqual(state.config, { ...initial, upstreams: [updated] }));
});

test("disabling the advanced JSON editor leaves the channel preview read-only", async ctx => {
  const initial = { ...sharedDeployments(), admin: { features: { enableLegacyJsonEditor: false } } };
  const { ui } = await renderRoutingPage(ctx, initial, "/channels?edit=east&tab=advanced");
  assert.ok(ui.getByText("advanced.disabled"));
  assert.ok(!ui.queryByRole("textbox", { name: "channel.editJson" }));
  assert.deepEqual(JSON.parse(ui.getByRole("dialog").querySelector("pre").textContent), initial.upstreams[0]);
});

test("stale channel JSON cannot overwrite a newer panel edit and discarding just the JSON keeps that edit", async ctx => {
  const initial = sharedDeployments();
  const { ui, state } = await renderRoutingPage(ctx, initial, "/channels?edit=east&tab=advanced");
  const editor = () => ui.getByRole("textbox", { name: "channel.editJson" });
  fireEvent.change(editor(), { target: { value: JSON.stringify({ ...initial.upstreams[0], priority: 1 }) } });
  fireEvent.click(ui.getByRole("tab", { name: "ui.connection" }));
  fireEvent.change(ui.getByRole("spinbutton", { name: "field.priority" }), { target: { value: "2" } });
  fireEvent.click(ui.getByRole("tab", { name: "ui.advanced" }));
  fireEvent.click(ui.getByRole("button", { name: "ui.applyDraft" }));
  assert.ok(within(ui.getByRole("dialog")).getByText("channel.jsonStale"));
  assert.deepEqual(state.config, initial);
  fireEvent.click(ui.getByRole("button", { name: "channel.cancelJson" }));
  assert.equal(JSON.parse(editor().value).priority, 2);
  fireEvent.click(ui.getByRole("button", { name: "ui.applyDraft" }));
  await waitFor(() => assert.equal(state.config.upstreams[0].priority, 2));
});

test("exposed models show public IDs prominently and collapse all channel mappings until expanded", async ctx => {
  const initial = sharedDeployments();
  initial.models[0].displayName = "Friendly model";
  initial.models[0].bindingOverride = { ...initial.models[0].selectedBinding, routes: { "*": "responses" } };
  initial.models[1].bindingOverride = { ...initial.models[0].selectedBinding, routes: { "*": "messages" } };
  initial.upstreams[0].modelMappings[1].routes = { "*": "chat/completions" };
  initial.upstreams.push({ name: "West", channelId: "west", status: "disabled", modelMappings: [
    { sourceModelId: "dep-c", canonicalModelId: "gpt-5.5", enabled: false },
    { sourceModelId: "not-this-model", canonicalModelId: "gpt-4o", enabled: true }
  ] });
  const { ui, state } = await renderRoutingPage(ctx, initial, "/models");
  const table = ui.getByRole("table");
  assert.deepEqual(within(table).getAllByRole("columnheader").slice(1).map(cell => cell.textContent.trim()), [
    "ui.modelName", "ui.modelId", "field.status", "ui.currentChannel", "field.defaultRoute",
    "shell.page.clients", "Catalog", "changes.unsaved", "ui.actions"
  ]);
  assert.equal(ui.queryByRole("rowheader"), null, "default listing has no canonical group headings");
  const row = within(table).getAllByRole("row").find(row => within(row).queryByRole("button", { name: "Friendly model" }));
  assert.equal(within(row).getByText("solo").closest("code")?.className, "model-public-id");
  assert.ok(within(row).getByText("responses"), "binding-scoped wildcard override is shown");
  const shared = within(table).getAllByRole("row").find(row => within(row).queryByRole("button", { name: "shared-1" }));
  assert.ok(within(shared).getByText("chat/completions"), "an override for an old binding does not mask the selected mapping's route");
  const toggle = within(row).getByRole("button", { name: "ui.expandDetails" });
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(ui.queryByRole("table", { name: "ui.modelChannelMappings" }), null);
  fireEvent.click(toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  const detail = ui.getByRole("table", { name: "ui.modelChannelMappings" });
  const mappings = within(detail).getAllByRole("row").slice(1);
  assert.equal(mappings.length, 3, "all matching deployments, including disabled ones, are shown");
  assert.deepEqual(mappings.map(row => within(row).getAllByRole("cell")[1].textContent), ["dep-a", "dep-b", "dep-c"]);
  assert.ok(within(mappings[0]).getByText("ui.currentBinding"));
  assert.equal(within(mappings[1]).queryByText("ui.currentBinding"), null);
  assert.equal(within(mappings[2]).getAllByText("option.disabled").length, 2, "mapping and channel status stay distinct");
  assert.equal(within(mappings[2]).getByRole("link", { name: "West" }).getAttribute("href"), "/channels?edit=west&tab=mappings");
  assert.deepEqual(state.config, initial, "expansion is read-only");

  fireEvent.click(toggle);
  assert.equal(ui.queryByRole("table", { name: "ui.modelChannelMappings" }), null);
  fireEvent.click(within(row).getByRole("checkbox"));
  fireEvent.click(ui.getByRole("button", { name: "ui.disable" }));
  assert.equal(state.config.models[0].status, "disabled");
  assert.equal(state.config.models[1].status, undefined, "detail rows never enter bulk selection");
});

test("legacy model details use Catalog evidence and retain the current binding when Catalog is unavailable", async ctx => {
  const initial = { upstreams: [{ name: "Legacy-East" }, { name: "Legacy-West" }], models: [
    { id: "public-a", upstream: "Legacy-East", targetModel: "a", routes: { "*": "chat/completions" } },
    { id: "public-b", upstream: "Legacy-West", targetModel: "b" },
    { id: "alias-b", upstream: "Legacy-West", targetModel: "b" }
  ] };
  const capabilityView = { models: initial.models.map(model => ({ modelId: model.id, canonicalModelId: "gpt-5.5" })) };
  for (const view of [capabilityView, null]) {
    const { ui } = await renderRoutingPage(ctx, initial, "/models", { capabilityView: view });
    const row = ui.getAllByRole("row").find(row => within(row).queryByRole("button", { name: "public-a" }));
    assert.ok(within(row).getByText("chat/completions"));
    fireEvent.click(within(row).getByRole("button", { name: "ui.expandDetails" }));
    const detail = ui.getByRole("table", { name: "ui.modelChannelMappings" });
    const mappings = within(detail).getAllByRole("row").slice(1);
    assert.equal(mappings.length, view ? 2 : 1, "shared legacy deployments deduplicate; no guessed cross-channel match");
    assert.ok(within(mappings[0]).getByText("ui.currentBinding"));
    assert.equal(within(mappings[0]).getByRole("link", { name: "Legacy-East" }).getAttribute("href"), "/channels?edit=Legacy-East&tab=mappings");
    ui.unmount();
  }
});

test("a channel warning link applies the channel draft before opening the model whose binding broke", async ctx => {
  const initial = sharedDeployments();
  const { ui, state } = await renderRoutingPage(ctx, initial, "/channels?edit=east&tab=mappings");
  fireEvent.click(ui.getByRole("checkbox", { name: "channel.enabled 1" }));
  assert.deepEqual(state.config, initial, "the edit stays in the channel sheet until applied");
  const warning = ui.getByText("channel.bindingUnresolved").closest("[role=alert]");
  fireEvent.click(within(warning).getByRole("button", { name: "solo" }));
  await waitFor(() => assert.equal(state.location, "/models?edit=solo&tab=basic"));
  assert.equal(state.config.upstreams[0].modelMappings[0].enabled, false);
  assert.deepEqual(state.config.models, initial.models);
});

test("unpublishing retains deployments unless explicitly pruned, protects shared rows and restricts emptied keys", async ctx => {
  const initial = sharedDeployments();
  const { ui, state } = await renderRoutingPage(ctx, initial, "/models?group=public");
  const remove = (id, prune = false) => {
    const row = ui.getAllByRole("row").find(candidate => within(candidate).queryByRole("button", { name: id }));
    fireEvent.click(within(row).getByRole("button", { name: "publish.unpublish" }));
    const dialog = within(ui.getByRole("dialog"));
    const checkbox = dialog.queryByRole("checkbox");
    if (id === "shared-1") assert.equal(checkbox, null);
    else assert.equal(checkbox.checked, false);
    if (prune) fireEvent.click(checkbox);
    const apply = dialog.getByRole("button", { name: "ui.applyDraft" });
    if (prune || id === "solo") {
      assert.ok(apply.disabled);
      fireEvent.change(dialog.getByRole("textbox"), { target: { value: id } });
    }
    fireEvent.click(apply);
  };
  remove("solo");
  assert.deepEqual(state.config.models.map(model => model.id), ["shared-1", "shared-2"]);
  assert.deepEqual(state.config.upstreams, initial.upstreams);
  assert.deepEqual(state.config.apiKeys, [{ id: "legacy", modelAccessMode: "selected", allowedModels: [] }]);
  remove("shared-1");
  assert.deepEqual(state.config.models.map(model => model.id), ["shared-2"]);
  assert.deepEqual(state.config.upstreams, initial.upstreams);
  remove("shared-2", true);
  assert.deepEqual(state.config.upstreams[0].modelMappings.map(row => row.sourceModelId), ["dep-a"]);
});
