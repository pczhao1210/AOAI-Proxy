import { Fragment, useId, useState } from "react";
import { deploymentFields, hasHarnessRouteConfirmation, sameBinding, unresolvedBindings, validateMappingRows } from "../../../src/channel-bindings.js";
import { Field } from "./ui.jsx";
import { newChannelId, parseList } from "../utils.js";
import { copilotIdentity, isCopilotChannel, matchesDiscoveredRoutes } from "../copilot.js";
import OpenAIChannelDiscovery, { canDiscoverOpenAIChannel } from "./OpenAIChannelDiscovery.jsx";

export function migrateChannel(config, index, channelId, capabilityView) {
  const up = config.upstreams[index];
  const mappings = new Map();
  for (const model of config.models.filter(m => !m.selectedBinding && m.upstream === up.name)) {
    const sourceModelId = model.targetModel || model.id;
    const canonicalModelId = capabilityView?.models.find(entry => entry.modelId === model.id)?.canonicalModelId;
    if (!canonicalModelId || (mappings.has(sourceModelId) && mappings.get(sourceModelId).canonicalModelId !== canonicalModelId)) {
      throw new Error(`${model.id}: ${sourceModelId}`);
    }
    mappings.set(sourceModelId, { sourceModelId, canonicalModelId, enabled: true });
    const ref = { channelId, sourceModelId };
    const override = {};
    for (const field of [...deploymentFields, "pricingRef"]) {
      const value = model[field];
      if (field === "pricingRef" ? value !== canonicalModelId : value && Object.keys(value).length) {
        if (value !== undefined) override[field] = value;
      }
      delete model[field];
    }
    if (Object.keys(override).length) model.bindingOverride = { ...ref, ...override };
    delete model.targetModel;
    delete model.upstream;
    Object.assign(model, { canonicalModelId, selectedBinding: ref });
    if (hasHarnessRouteConfirmation(model)) model.confirmedRouteBinding = ref;
  }
  Object.assign(up, { channelId, modelMappings: [...mappings.values()] });
}

export function modelReferences(config, model) {
  return [
    ...(config.apiKeys || []).filter(key => key.allowedModels?.includes(model.id)).map(key => `Key: ${key.id}`),
    ...Object.entries(model.clientCompatibility || {}).filter(([, value]) => value).map(([client]) => client),
    ...(config.media?.generation?.defaultModel === model.id ? ["media.generation.defaultModel"] : [])
  ];
}

// Removes public models with their Key, Harness and default-model references. A Key list emptied here
// stays restricted ("selected"), because an empty legacy list would otherwise allow every model.
export function deleteModels(config, ids, { pruneMappings = false } = {}) {
  if (!ids.size) return;
  const removed = (config.models || []).filter(model => ids.has(model.id));
  config.models = (config.models || []).filter(model => !ids.has(model.id));
  for (const key of config.apiKeys || []) {
    if (!key.allowedModels?.some(id => ids.has(id))) continue;
    key.modelAccessMode = "selected";
    key.allowedModels = key.allowedModels.filter(id => !ids.has(id));
  }
  if (ids.has(config.media?.generation?.defaultModel)) config.media.generation.defaultModel = "";
  if (!pruneMappings) return;
  for (const { selectedBinding: ref } of removed) {
    if (!ref || config.models.some(model => sameBinding(model.selectedBinding, ref))) continue;
    const up = (config.upstreams || []).find(item => item.channelId === ref.channelId);
    if (Array.isArray(up?.modelMappings)) up.modelMappings = up.modelMappings.filter(row => row?.sourceModelId !== ref.sourceModelId);
  }
}

export function modelsBoundTo(models, channelId, sources) {
  return models.filter(model => model.selectedBinding?.channelId === channelId && sources.includes(model.selectedBinding.sourceModelId));
}

export function confirmModelDeletion(config, models, t) {
  if (!models.length) return true;
  const references = models.flatMap(model => modelReferences(config, model).map(reference => `${model.id}: ${reference}`));
  return window.confirm(t(references.length ? "channel.deleteCascadeRefs" : "channel.deleteCascade", undefined, {
    models: models.map(model => model.id).join(", "), references: references.join(", ")
  }));
}

