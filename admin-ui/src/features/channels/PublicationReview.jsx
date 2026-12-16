import { useEffect, useState } from "react";
import { effectiveChannelModel, sameBinding } from "../../../../src/channel-bindings.js";
import { getConfiguredPricingEntry, getModelCardPricing } from "../../../../src/model-card.js";
import { fetchHarnessEligibility } from "../../api.js";

export function useDraftPreview(config) {
  const [preview, setPreview] = useState(null);
  useEffect(() => {
    if (!config) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const value = await fetchHarnessEligibility(config, { signal: controller.signal });
        if (!controller.signal.aborted) setPreview({ config, value });
      } catch (error) {
        if (!controller.signal.aborted) setPreview({ config, error: error.message });
      }
    }, 180);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [config]);
  return config && preview?.config === config ? preview : null;
}

function describeBinding(config, model, card, eligibility, t) {
  const ref = model.selectedBinding;
  const up = config.upstreams?.find(item => item.channelId === ref.channelId);
  const row = up?.modelMappings?.find(item => item.sourceModelId === ref.sourceModelId && item.canonicalModelId === model.canonicalModelId);
  const effective = row && effectiveChannelModel(model, up, row);
  const pricing = effective && getConfiguredPricingEntry(config, effective);
  const price = pricing?.entry || (effective?.pricingRef === card.id && getModelCardPricing(card));
  const source = pricing?.source === "model.pricing"
    ? sameBinding(model.bindingOverride, ref) && model.bindingOverride.pricing ? "bindingOverride.pricing" : "modelMappings[].pricing"
    : pricing?.source || `Catalog · ${card.id}`;
  const routes = Object.entries(effective?.routes || {}).map(([key, value]) => `${key} → ${value}`);
  const clients = eligibility?.items?.find(item => item.modelId === model.id)?.clients;
  const capabilities = eligibility?.capabilities?.preview?.models?.find(item => item.modelId === model.id)?.capabilities;
  return [
    `${up?.name || ref.channelId} → ${ref.sourceModelId}${row?.enabled && up.status !== "disabled" ? "" : ` (${t("channel.unavailable")})`}`,
    routes.join(" · ") || (row ? t("ui.inherit") : "—"),
    price ? <details><summary>{source}</summary><pre>{JSON.stringify(price, null, 2)}</pre></details> : t("publish.noPrice"),
    capabilities?.join(", ") || t("ui.unknown"),
    ...["claudeCode", "codex"].map(name => {
      const info = clients?.[name];
      if (!info) return t("ui.unknown");
      if (info.eligible) return info.mode === "conversion" ? t("publish.conversion") : t("publish.native");
      return info.reasons?.map(reason => reason.code).join(", ") || t("channel.unavailable");
    })
  ];
}

export default function PublicationReview({ config, card, plan, form, eligibility, t }) {
  const { next, model, added, enabled, up, ref } = plan;
  const prior = form.action === "switch" && config.models.find(item => item.id === model.id);
  const preview = useDraftPreview(model ? next : null);
  const before = prior && describeBinding(config, prior, card, eligibility, t);
  const after = model && describeBinding(next, model, card, preview?.value, t);
  return <section className="publication-review">
    <h3>{t("publish.changes")}</h3>
    <ul>
      {form.target.create && <li>+ {t("shell.page.channels")}: {up.name}</li>}
      {(added || enabled) && <li>{t(added ? "publish.addDeployment" : "publish.enableSelect")}: {up.name} → {ref.sourceModelId}</li>}
      {model && <li>{t(prior ? sameBinding(prior.selectedBinding, ref) ? "ui.currentBinding" : "publish.switch" : "publish.action")}: <strong>{model.id}</strong> · {t(`option.${model.status || "active"}`)}</li>}
      {next.access?.pricingCatalog?.[card.id] && !config.access?.pricingCatalog?.[card.id] && <li>+ pricingCatalog · {card.id}</li>}
    </ul>
    {prior && !sameBinding(prior.selectedBinding, ref) && <p className="binding-warning">{t("channel.switchHint")}</p>}
    {model && <div className="table-scroll">
      <table className="mapping-table">
        <thead><tr><th>{t("publish.compare")}</th>{before && <th>{t("ui.currentBinding")}</th>}<th>{t("publish.proposed")}</th></tr></thead>
        <tbody>{[t("channel.binding"), t("publish.routes"), t("publish.pricing"), t("field.capabilities"), "Claude Code", "Codex"].map((label, i) =>
          <tr key={label}><th>{label}</th>{before && <td>{before[i]}</td>}<td>{after[i]}</td></tr>)}</tbody>
      </table>
    </div>}
    {model && !preview && <p role="status">{t("harness.loading")}</p>}
    {preview?.error && <p role="alert">{preview.error}</p>}
    <p className="muted">{t("publish.permissions")}</p>
  </section>;
}
