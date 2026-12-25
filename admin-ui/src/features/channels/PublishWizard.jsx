import { useMemo, useState } from "react";
import { Link } from "react-router";
import { sameBinding } from "../../../../src/channel-bindings.js";
import { getModelCardPricing } from "../../../../src/model-card.js";
import { ExposurePicker } from "../../components/ChannelModels.jsx";
import RoutingTab from "../../components/RoutingTab.jsx";
import { Field } from "../../components/ui.jsx";
import Sheet from "../../components/ui/Sheet.jsx";
import { isCopilotChannel } from "../../copilot.js";
import { cloneJson, ensureUniqueName, getSuggestedModelRouteValues, newChannelId } from "../../utils.js";
import { channelProviders, channelProviderLabel, createChannel } from "./providers.js";
import { canImportPrice, planPublication } from "./publication.js";
import PublicationReview from "./PublicationReview.jsx";

function DeploymentInput({ card, form, patch, t }) {
  return <>
    <Field label={t("channel.source")}>
      <input autoFocus value={form.source} placeholder={card.proxyTemplate?.targetModel || card.id} onChange={e => patch({ source: e.target.value })} />
    </Field>
    <label className="publication-option"><input type="checkbox" checked={form.source === card.id}
      onChange={e => patch({ source: e.target.checked ? card.id : "" })} />{t("publish.sameId")}</label>
    <small>{t("publish.enabledHint")}</small>
  </>;
}

function DeploymentPicker({ config, choices, card, form, patch, channelId, onClose, t }) {
  const { target, channel } = form;
  const rank = up => {
    if (!up.channelId || up.status === "disabled") return 3;
    if (choices.some(c => c.up === up && c.available)) return 0;
    if (choices.some(c => c.up === up && c.canEnable)) return 1;
    return isCopilotChannel(up) ? 3 : 2;
  };
  const channels = (config.upstreams || []).filter(up => !channelId || up.channelId === channelId);
  channels.sort((a, b) => rank(a) - rank(b));
  const choose = target => patch({ target, source: "", route: "", importPrice: false });
  const add = up => choose({ add: true, channelId: up.channelId });
  const create = provider => {
    const channel = createChannel(provider, newChannelId(), ensureUniqueName("channel", channels.map(up => up.name)));
    patch({ target: { create: true, add: true, channelId: channel.channelId }, channel, source: "", route: "", importPrice: false });
  };
  return <>
    <p className="muted">{t("publish.availability")}</p>
    {channels.map(up => {
      const rows = choices.filter(choice => choice.ref.channelId === up.channelId);
      const disabled = up.status === "disabled";
      const copilot = isCopilotChannel(up);
      const managed = !!up.channelId;
      const adding = !!target?.add && target.channelId === up.channelId;
      const path = `/channels?edit=${encodeURIComponent(up.channelId || up.name)}&tab=${disabled ? "connection" : "mappings"}`;
      return <section key={up.channelId || up.name} className={adding ? "deployment-choice selected" : "deployment-choice"}>
        <div className="publication-heading">
          <strong>{up.name} · {channelProviderLabel(up.provider || "azure-openai")}</strong>
          {!managed || disabled || copilot ? <Link to={path} onClick={onClose}>
            {t(!managed ? "publish.migrate" : disabled ? "publish.channelDisabled" : "ui.mappings")}
          </Link> : <button type="button" className="ghost" aria-pressed={adding} disabled={adding}
            onClick={() => add(up)}>{t("publish.addDeployment")}</button>}
        </div>
        {!rows.length && managed && !adding && <small>{t(copilot ? "copilot.unavailable" : "publish.notMapped")}</small>}
        {rows.map((choice, index) => <label key={index} className="publication-option">
          <input type="radio" name="deployment" checked={!target?.add && sameBinding(target, choice.ref)}
            disabled={!choice.available && !choice.canEnable} onChange={() => choose(choice.ref)} />
          <code>{choice.ref.sourceModelId}</code>
          <span>{choice.issue || t(choice.available ? "option.active" : choice.canEnable ? "publish.enableSelect"
            : copilot ? "copilot.unavailable" : "channel.unavailable")}</span>
        </label>)}
        {adding && <DeploymentInput card={card} form={form} patch={patch} t={t} />}
      </section>;
    })}
    {!channelId && <div className="publication-heading">
      <Field label={t("routing.addUpstream")}>
        <select value={target?.create ? channel.provider : ""} onChange={e => create(e.target.value)}>
          <option value="" disabled>{t("field.provider")}</option>
          {channelProviders.filter(provider => provider.value !== "github-copilot").map(provider =>
            <option key={provider.value} value={provider.value}>{provider.label}</option>)}
        </select>
      </Field>
      <Link to="/channels" onClick={onClose}>{t("publish.copilotSetup")}</Link>
    </div>}
    {target?.create && <RoutingTab config={{ upstreams: [channel], models: [] }} editor={{ type: "upstreams", index: 0, section: "connection", newChannel: true }}
      updateConfig={mutate => {
        const draft = { upstreams: [cloneJson(channel)], models: [] };
        mutate(draft);
        patch({ channel: draft.upstreams[0] });
      }} t={t} />}
    {target?.create && <section className="deployment-choice selected">
      <strong>{channel.name} → {card.id}</strong>
      <DeploymentInput card={card} form={form} patch={patch} t={t} />
    </section>}
  </>;
}

