import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import toast from "react-hot-toast";
import RoutingTab from "../../components/RoutingTab.jsx";
import { ExposurePicker, channelCandidates, deleteModels, modelReferences } from "../../components/ChannelModels.jsx";
import DataTable from "../../components/ui/DataTable.jsx";
import Sheet from "../../components/ui/Sheet.jsx";
import { useConfigDraft } from "../../lib/config-draft.jsx";
import { cloneJson, ensureUniqueName, newChannelId } from "../../utils.js";
import { Field, Modal } from "../../components/ui.jsx";
import { channelProviders, channelProviderLabel, createChannel, parseChannelJson, renameChannel } from "./providers.js";
import { fetchHarnessEligibility } from "../../api.js";
import { useCopilotEvidence } from "./use-copilot-evidence.js";
import RoutePolicyEditor from "./RoutePolicyEditor.jsx";
import ModelChannelDetails from "./ModelChannelDetails.jsx";
import { effectiveChannelModel } from "../../../../src/channel-bindings.js";

export default function RoutingPage(props) {
  const { config, loadedConfig, updateConfig, view, t, pricingLibrary = [] } = props;
  const { entityDrafts, setEntityDrafts } = useConfigDraft();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const [masked, setMasked] = useState(true);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState(null);
  const [creating, setCreating] = useState(false);
  const [newProvider, setNewProvider] = useState("azure-openai");
  const channels = view !== "models";
  const type = channels ? "upstreams" : "models";
  const identity = item => channels ? item.channelId || item.name : item.id;
  const edit = params.get("edit");
  const cacheKey = `${type}:${edit}`;
  const cached = entityDrafts[cacheKey];
  const snapshot = cached?.value || config;
  const discovery = useCopilotEvidence(snapshot.upstreams || [], !channels);
  useEffect(() => {
    setPreview(null);
    if (!cached) return;
    const controller = new AbortController();
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const result = await fetchHarnessEligibility(snapshot, { signal: controller.signal });
        if (!cancelled) setPreview({ config: snapshot, value: result.capabilities?.preview });
      } catch (error) {
        if (!cancelled) setError(error.message);
      }
    }, 180);
    return () => { cancelled = true; controller.abort(); clearTimeout(timer); };
  }, [snapshot, Boolean(cached)]);
  const selectedIndex = cached?.index ?? (config[type] || []).findIndex(item => identity(item) === edit);
  const item = snapshot[type]?.[selectedIndex];
  const jsonEnabled = config.admin?.features?.enableLegacyJsonEditor !== false;
  const channelJson = cached?.channelJson;
  const pendingMappings = Object.keys(cached?.mappingDrafts || {}).length > 0;
  const tabs = channels ? ["connection", "mappings", "routes", "policy", "advanced"] : ["basic", "routes", "policy", "advanced"];
  const tab = tabs.includes(params.get("tab")) ? params.get("tab") : tabs[0];
  const q = params.get("q") || "";
  const status = params.get("status") || "";
  const provider = params.get("provider") || "";
  const query = values => setParams(current => {
    const next = new URLSearchParams(current);
    for (const [key, value] of Object.entries(values)) value ? next.set(key, value) : next.delete(key);
    return next;
  });
  const update = mutator => {
    setEntityDrafts(prev => {
      const current = prev[cacheKey];
      const value = cloneJson(current?.value || config); mutator(value);
      return { ...prev, [cacheKey]: { ...current, base: current?.base || config, value, index: selectedIndex } };
    });
  };
  const setChannelJson = text => {
    setError("");
    setEntityDrafts(prev => {
      const current = prev[cacheKey] || { base: config, value: snapshot, index: selectedIndex };
      if (text == null && current.base === current.value && !Object.keys(current.mappingDrafts || {}).length) {
        const next = { ...prev }; delete next[cacheKey]; return next;
      }
      return { ...prev, [cacheKey]: { ...current, channelJson: text == null ? null : { text, base: current.channelJson?.base || item } } };
    });
  };
  const clear = () => setEntityDrafts(prev => {
    const next = { ...prev }; delete next[cacheKey]; return next;
  });
  const applyDraft = () => {
    if (pendingMappings) { setError(t("channel.pendingJson")); return false; }
    if (cached && JSON.stringify(cached.base) !== JSON.stringify(config)) { setError(t("ui.entityConflict")); return false; }
    let candidate = snapshot;
    if (channelJson) {
      if (!jsonEnabled || tab !== "advanced") { setError(t("channel.jsonPending")); return false; }
      if (JSON.stringify(channelJson.base) !== JSON.stringify(item)) { setError(t("channel.jsonStale")); return false; }
      let channel;
      try {
        const ids = new Set([...pricingLibrary.map(card => card.id), ...(props.capabilityView?.models || []).map(model => model.canonicalModelId)]);
        channel = parseChannelJson(channelJson.text, item, ids, t);
      } catch (failure) { setError(failure.message); return false; }
      candidate = cloneJson(snapshot);
      renameChannel(candidate, selectedIndex, channel.name);
      candidate.upstreams[selectedIndex] = channel;
    }
    const identityField = channels ? "name" : "id";
    const id = candidate[type][selectedIndex][identityField];
    if (typeof id !== "string" || !id.trim() || candidate[type].some((other, index) =>
      index !== selectedIndex && other[identityField]?.trim() === id.trim())) {
      setError(t("ui.identityRequired"));
      return false;
    }
    if (cached) updateConfig(next => {
      for (const key of new Set([...Object.keys(cached.base), ...Object.keys(candidate)])) {
        if (JSON.stringify(cached.base[key]) !== JSON.stringify(candidate[key])) {
          if (Object.hasOwn(candidate, key)) next[key] = cloneJson(candidate[key]);
          else delete next[key];
        }
      }
    });
    clear();
    setError("");
    toast(t("ui.appliedToDraft"));
    return true;
  };
  const apply = () => { if (applyDraft()) query({ edit: "", tab: "" }); };
  // The model editor reads the global draft, so channel edits are applied before the model opens.
  const openModel = modelId => {
    if (cached && !applyDraft()) return;
    navigate(`/models?edit=${encodeURIComponent(modelId)}&tab=basic`);
  };
  const open = (item, section = channels ? "connection" : "basic") => { setError(""); query({ edit: identity(item), tab: section }); };
  const boundModels = channel => (config.models || []).filter(model => model.upstream === channel.name
    || (channel.channelId && model.selectedBinding?.channelId === channel.channelId));
  const currentChannel = model => model.selectedBinding
    ? config.upstreams?.find(up => up.channelId === model.selectedBinding.channelId)?.name || model.selectedBinding.channelId
    : model.upstream || "—";
  const defaultRoute = model => {
    if (!model.selectedBinding) return model.routes?.["*"] || "—";
    const up = config.upstreams?.find(up => up.channelId === model.selectedBinding.channelId);
    const row = up?.modelMappings?.find(row => row?.sourceModelId === model.selectedBinding.sourceModelId && row.canonicalModelId === model.canonicalModelId);
    return row ? effectiveChannelModel(model, up, row).routes?.["*"] || "—" : "—";
  };
  const rows = (config[type] || []).filter(item => (!status || (item.status || "active") === status)
    && (!channels || !provider || (item.provider || "azure-openai") === provider)
    && [identity(item), item.displayName, item.name, item.provider, item.canonicalModelId].some(value => String(value || "").toLowerCase().includes(q.toLowerCase())));
  const references = row => channels
    ? boundModels(row).map(model => model.id)
    : modelReferences(config, row);
  const setStatus = (rows, status) => updateConfig(next => {
    const ids = new Set(rows.map(identity));
    next[type].forEach(item => { if (ids.has(identity(item))) item.status = status; });
  });
  const updateExposure = mutate => {
    const next = cloneJson(config);
    mutate(next);
    const removed = (config.models || []).filter(model => !next.models.some(candidate => candidate.id === model.id));
    const affected = removed.flatMap(model => references(model).map(reference => `${model.id}: ${reference}`));
    if (affected.length) { setError(`${t("ui.references")}: ${affected.join(", ")}`); return; }
    updateConfig(draft => { draft.models = next.models; });
  };
  const columns = [
    { id: "name", header: t(channels ? "field.name" : "ui.modelName"), accessorFn: item => channels ? item.name : item.displayName || item.id,
      cell: ({ row, getValue }) => <button className="table-link" onClick={() => open(row.original)}>{getValue()}</button> },
    { id: "type", header: t(channels ? "field.provider" : "ui.modelId"), accessorFn: item => channels ? channelProviderLabel(item.provider || "azure-openai") : item.id,
      ...(!channels ? { cell: ({ getValue }) => <code className="model-public-id">{getValue()}</code> } : {}) },
    { accessorKey: "status", header: t("field.status"), cell: ({ row }) => <button className="ghost row-status" onClick={() => setStatus([row.original], row.original.status === "disabled" ? "active" : "disabled")}>{t(`option.${row.original.status || "active"}`)}</button> },
    { id: "binding", header: t(channels ? "field.baseUrl" : "ui.currentChannel"), accessorFn: item => channels ? masked ? "••••" : item.baseUrl : currentChannel(item) },
    { id: "metadata", header: t(channels ? "channel.mappings" : "field.defaultRoute"), accessorFn: item => channels
      ? item.channelId ? `${item.modelMappings?.filter(mapping => mapping.enabled).length || 0} / ${item.modelMappings?.length || 0}`
        : t("ui.legacyModelCount", "{count} legacy models", { count: boundModels(item).length }) : defaultRoute(item),
      ...(channels ? { cell: ({ row, getValue }) => <button className="table-link" onClick={() => open(row.original, "mappings")}>{getValue()}</button> } : {}) },
    ...(channels ? [{ id: "auth", header: t("field.upstreamAuthMode"), accessorFn: item => item.provider === "github-copilot" ? "GitHub Copilot" : item.auth?.mode || t("option.inheritAuth") }] : []),
    ...(!channels ? [
      { id: "clients", header: t("shell.page.clients"), accessorFn: item => Object.entries(item.clientCompatibility || {}).filter(([, enabled]) => enabled).map(([client]) => client).join(", ") || "—" },
      { id: "catalog", header: "Catalog", accessorFn: item => {
        const descriptor = props.capabilityView?.models?.find(model => model.modelId === item.id);
        return descriptor ? t(descriptor.canonicalModelId ? "ui.catalogMatched" : "ui.catalogMissing") : t("ui.unknown");
      } }
    ] : []),
    { id: "draft", header: t("changes.unsaved"), cell: ({ row }) => JSON.stringify(row.original) !== JSON.stringify(loadedConfig?.[type]?.find(item => identity(item) === identity(row.original))) ? <span className="status-pill status-dirty">{t("changes.unsaved")}</span> : "—" },
    { id: "actions", header: t("ui.actions"), cell: ({ row }) => <div className="row-actions">
      <button className="ghost" onClick={() => open(row.original)}>{t("ui.edit")}</button>
      {channels ? <button className="ghost" onClick={() => open(row.original, "mappings")}>{t("ui.mappings")}</button> : <Link to="/diagnostics">{t("shell.page.diagnostics")}</Link>}
      <button className="ghost danger" onClick={() => {
        const refs = references(row.original);
        if (channels && refs.length) { setError(`${t("ui.references")}: ${refs.join(", ")}`); return; }
        const name = channels ? row.original.name : row.original.id;
        const message = channels ? t("ui.deleteConfirm", "Delete {name}?", { name })
          : t(refs.length ? "ui.deleteModelConfirmRefs" : "ui.deleteModelConfirm", undefined, { name, references: refs.join(", ") });
        if (window.prompt(message) !== name) return;
        updateConfig(next => {
          if (channels) next[type] = next[type].filter(item => identity(item) !== identity(row.original));
          else deleteModels(next, new Set([row.original.id]), { pruneMappings: true });
        });
      }}>{t("entity.delete")}</button>
    </div> }
  ];
  const addChannel = provider => {
    const value = cloneJson(config);
    const channelId = newChannelId();
    const name = ensureUniqueName("channel", (config.upstreams || []).map(item => item.name));
    value.upstreams ||= [];
    const index = value.upstreams.length;
    const item = createChannel(provider, channelId, name);
    value.upstreams.push(item);
    setEntityDrafts(prev => ({ ...prev, [`upstreams:${channelId}`]: { base: config, value, index } }));
    setCreating(false);
    open(item);
  };
  return <section className="routing-page">
    <div className="table-toolbar">
      <input type="search" aria-label={t("ui.search")} placeholder={t("ui.search")} value={q} onChange={event => query({ q: event.target.value })} />
      <select aria-label={t("field.status")} value={status} onChange={event => query({ status: event.target.value })}><option value="">{t("ui.allStatuses")}</option>{["active", "disabled"].map(value => <option key={value} value={value}>{t(`option.${value}`)}</option>)}</select>
      {channels ? <>
        <select aria-label={t("field.provider")} value={provider} onChange={event => query({ provider: event.target.value })}>
          <option value="">{t("ui.allProviders")}</option>
          {[...new Set((config.upstreams || []).map(item => item.provider || "azure-openai"))].sort().map(value => <option key={value} value={value}>{channelProviderLabel(value)}</option>)}
        </select>
        <label className="inline"><input type="checkbox" checked={masked} onChange={event => setMasked(event.target.checked)} />{t("ui.mask")}</label>
        <button onClick={() => { setNewProvider("azure-openai"); setCreating(true); }}>{t("routing.addUpstream")}</button>
      </> : <>
        <button onClick={props.addModel}>{t("routing.addModel")}</button><button className="ghost" onClick={props.addBlankModel}>{t("routing.addBlankModel")}</button>
      </>}
    </div>
    {error ? <p role="alert">{error}</p> : null}
    {discovery.error ? <p role="alert">{discovery.error}</p> : null}
    {!channels ? <details className="exposure-picker"><summary>{t("ui.exposureBatch")}</summary>
      <ExposurePicker groups={channelCandidates(config.upstreams || [], pricingLibrary, discovery.evidence)} models={config.models || []} search={q} updateConfig={updateExposure} t={t} />
    </details> : null}
    <DataTable rows={rows} columns={columns} getRowId={identity} label={t(`shell.page.${view}`)} t={t} onBulkStatus={setStatus}
      renderDetails={channels ? undefined : model => <ModelChannelDetails model={model} config={config} capabilityView={props.capabilityView} t={t} />} />
    {edit && !item ? <p role="alert">{t("ui.entityMissing")}</p> : null}
    <Modal isOpen={creating} title={t("routing.addUpstream")} onClose={() => setCreating(false)}
      onConfirm={() => addChannel(newProvider)} confirmLabel={t("ui.configureChannel")} cancelLabel={t("common.cancel")} closeLabel={t("common.close")}>
      <Field label={t("field.provider")}><select value={newProvider} onChange={event => setNewProvider(event.target.value)}>
        {channelProviders.map(provider => <option key={provider.value} value={provider.value}>{provider.label}</option>)}
      </select></Field>
      <p className="muted">{t(newProvider === "github-copilot" ? "ui.copilotSetupHint" : newProvider === "azure-speech" ? "ui.azureSpeechSetupHint" : "ui.channelSetupHint")}</p>
    </Modal>
    <Sheet open={Boolean(edit && item)} title={item?.name || item?.id || ""} t={t} onApply={apply}
      onClose={() => { if (cached && !window.confirm(t("ui.closeRetain"))) return; query({ edit: "", tab: "" }); if (cached) toast(t("ui.retained")); }}
      onCancel={() => { if (!cached || window.confirm(t("ui.cancelDraft"))) { clear(); query({ edit: "", tab: "" }); } }}>
      {error ? <p role="alert">{error}</p> : null}
      <p className="wide-screen-note">{t("ui.wideScreen")}</p>
      <p className="editor-note">{t("ui.channelDraftHint")}</p>
      {!channels ? <p><Link to="/clients">{t("shell.page.clients")}</Link>
        {(config.apiKeys || []).filter(key => key.allowedModels?.includes(item?.id)).map(key => <Link className="reference-link" key={key.id} to={`/keys?edit=${encodeURIComponent(key.id)}`}>Key: {key.id}</Link>)}
      </p> : null}
      <div className="section-tabs" role="tablist" aria-label={t("ui.edit")}>{tabs.map(value => <button key={value} role="tab" aria-selected={tab === value} className="ghost" onClick={() => query({ tab: value })}>{t(`ui.${value}`)}</button>)}</div>
      {channels && item && tab === "mappings" ? <section className="channel-model-guide">
        <p>{t("ui.mappingWorkflow")}</p>
        {boundModels(item).length ? <div className="channel-model-links">
          <span>{t("shell.page.models")}:</span>
          {boundModels(item).map(model => <button type="button" key={model.id} className="table-link" onClick={() => openModel(model.id)}>{model.id}</button>)}
        </div> : null}
        <Link to="/models">{t("ui.manageExposure")}</Link>
      </section> : null}
      {tab === "advanced" && item ? channels && jsonEnabled ? <>
        <Field label={t("channel.editJson")} hint={t(pendingMappings ? "channel.pendingJson" : "channel.editJsonHint")}>
          <textarea aria-label={t("channel.editJson")} className="json-editor" spellCheck={false} rows={20} disabled={pendingMappings}
            value={channelJson?.text ?? JSON.stringify(item, null, 2)} onChange={event => setChannelJson(event.target.value)} />
        </Field>
        {channelJson && <button type="button" className="ghost" onClick={() => setChannelJson(null)}>{t("channel.cancelJson")}</button>}
      </> : <>{channels && <p>{t("advanced.disabled")}</p>}<pre>{JSON.stringify(item, null, 2)}</pre></> : null}
      {item && ["routes", "policy"].includes(tab) ? <RoutePolicyEditor item={item} channels={channels} tab={tab} t={t}
        update={mutate => update(next => mutate(next[type][selectedIndex]))} /> : null}
      <div hidden={!["connection", "mappings", "basic"].includes(tab)}>
      {item ? <RoutingTab {...props} config={snapshot} updateConfig={update}
        evidence={channels ? undefined : discovery.evidence} onOpenModel={channels ? openModel : undefined}
        editor={{ type, index: selectedIndex, section: tab }} capabilityView={cached ? preview?.config === snapshot ? preview.value : null : props.capabilityView}
        capabilityPreview={Boolean(cached) || props.capabilityPreview}
        mappingDrafts={cached?.mappingDrafts || {}} setMappingDrafts={updater => setEntityDrafts(prev => {
          const current = prev[cacheKey] || { base: config, value: cloneJson(config), index: selectedIndex };
          const mappingDrafts = typeof updater === "function" ? updater(current.mappingDrafts || {}) : updater;
          return { ...prev, [cacheKey]: { ...current, mappingDrafts } };
        })} /> : null}
      </div>
    </Sheet>
  </section>;
}
