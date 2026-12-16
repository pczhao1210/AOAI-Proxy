import { Link } from "react-router";
import { sameBinding } from "../../../../src/channel-bindings.js";
import { isCopilotChannel } from "../../copilot.js";

export default function ModelChannelDetails({ model, config, capabilityView, choices, onPublish, t }) {
  const canonicalId = item => item.canonicalModelId
    || capabilityView?.models?.find(entry => entry.modelId === item.id)?.canonicalModelId;
  const canonical = canonicalId(model);
  const mappings = (config.upstreams || []).flatMap(up => {
    if (up.channelId) {
      const rows = (Array.isArray(up.modelMappings) ? up.modelMappings : []).filter(row => canonical && row?.canonicalModelId === canonical);
      if (!rows.length && model.selectedBinding && !isCopilotChannel(up)) return [{ up, missing: true }];
      return rows.map(row => {
        const ref = { channelId: up.channelId, sourceModelId: row.sourceModelId };
        return { up, ...row, ref, choice: choices.find(choice => sameBinding(choice.ref, ref)), current: sameBinding(model.selectedBinding, ref) };
      });
    }
    const deployments = new Map();
    for (const candidate of config.models || []) {
      if (candidate.selectedBinding || candidate.upstream !== up.name
        || (candidate.id !== model.id && (!canonical || canonicalId(candidate) !== canonical))) continue;
      const sourceModelId = candidate.targetModel || candidate.id;
      deployments.set(sourceModelId, { up, sourceModelId, legacy: true,
        current: !model.selectedBinding && model.upstream === up.name && (model.targetModel || model.id) === sourceModelId });
    }
    return [...deployments.values()];
  });
  return <section className="model-channel-details">
    <p><strong>{t("ui.modelChannelMappings")}</strong>{" · "}{t("channel.canonical")}: <code>{canonical || t("ui.unknown")}</code></p>
    <p className="muted">{t("ui.modelChannelMappingsHint")}</p>
    {mappings.length ? <table aria-label={t("ui.modelChannelMappings")}>
      <thead><tr>
        <th>{t("shell.page.channels")}</th><th>{t("channel.source")}</th>
        <th>{t("ui.mappingStatus")}</th><th>{t("ui.channelStatus")}</th><th>{t("channel.binding")}</th><th>{t("ui.actions")}</th>
      </tr></thead>
      <tbody>{mappings.map((row, index) => <tr key={index} className={row.current ? "current-mapping" : undefined}>
        <td><Link to={`/channels?edit=${encodeURIComponent(row.up.channelId || row.up.name)}&tab=mappings`}>{row.up.name}</Link></td>
        <td><code>{row.sourceModelId || "—"}</code></td>
        <td>{t(row.missing ? "publish.notMapped" : row.legacy ? "ui.legacyBinding" : row.enabled ? "option.active" : "option.disabled")}</td>
        <td>{t(`option.${row.up.status || "active"}`)}</td>
        <td>{row.current ? <span className="status-pill">{t("ui.currentBinding")}</span> : "—"}</td>
        <td>{model.selectedBinding && !row.legacy && <button className="ghost" type="button"
          disabled={row.up.status === "disabled" || (!row.missing && !row.choice?.available && !row.choice?.canEnable)}
          onClick={() => onPublish({ canonicalModelId: canonical, modelId: row.current || row.missing ? null : model.id,
            ref: row.ref, addTo: row.missing ? row.up.channelId : null, alias: row.current })}>
          {t(row.missing ? "publish.addDeployment" : row.current ? "publish.alias" : "publish.switchHere")}
        </button>}</td>
      </tr>)}</tbody>
    </table> : <p className="empty-state">{t("ui.noModelChannelMappings")}</p>}
  </section>;
}