function PublicationFields({ config, form, card, plan, patch, locked, t }) {
  const matches = (config.models || []).filter(model => model.selectedBinding && model.canonicalModelId === card.id);
  return <>
    <strong>{plan.up.name} → {plan.ref.sourceModelId}</strong>
    {!locked && (matches.length > 0 || plan.added || plan.enabled) && <Field label={t("ui.actions")}>
      <select value={form.action} onChange={e => patch({ action: e.target.value })}>
        <option value="" disabled>{t("publish.chooseAction")}</option>
        {matches.length > 0 && <option value="switch">{t("publish.switch")}</option>}
        <option value="new">{t(matches.length ? "publish.alias" : "publish.action")}</option>
        {(plan.added || plan.enabled) && <option value="deploy">{t("publish.onlyDeploy")}</option>}
      </select>
    </Field>}
    {form.action === "switch" && <Field label={t("routing.field.proxyModelId")}>
      <select value={form.modelId} disabled={locked} onChange={e => patch({ modelId: e.target.value })}>
        <option value="" disabled>—</option>
        {matches.map(model => <option key={model.id} value={model.id} disabled={!plan.enabled && sameBinding(model.selectedBinding, plan.ref)}>
          {model.id} · {config.upstreams.find(up => up.channelId === model.selectedBinding.channelId)?.name || model.selectedBinding.channelId} → {model.selectedBinding.sourceModelId}
        </option>)}
      </select>
    </Field>}
    {form.action === "new" && <>
      <div className="form-grid compact">
        <Field label={t("routing.field.proxyModelId")}><input value={form.publicId} onChange={e => patch({ publicId: e.target.value })} /></Field>
        <Field label={t("field.displayName")}><input value={form.displayName} onChange={e => patch({ displayName: e.target.value })} /></Field>
        <Field label={t("field.status")}><select value={form.status} onChange={e => patch({ status: e.target.value })}>
          {["active", "disabled"].map(value => <option key={value} value={value}>{t(`option.${value}`)}</option>)}
        </select></Field>
        {!isCopilotChannel(plan.up) && <Field label={t("field.defaultRoute")}>
          <select value={form.route} onChange={e => patch({ route: e.target.value })}>
            <option value="">{t("ui.inherit")}</option>
            {getSuggestedModelRouteValues(card, plan.row.hostingMode).map(value => <option key={value}>{value}</option>)}
          </select>
        </Field>}
      </div>
      {canImportPrice(config, card) ? <label className="publication-option">
        <input type="checkbox" checked={form.importPrice} onChange={e => patch({ importPrice: e.target.checked })} />
        {t("routing.template.importPricing")}
      </label> : <small>{t(getModelCardPricing(card) ? "publish.keepPrice" : "publish.noImport")}</small>}
    </>}
  </>;
}