export function UnresolvedBindings({ models, channelId, rows, onOpenModel, t }) {
  const unresolved = unresolvedBindings(models, channelId, rows);
  if (!unresolved.length) return null;
  return <div role="alert" className="binding-warning">
    <p><span>{t("channel.bindingUnresolved")}</span>{" "}
      {unresolved.map((model, i) => <Fragment key={model.id}>{i ? ", " : null}{onOpenModel
        ? <button type="button" className="table-link" onClick={() => onOpenModel(model.id)}>{model.id}</button>
        : <code>{model.id}</code>}</Fragment>)}</p>
    <p className="muted">{t(onOpenModel ? "channel.bindingUnresolvedLinkHint" : "channel.bindingUnresolvedHint")}</p>
  </div>;
}

function ChannelModelList({ up, definitions, commitRows, blocked, t }) {
  const optionsId = useId();
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const rows = up.modelMappings;
  const catalogIds = new Set(definitions.map(card => card.id));
  const activeIds = [...new Set(rows.filter(row => row.enabled).map(row => row.canonicalModelId))];
  const change = (mutate, removedSources) => {
    const next = structuredClone(rows);
    try {
      mutate(next);
      validateMappingRows(next, "modelMappings", catalogIds);
    } catch (failure) {
      setError(failure.message);
      return false;
    }
    setError("");
    return commitRows(next, removedSources);
  };
  return <section className="channel-model-list" aria-label={t("channel.modelIds")}>
    <h3>{t("channel.modelIds")}</h3>
    <p className="muted">{t("channel.modelIdsHint")}</p>
    <div className="multi-chips">{activeIds.length ? activeIds.map(id => <span className="multi-chip" key={id}>
      {id}<button type="button" aria-label={`${t("entity.delete")} ${id}`} disabled={blocked}
        onClick={() => change(next => {
          next.forEach(row => { if (row.canonicalModelId === id) row.enabled = false; });
        }, rows.filter(row => row.canonicalModelId === id).map(row => row.sourceModelId))}>×</button>
    </span>) : <span className="muted">{t("channel.noModelIds")}</span>}</div>
    <div className="table-toolbar">
      <input list={optionsId} aria-label={t("channel.modelIds")} value={text} disabled={blocked}
        placeholder={t("channel.modelIdsPlaceholder")} onChange={event => setText(event.target.value)} />
      <datalist id={optionsId}>{definitions.map(card => <option key={card.id} value={card.id} />)}</datalist>
      <button type="button" disabled={blocked || !parseList(text).length} onClick={() => {
        if (change(next => {
          const ids = [...new Set(parseList(text))];
          const unknown = ids.filter(id => !catalogIds.has(id));
          if (unknown.length) throw new Error(`${t("channel.unknownModelIds")}: ${unknown.join(", ")}`);
          for (const id of ids) {
            const matches = next.filter(row => row.canonicalModelId === id);
            if (matches.length) matches.forEach(row => { row.enabled = true; });
            else next.push({ sourceModelId: id, canonicalModelId: id, enabled: true });
          }
        })) setText("");
      }}>{t("channel.addModels")}</button>
      <button type="button" className="ghost" disabled={blocked || !rows.some(row => !row.enabled)} onClick={() => change(next => {
        next.forEach(row => { row.enabled = true; });
      })}>{t("channel.addMappedModels")}</button>
    </div>
    {error ? <p role="alert">{error}</p> : null}
  </section>;
}

