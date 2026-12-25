import { Fragment, useId, useState } from "react";
import { deploymentFields, hasHarnessRouteConfirmation, sameBinding, unresolvedBindings, validateMappingRows } from "../../../src/channel-bindings.js";
import { Field } from "./ui.jsx";
import { newChannelId, parseList } from "../utils.js";
import { copilotIdentity, isCopilotChannel, matchesDiscoveredRoutes } from "../copilot.js";
import OpenAIChannelDiscovery, { canDiscoverOpenAIChannel } from "./OpenAIChannelDiscovery.jsx";
import { publishedModel } from "../features/channels/publication.js";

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

export function BoundMappingNotice({ config, models, onOpenModel, t }) {
  if (!models.length) return null;
  return <div role="alert" className="binding-warning">
    <p>{t("publish.moveFirst")}</p>
    {models.map(model => <p key={model.id}>
      {onOpenModel ? <button type="button" className="table-link" onClick={() => onOpenModel(model.id)}>{model.id}</button> : model.id}
      {" "}{modelReferences(config, model).join(" · ")}
    </p>)}
  </div>;
}

export function MappingPublication({ up, row, models, onPublish, onOpenModel, disabled, t }) {
  const ref = { channelId: up.channelId, sourceModelId: row.sourceModelId };
  const bound = models.filter(model => sameBinding(model.selectedBinding, ref));
  const elsewhere = models.some(model => model.canonicalModelId === row.canonicalModelId);
  return <div className="mapping-publication">
    {bound.length ? bound.map(model => <button key={model.id} className="table-link" type="button" onClick={() => onOpenModel(model.id)}>{model.id}</button>)
      : <span>{t(elsewhere ? "publish.elsewhere" : "channel.unexposed")}</span>}
    <button className="ghost" type="button" disabled={disabled || up.status === "disabled"}
      onClick={() => onPublish({ canonicalModelId: row.canonicalModelId, ref, alias: !!bound.length })}>
      {t(!row.enabled ? "publish.enableSelect" : bound.length ? "publish.alias" : elsewhere ? "publish.switchOrAlias" : "publish.action")}
    </button>
  </div>;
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

function ChannelModelList({ up, definitions, templateIds, catalogIds, commitRows, blocked, onPublish, t }) {
  const optionsId = useId();
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const rows = up.modelMappings;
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
          const unknown = ids.filter(id => !templateIds.has(id));
          if (unknown.length) throw new Error(`${t("channel.unknownModelIds")}: ${unknown.join(", ")}`);
          for (const id of ids) {
            const matches = next.filter(row => row.canonicalModelId === id);
            if (matches.length) matches.forEach(row => { row.enabled = true; });
            else next.push({ sourceModelId: id, canonicalModelId: id, enabled: true });
          }
        })) setText("");
      }}>{t("channel.addModels")}</button>
      {onPublish && <button type="button" disabled={blocked || up.status === "disabled"} onClick={() => {
        const ids = parseList(text);
        if (ids.length > 1 || (ids.length && !templateIds.has(ids[0]))) {
          setError(t("publish.oneCard"));
          return;
        }
        onPublish({ canonicalModelId: ids[0] });
      }}>{t("publish.addAndPublish")}</button>}
      <button type="button" className="ghost" disabled={blocked || !rows.some(row => !row.enabled)} onClick={() => change(next => {
        next.forEach(row => { row.enabled = true; });
      })}>{t("channel.addMappedModels")}</button>
    </div>
    {error ? <p role="alert">{error}</p> : null}
  </section>;
}