export default function PublishWizard({ session, definitions, catalogIds, groups, eligibility, onApply, onClose, error, t }) {
  const { config, channelId, modelId, batch } = session;
  const [search, setSearch] = useState("");
  const [mapped, setMapped] = useState(false);
  const [step, setStep] = useState(session.canonicalModelId ? 1 : 0);
  const scoped = useMemo(() => {
    if (!channelId) return groups;
    const filtered = new Map();
    for (const [id, choices] of groups) {
      const rows = choices.filter(choice => choice.ref.channelId === channelId);
      if (rows.length) filtered.set(id, rows);
    }
    return filtered;
  }, [groups, channelId]);
  const initial = id => {
    const card = definitions.find(item => item.id === id);
    const available = scoped.get(id)?.filter(choice => choice.available) || [];
    const matches = (config.models || []).filter(model => model.selectedBinding && model.canonicalModelId === id);
    const target = session.addTo ? { add: true, channelId: session.addTo }
      : session.ref || (!modelId && available.length === 1 ? available[0].ref : null);
    return {
      id, target, source: "", route: "", importPrice: false, status: "active",
      action: modelId ? "switch" : matches.length && !session.alias ? "" : "new",
      modelId: modelId || (matches.length === 1 ? matches[0].id : ""),
      publicId: matches.length ? "" : card?.proxyTemplate?.id || id,
      displayName: card?.displayName || ""
    };
  };
  const [form, setForm] = useState(() => initial(session.canonicalModelId));
  const patch = fields => setForm(prev => ({ ...prev, ...fields }));
  const card = definitions.find(item => item.id === form.id);
  const plan = useMemo(() => planPublication(config, catalogIds, scoped.get(form.id) || [], card, form, t),
    [config, catalogIds, scoped, card, form, t]);
  const titles = ["publish.model", "publish.deployment", "publish.review"];
  const filtered = definitions.filter(item => (!mapped || scoped.has(item.id))
    && [item.id, item.displayName, item.provider, item.family, ...(item.aliases || []), ...(item.interfaces || []),
      ...(scoped.get(item.id) || []).map(choice => choice.label)].some(value => value?.toLowerCase().includes(search.trim().toLowerCase())));
  const invalid = error || (!batch && step > 0 && !card ? t("ui.catalogMissing")
    : step === 2 ? plan.error : step === 1 && !plan.row ? plan.error : "");
  const advance = () => {
    if (step === 2) onApply(plan.next);
    else setStep(step + 1);
  };
  const back = () => {
    if (step === 2 && !modelId) patch({ action: initial(form.id).action });
    setStep(step - 1);
  };
  return <Sheet key={step} open title={t(batch ? "ui.exposureBatch" : modelId ? "publish.switch" : "publish.action")} t={t}
    onClose={onClose} onCancel={onClose} onBack={!batch && step > (session.canonicalModelId ? 1 : 0) ? back : null}
    onApply={batch ? null : advance} applyLabel={step === 2 ? t("ui.applyDraft") : t("publish.next")}
    disabled={!!invalid || !card || (step === 0 && !filtered.includes(card))}>
    <div className="publication">
      {session.config !== session.base && <p className="binding-warning">{t("publish.includeDraft")}</p>}
      {batch ? <>
        <input type="search" aria-label={t("ui.search")} placeholder={t("ui.search")} value={search} onChange={e => setSearch(e.target.value)} />
        <ExposurePicker groups={scoped} search={search} models={config.models || []} channelId={channelId} initialRows={session.selected}
          initialFilter={session.filter} t={t}
          updateConfig={mutate => {
            const next = cloneJson(config);
            mutate(next);
            return onApply(next);
          }} />
      </> : <>
        <ol className="publication-steps">{titles.map((key, i) =>
          <li key={key} aria-current={step === i ? "step" : undefined}>{i + 1} · {t(key)}</li>)}</ol>
        {step === 0 ? <>
          <div className="table-toolbar">
            {[false, true].map(value => <button type="button" key={String(value)} className="ghost" aria-pressed={mapped === value}
              onClick={() => setMapped(value)}>{t(value ? "publish.fromChannel" : "publish.fromCatalog")}</button>)}
            <input type="search" value={search} aria-label={t("ui.search")} placeholder={t("routing.template.search")} onChange={e => setSearch(e.target.value)} />
          </div>
          {!filtered.length && <p className="empty-state">{t(mapped ? "ui.noMappings" : "routing.template.noResults")}</p>}
          {filtered.map(item => {
            const choices = (scoped.get(item.id) || []).filter(choice => choice.available);
            return <button key={item.id} type="button" className="deployment-choice" aria-pressed={card === item} onClick={() => setForm(initial(item.id))}>
              <span className="publication-heading"><strong>{item.displayName || item.id}</strong><code>{item.id}</code></span>
              <span>{[item.provider, ...(item.interfaces || [])].filter(Boolean).join(" · ")}</span>
              <small>{t("publish.available")}: {choices.length}{choices.map(choice => ` · ${choice.label}`).join("")}</small>
            </button>;
          })}
        </> : <>
          <h3>{card?.displayName} · {form.id}</h3>
          {step === 1 && card && <DeploymentPicker config={config} choices={scoped.get(card.id) || []} card={card}
            form={form} patch={patch} channelId={channelId} onClose={onClose} t={t} />}
          {step === 2 && plan.row && <PublicationFields config={config} form={form} card={card} plan={plan} patch={patch} locked={!!modelId} t={t} />}
          {step === 2 && !invalid && <PublicationReview config={config} card={card} plan={plan} form={form} eligibility={eligibility} t={t} />}
        </>}
      </>}
      {invalid && <p role="alert">{invalid}</p>}
    </div>
  </Sheet>;
}