export function MappingEditor({ up, saved, index, config, capabilityView, definitions, updateConfig, drafts, setDrafts, onOpenModel, t }) {
  const [migrationError, setMigrationError] = useState("");
  const [migrationId] = useState(newChannelId);
  const optionsId = useId();
  const id = up.channelId;
  const draft = Object.hasOwn(drafts, id) ? drafts[id] : null;
  const rows = up.modelMappings || [];
  const models = config.models || [];
  const tableEditable = Array.isArray(rows) && rows.every(row => row && typeof row === "object" && !Array.isArray(row));
  const ids = new Set(definitions.map(card => card.id));
  // Deleting rows also deletes the public models bound to them; other edits apply and flag broken bindings.
  const commitRows = (next, removedSources = []) => {
    const doomed = modelsBoundTo(models, id, removedSources);
    if (!confirmModelDeletion(config, doomed, t)) return false;
    updateConfig(draftConfig => {
      draftConfig.upstreams[index].modelMappings = next;
      deleteModels(draftConfig, new Set(doomed.map(model => model.id)));
    });
    return true;
  };
  const writeRows = change => {
    const next = structuredClone(rows);
    change(next);
    commitRows(next);
  };
  const deleteRow = i => {
    const next = rows.filter((_, position) => position !== i);
    const source = rows[i].sourceModelId;
    commitRows(next, next.some(row => row.sourceModelId === source) ? [] : [source]);
  };
  const clearDraft = () => setDrafts(previous => {
    const next = { ...previous };
    delete next[id];
    return next;
  });
  let migrated;
  let migrationIssue = "";
  if (!id && (capabilityView || !config.models?.some(model => model.upstream === up.name))) {
    try {
      const candidate = structuredClone(config);
      migrateChannel(candidate, index, migrationId, capabilityView);
      validateMappingRows(candidate.upstreams[index].modelMappings, "modelMappings", ids);
      migrated = candidate;
    } catch (error) {
      migrationIssue = error.message;
    }
    if (migrated) return <>
      <p className="muted">{t("channel.legacyEditHint")}</p>
      <MappingEditor up={migrated.upstreams[index]} index={index} config={migrated} capabilityView={capabilityView}
        definitions={definitions} drafts={drafts} setDrafts={setDrafts} onOpenModel={onOpenModel} t={t}
        updateConfig={mutate => {
          const next = structuredClone(migrated);
          mutate(next);
          updateConfig(draft => {
            draft.models = next.models;
            draft.upstreams[index] = next.upstreams[index];
            for (const key of ["apiKeys", "media"]) {
              if (JSON.stringify(next[key]) !== JSON.stringify(migrated[key])) draft[key] = next[key];
            }
          });
        }} />
    </>;
  }
  if (!id) return <div className="mapping-migration">
    <p>{t("ui.legacyMappingHint")}</p>
    {migrationIssue ? <p role="alert">{t("channel.migrateFailed")}: {migrationIssue}</p> : null}
    <div className="table-scroll"><table className="mapping-table">
      <thead><tr><th>{t("routing.field.proxyModelId")}</th><th>{t("channel.source")}</th><th>{t("channel.canonical")}</th></tr></thead>
      <tbody>{(config.models || []).filter(model => model.upstream === up.name).map(model => <tr key={model.id}>
        <td>{model.id}</td><td><code>{model.targetModel || model.id}</code></td>
        <td>{capabilityView?.models?.find(entry => entry.modelId === model.id)?.canonicalModelId || t("ui.unknown")}</td>
      </tr>)}</tbody>
    </table></div>
    <button type="button" className="ghost" disabled={!capabilityView && config.models?.some(m => m.upstream === up.name)}
      onClick={() => {
        const next = structuredClone(config);
        try {
          migrateChannel(next, index, newChannelId(), capabilityView);
          validateMappingRows(next.upstreams[index].modelMappings, "modelMappings", ids);
        } catch (error) {
          setMigrationError(`${t("channel.migrateFailed")}: ${error.message}`);
          return;
        }
        updateConfig(d => { d.models = next.models; d.upstreams[index] = next.upstreams[index]; });
      }}>{t("channel.migrate")}</button>
    {migrationError && <p role="alert">{migrationError}</p>}
  </div>;
  let issue = "";
  let parsed;
  try {
    parsed = draft ? JSON.parse(draft.text) : rows;
    validateMappingRows(parsed, "modelMappings", ids);
    if (draft && draft.base !== JSON.stringify(rows)) issue = t("channel.stale");
  } catch (error) { issue = error.message; }
  return <div>
    {tableEditable ? <ChannelModelList up={up} definitions={definitions} blocked={Boolean(draft)} commitRows={commitRows} t={t} /> : null}
    <fieldset className="mapping-editor"><legend>{t("channel.mappings")}</legend>
    <p>{t("channel.mappingDirection")} <code>{id}</code></p>
    <UnresolvedBindings models={models} channelId={id} rows={rows} onOpenModel={onOpenModel} t={t} />
    <datalist id={optionsId}>{definitions.map(card => <option key={card.id} value={card.id} />)}</datalist>
    {draft ? <>
      <Field label={t("channel.json")}><textarea rows={9} value={draft.text} onChange={event => {
        const text = event.target.value;
        setDrafts(previous => ({ ...previous, [id]: { ...draft, text } }));
      }} /></Field>
      <button type="button" disabled={!!issue} onClick={() => {
        updateConfig(next => { next.upstreams[index].modelMappings = parsed; });
        clearDraft();
      }}>{t("channel.useJson")}</button>
      <button type="button" className="ghost" onClick={clearDraft}>{t("channel.cancelJson")}</button>
    </> : <>
      {tableEditable && canDiscoverOpenAIChannel(up, saved) &&
        <OpenAIChannelDiscovery up={up} saved={saved} definitions={definitions} updateConfig={updateConfig} t={t} />}
      {tableEditable && rows.length > 0 ? <div className="table-scroll"><table className="mapping-table">
        <thead><tr><th>{t("channel.source")}</th><th>{t("channel.canonical")}</th><th>{t("channel.enabled")}</th><th>{t("ui.actions")}</th></tr></thead>
        <tbody>{rows.map((row, i) => <tr key={i}>
        <td><input list={optionsId} aria-label={`${t("channel.source")} ${i + 1}`} value={row.sourceModelId} onChange={e => {
          const value = e.target.value;
          writeRows(list => { list[i].sourceModelId = value; });
        }} /></td>
        <td><input list={optionsId} aria-label={`${t("channel.canonical")} ${i + 1}`} value={row.canonicalModelId} onChange={e => {
          const value = e.target.value;
          writeRows(list => { list[i].canonicalModelId = value; });
        }} /></td>
        <td><input aria-label={`${t("channel.enabled")} ${i + 1}`} type="checkbox" checked={row.enabled} onChange={e => {
          const checked = e.target.checked;
          writeRows(list => { list[i].enabled = checked; });
        }} /></td>
        <td><button type="button" className="ghost danger" onClick={() => deleteRow(i)}>{t("entity.delete", "Delete")}</button></td>
      </tr>)}</tbody></table></div> : tableEditable ? <p className="empty-state">{t("ui.noMappings")}</p> : null}
      <div className="toolbar-cluster">
        <button type="button" disabled={!tableEditable} onClick={() => writeRows(list => list.push({ sourceModelId: "", canonicalModelId: "", enabled: false }))}>{t("channel.addRow")}</button>
        {tableEditable && rows.length > 0 && <button type="button" className="ghost" onClick={() => {
          const enabled = !rows.every(row => row.enabled);
          writeRows(list => list.forEach(row => { row.enabled = enabled; }));
        }}>{rows.every(row => row.enabled) ? t("channel.disableAll") : t("channel.enableAll")}</button>}
        <button type="button" className="ghost" onClick={() => setDrafts(previous => ({
          ...previous, [id]: { text: JSON.stringify(rows, null, 2), base: JSON.stringify(rows) }
        }))}>{t("channel.json")}</button>
      </div>
    </>}
    {issue && <p role="alert">{issue}</p>}
  </fieldset></div>;
}