export function MappingEditor({ up, saved, index, config, capabilityView, definitions, catalogIds, updateConfig, drafts, setDrafts, onOpenModel, onPublish, t }) {
  const [migrationError, setMigrationError] = useState("");
  const [blockedSources, setBlockedSources] = useState([]);
  const [batch, setBatch] = useState([]);
  const [migrationId] = useState(newChannelId);
  const optionsId = useId();
  const id = up.channelId;
  const draft = Object.hasOwn(drafts, id) ? drafts[id] : null;
  const rows = up.modelMappings || [];
  const models = config.models || [];
  const tableEditable = Array.isArray(rows) && rows.every(row => row && typeof row === "object" && !Array.isArray(row));
  const templateIds = new Set(definitions.map(card => card.id));
  const ids = catalogIds ?? templateIds;
  const commitRows = (next, removedSources = []) => {
    setBlockedSources(removedSources);
    if (modelsBoundTo(models, id, removedSources).length) return false;
    setBatch([]);
    updateConfig(draftConfig => { draftConfig.upstreams[index].modelMappings = next; });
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
      <button type="button" className="ghost" disabled={!!drafts[migrationId]} onClick={() => updateConfig(next => {
        next.models = migrated.models;
        next.upstreams[index] = migrated.upstreams[index];
      })}>{t("channel.migrate")}</button>
      <MappingEditor up={migrated.upstreams[index]} index={index} config={migrated} capabilityView={capabilityView}
        definitions={definitions} catalogIds={ids} drafts={drafts} setDrafts={setDrafts} onOpenModel={onOpenModel} t={t}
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
    {tableEditable ? <ChannelModelList up={up} definitions={definitions} templateIds={templateIds} catalogIds={ids}
      blocked={Boolean(draft)} commitRows={commitRows} onPublish={onPublish} t={t} /> : null}
    <fieldset className="mapping-editor"><legend>{t("channel.mappings")}</legend>
    <p>{t("channel.mappingDirection")} <code>{id}</code></p>
    <UnresolvedBindings models={models} channelId={id} rows={rows} onOpenModel={onOpenModel} t={t} />
    <BoundMappingNotice config={config} models={modelsBoundTo(models, id, blockedSources)} onOpenModel={onOpenModel} t={t} />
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
        <thead><tr>{onPublish && <th>{t("publish.batch")}</th>}<th>{t("channel.source")}</th><th>{t("channel.canonical")}</th><th>{t("channel.enabled")}</th>{onPublish && <th>{t("channel.exposure")}</th>}<th>{t("ui.actions")}</th></tr></thead>
        <tbody>{rows.map((row, i) => <tr key={i}>
        {onPublish && <td><input type="checkbox" aria-label={`${t("publish.batch")} ${row.sourceModelId}`}
          disabled={!!issue || !templateIds.has(row.canonicalModelId) || !row.enabled || up.status === "disabled" || models.some(m => m.canonicalModelId === row.canonicalModelId || m.id === row.canonicalModelId)}
          checked={batch.includes(row)} onChange={e => setBatch(e.target.checked ? [...batch, row] : batch.filter(item => item !== row))} /></td>}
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
        {onPublish && <td><MappingPublication up={up} row={row} models={models} onPublish={onPublish} onOpenModel={onOpenModel}
          disabled={!!issue || !templateIds.has(row.canonicalModelId)} t={t} /></td>}
        <td><button type="button" className="ghost danger" onClick={() => deleteRow(i)}>{t("entity.delete", "Delete")}</button></td>
      </tr>)}</tbody></table></div> : tableEditable ? <p className="empty-state">{t("ui.noMappings")}</p> : null}
      <div className="toolbar-cluster">
        {onPublish && <button type="button" disabled={!!issue || !batch.length || batch.some(row => !rows.includes(row))}
          onClick={() => onPublish({ batch: true, selected: batch })}>{t("publish.batch")} ({batch.filter(row => rows.includes(row)).length})</button>}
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

export function channelCandidates(upstreams, definitions, evidence, catalogIds) {
  const groups = new Map();
  const cards = new Map(definitions.map(card => [card.id, card]));
  for (const up of upstreams) {
    if (!Array.isArray(up.modelMappings)) continue;
    const copilot = isCopilotChannel(up);
    const discovered = copilot && evidence?.get(copilotIdentity(up));
    let issue = "";
    try { validateMappingRows(up.modelMappings, "modelMappings", catalogIds ?? cards); } catch (error) { issue = error.message; }
    for (const row of up.modelMappings) {
      if (!row?.canonicalModelId) continue;
      const list = groups.get(row.canonicalModelId) || [];
      const selectable = cards.has(row.canonicalModelId) && !!up.channelId && !issue && up.status !== "disabled"
        && (!copilot || matchesDiscoveredRoutes(row, discovered?.get(row.sourceModelId)));
      list.push({ ref: { channelId: up.channelId, sourceModelId: row.sourceModelId }, up, row, card: cards.get(row.canonicalModelId),
        label: `${up.name} → ${row.sourceModelId}`, issue, available: selectable && row.enabled, canEnable: selectable && !row.enabled });
      groups.set(row.canonicalModelId, list);
    }
  }
  return groups;
}

export function BindingSelect({ choices, value, onChange, required = false, t }) {
  const key = ref => JSON.stringify([ref.channelId, ref.sourceModelId]);
  const missing = value && !choices.some(choice => key(choice.ref) === key(value));
  return <Field label={t("channel.binding")}><select value={value ? key(value) : ""} onChange={e => {
    if (!e.target.value) {
      onChange(null);
      return;
    }
    const choice = choices.find(c => key(c.ref) === e.target.value);
    if (choice?.available) onChange(choice.ref);
  }}><option value="" disabled={required}>—</option>
    {missing ? <option value={key(value)} disabled>{`${value.channelId} → ${value.sourceModelId} (${t("channel.unavailable")})`}</option> : null}
    {choices.map((choice, i) => <option key={i} value={key(choice.ref)} disabled={!choice.available}>
      {choice.label}{!choice.available && ` (${choice.issue || t("channel.unavailable")})`}
    </option>)}
  </select></Field>;
}

export function ExposurePicker({ groups, models, search, updateConfig, initialRows = [], initialFilter = "all", channelId, t }) {
  const [selections, setSelections] = useState(() => {
    const entries = new Map();
    for (const { canonicalModelId, sourceModelId } of initialRows) {
      entries.set(canonicalModelId, { selected: true, ref: entries.has(canonicalModelId) ? null : { channelId, sourceModelId } });
    }
    return entries;
  });
  const [filter, setFilter] = useState(initialFilter);
  const pending = [];
  const removals = new Set();
  const rows = [];
  for (const [canonicalModelId, choices] of groups) {
    const exposed = models.filter(m => m.canonicalModelId === canonicalModelId || m.id === canonicalModelId);
    const available = choices.filter(c => c.available);
    const entry = selections.get(canonicalModelId);
    const ref = Object.hasOwn(entry || {}, "ref") ? entry.ref : available.length === 1 ? available[0].ref : null;
    const valid = ref && available.find(c => sameBinding(c.ref, ref));
    if (!exposed.length && entry?.selected) pending.push(valid ? publishedModel(valid.card, ref, valid.row)
      : { id: canonicalModelId, canonicalModelId, selectedBinding: null });
    const removable = !channelId && exposed.length === 1 && exposed[0].canonicalModelId === canonicalModelId
      && exposed[0].selectedBinding && !Object.values(exposed[0].clientCompatibility || {}).some(Boolean);
    if (removable && entry?.selected === false) exposed.forEach(m => removals.add(m.id));
    if (filter === "exposed" && !exposed.length || filter === "unexposed" && exposed.length || filter === "unavailable" && available.length) continue;
    if (search && ![canonicalModelId, ...exposed.map(m => m.id), ...choices.map(c => c.label)].some(text => text.toLowerCase().includes(search.toLowerCase()))) continue;
    function select(patch) {
      setSelections(prev => new Map(prev).set(canonicalModelId, { ...prev.get(canonicalModelId), ...patch }));
    }
    rows.push(<div className="form-grid compact" key={canonicalModelId}>
      <label><input type="checkbox" disabled={exposed.length ? !removable : !available.length}
        checked={entry?.selected ?? !!exposed.length} onChange={e => select({ selected: e.target.checked, ref })} /> {canonicalModelId}
        {exposed.length > 0 && ` (${exposed.map(m => m.id).join(", ")})`}</label>
      {exposed.length ? <small>{choices.map(choice => choice.label).join(" · ")}</small> : available.length === 1 && valid
        ? <p className="exposure-binding-note"><strong>{t("ui.onlyAvailableBinding")}</strong> {available[0].label}</p>
        : <div className="exposure-binding-select">
          <BindingSelect choices={choices} value={ref} onChange={newRef => select({ ref: newRef })} t={t} />
          {entry?.selected && !valid ? <small role="alert">{t("ui.exposureBindingRequired")}</small> : null}
          {entry?.selected && !available.length && <button type="button" className="ghost" onClick={() => select({ selected: false })}>{t("common.cancel")}</button>}
        </div>}
    </div>);
  }
  if (!groups.size) return <p className="empty-state">{t("ui.noMappings")}</p>;
  return <fieldset className="exposure-batch"><legend>{t("ui.exposureBatch")}</legend>
    <p className="muted">{t("ui.exposureBatchHint")}</p>
    <Field label={t("channel.filter")}><select value={filter} onChange={e => setFilter(e.target.value)}>
      {["all", "exposed", "unexposed", "unavailable"].map(v => <option key={v} value={v}>{t(v === "all" ? "keys.summary.all" : `channel.${v}`)}</option>)}
    </select></Field>
    {rows.length ? rows : <p>{t("ui.noRows")}</p>}
    {pending.map(model => <p key={model.id}>+ {model.id} · {groups.get(model.id).find(c => sameBinding(c.ref, model.selectedBinding))?.label || t("ui.exposureBindingRequired")}</p>)}
    {[...removals].map(id => <p key={id}>− {id}</p>)}
    <button type="button" disabled={(!pending.length && !removals.size) || pending.some(m => !m.selectedBinding)} onClick={() => {
      if (updateConfig(next => { next.models = [...(next.models || []).filter(m => !removals.has(m.id)), ...pending]; }) !== false) setSelections(new Map());
    }}>{t("channel.publish")} (+{pending.length} / −{removals.size})</button>
  </fieldset>;
}
