import { computeConfigDiff, buildConfigDiffPreview } from "../utils.js";

function bindingLabel(channels, model) {
  if (!model) return "—";
  const ref = model.selectedBinding;
  if (!ref) return `${model.upstream} / ${model.targetModel || model.id}`;
  const name = channels.get(ref.channelId) || ref.channelId;
  return `${name} [${ref.channelId}] / ${ref.sourceModelId}`;
}

export default function ReviewChanges({ before, after, t }) {
  const groups = [["upstreams", "channels", "name"], ["models", "models", "id"], ["apiKeys", "keys", "id"]];
  const settingsBefore = { ...before };
  const settingsAfter = { ...after };
  const beforeChannels = new Map((before.upstreams || []).map(up => [up.channelId, up.name]));
  const afterChannels = new Map((after.upstreams || []).map(up => [up.channelId, up.name]));
  const bindingChanges = [];
  const reviews = groups.map(([collection, label, identity]) => {
    delete settingsBefore[collection]; delete settingsAfter[collection];
    const previous = new Map((before[collection] || []).map(item => [item[identity], item]));
    const current = new Map((after[collection] || []).map(item => [item[identity], item]));
    const ids = [...new Set([...previous.keys(), ...current.keys()])];
    return {
      label,
      entities: ids.map(id => {
        const from = previous.get(id);
        const to = current.get(id);
        if (collection === "models" && (from?.selectedBinding || to?.selectedBinding)) {
          const oldLabel = bindingLabel(beforeChannels, from);
          const newLabel = bindingLabel(afterChannels, to);
          if (oldLabel !== newLabel) bindingChanges.push(<p key={id}><strong>{id}</strong>: {oldLabel} → {newLabel}</p>);
        }
        return { id, diff: computeConfigDiff(from, to) };
      })
    };
  });
  reviews.push({ label: "settings", entities: [{ id: "", diff: computeConfigDiff(settingsBefore, settingsAfter) }] });
  return <><div className="review-groups">
    {reviews.map(({ label, entities }) => {
      const changed = entities.filter(({ diff }) => Object.values(diff).some(paths => paths.length));
      if (!changed.length) return null;
      return <section key={label}>
        <h3>{t(`shell.page.${label}`)}</h3>
        {changed.map(({ id, diff }) => <details key={id} open>
          <summary>{id || t("shell.page.settings")}</summary>
          <pre>{buildConfigDiffPreview(diff, t, Infinity)}</pre>
        </details>)}
      </section>;
    })}
  </div>{bindingChanges}</>;
}