export function channelCandidates(upstreams, definitions, evidence) {
  const groups = new Map();
  const ids = new Set(definitions.map(card => card.id));
  for (const up of upstreams) {
    if (!Array.isArray(up.modelMappings)) continue;
    const copilot = isCopilotChannel(up);
    const discovered = copilot && evidence?.get(copilotIdentity(up));
    let issue = "";
    try { validateMappingRows(up.modelMappings, "modelMappings", ids); } catch (error) { issue = error.message; }
    for (const row of up.modelMappings) {
      if (!row?.canonicalModelId) continue;
      const list = groups.get(row.canonicalModelId) || [];
      list.push({ ref: { channelId: up.channelId, sourceModelId: row.sourceModelId },
        label: `${up.name} → ${row.sourceModelId}`, issue, available: !issue && row.enabled && up.status !== "disabled"
          && (!copilot || matchesDiscoveredRoutes(row, discovered?.get(row.sourceModelId))) });
      groups.set(row.canonicalModelId, list);
    }
  }
  return groups;
}

export function BindingSelect({ choices, value, onChange, t }) {
  const key = ref => JSON.stringify([ref.channelId, ref.sourceModelId]);
  const missing = value && !choices.some(choice => key(choice.ref) === key(value));
  return <Field label={t("channel.binding")}><select value={value ? key(value) : ""} onChange={e => {
    if (!e.target.value) {
      onChange(null);
      return;
    }
    const choice = choices.find(c => key(c.ref) === e.target.value);
    if (choice?.available) onChange(choice.ref);
  }}><option value="">—</option>
    {missing ? <option value={key(value)} disabled>{`${value.channelId} → ${value.sourceModelId} (${t("channel.unavailable")})`}</option> : null}
    {choices.map((choice, i) => <option key={i} value={key(choice.ref)} disabled={!choice.available}>
      {choice.label}{!choice.available && ` (${choice.issue || t("channel.unavailable")})`}
    </option>)}
  </select></Field>;
}

export function ExposurePicker({ groups, models, search, updateConfig, t }) {
  const [selections, setSelections] = useState(new Map());
  const [filter, setFilter] = useState("all");
  const pending = [];
  const removals = new Set();
  const rows = [];
  for (const [canonicalModelId, choices] of groups) {
    const exposed = models.filter(m => m.canonicalModelId === canonicalModelId || m.id === canonicalModelId);
    const available = choices.filter(c => c.available);
    const entry = selections.get(canonicalModelId);
    const ref = Object.hasOwn(entry || {}, "ref") ? entry.ref : available.length === 1 ? available[0].ref : null;
    const valid = ref && available.some(c => sameBinding(c.ref, ref));
    if (!exposed.length && entry?.selected) pending.push({ id: canonicalModelId, canonicalModelId, selectedBinding: valid ? ref : null });
    const removable = exposed.every(m => m.selectedBinding && !Object.values(m.clientCompatibility || {}).some(Boolean));
    if (removable && entry?.selected === false) exposed.forEach(m => removals.add(m.id));
    if (filter === "exposed" && !exposed.length || filter === "unexposed" && exposed.length || filter === "unavailable" && available.length) continue;
    if (search && ![canonicalModelId, ...choices.map(c => c.label)].some(text => text.toLowerCase().includes(search))) continue;
    function select(patch) {
      setSelections(prev => new Map(prev).set(canonicalModelId, { ...prev.get(canonicalModelId), ...patch }));
    }
    rows.push(<div className="form-grid compact" key={canonicalModelId}>
      <label><input type="checkbox" disabled={exposed.length ? !removable : !available.length}
        checked={entry?.selected ?? !!exposed.length} onChange={e => select({ selected: e.target.checked, ref })} /> {canonicalModelId}
        {exposed.length > 0 && ` (${exposed.map(m => m.id).join(", ")})`}</label>
      {exposed.length ? <small>{choices.map(choice => choice.label).join(" · ")}</small> : available.length === 1
        ? <p className="exposure-binding-note"><strong>{t("ui.onlyAvailableBinding")}</strong> {available[0].label}</p>
        : <div className="exposure-binding-select">
          <BindingSelect choices={choices} value={ref} onChange={newRef => select({ ref: newRef })} t={t} />
          {entry?.selected && !valid ? <small role="alert">{t("ui.exposureBindingRequired")}</small> : null}
        </div>}
    </div>);
  }
  if (!groups.size) return null;
  return <fieldset className="exposure-batch"><legend>{t("ui.exposureBatch")}</legend>
    <p className="muted">{t("ui.exposureBatchHint")}</p>
    <Field label={t("channel.filter")}><select value={filter} onChange={e => setFilter(e.target.value)}>
      {["all", "exposed", "unexposed", "unavailable"].map(v => <option key={v} value={v}>{t(v === "all" ? "keys.summary.all" : `channel.${v}`)}</option>)}
    </select></Field>
    {rows}
    <button type="button" disabled={(!pending.length && !removals.size) || pending.some(m => !m.selectedBinding)} onClick={() => {
      updateConfig(next => { next.models = [...next.models.filter(m => !removals.has(m.id)), ...pending]; });
      setSelections(new Map());
    }}>{t("channel.publish")} (+{pending.length} / −{removals.size})</button>
  </fieldset>;
}
