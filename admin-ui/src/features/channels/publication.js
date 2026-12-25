import { sameBinding, validateMappingRows } from "../../../../src/channel-bindings.js";
import { getModelCardPricing } from "../../../../src/model-card.js";
import { isCopilotChannel } from "../../copilot.js";
import { cloneJson, upsertPricingCatalogEntry } from "../../utils.js";

// Existing mappings may reference archived cards, even without a published model.
export function mappingCatalog(definitions, capabilityView, archivedModelIds = []) {
  const cards = new Map(definitions.map(card => [card.id, card]));
  for (const { canonicalModelId: id } of capabilityView?.models || []) {
    if (id && !cards.has(id)) cards.set(id, { id });
  }
  return { definitions: [...cards.values()], ids: new Set([...cards.keys(), ...archivedModelIds]) };
}

export function canImportPrice(config, card) {
  return card && (!card.proxyTemplate?.pricingRef || card.proxyTemplate.pricingRef === card.id)
    && !Object.hasOwn(config.access?.pricingCatalog || {}, card.id) && !!getModelCardPricing(card);
}

export function publishedModel(card, ref, row, id = card.id) {
  const model = { id, canonicalModelId: card.id, selectedBinding: ref };
  const routes = card.proxyTemplate?.routes;
  if (!row.routes && routes && Object.keys(routes).length) model.bindingOverride = { ...ref, routes: { ...routes } };
  return model;
}

export function switchBinding(model, ref) {
  model.selectedBinding = ref;
  delete model.confirmedRouteBinding;
  delete model.clientNativeRoute;
  delete model.clientConversion;
}

// Construct the entire change on an isolated snapshot. Never infer "create" from a missing selection.
export function planPublication(config, catalogIds, choices, card, form, t) {
  const { target, channel, source, action, modelId, publicId, displayName, status, route, importPrice } = form;
  if (!card || !target) return { error: t("ui.exposureBindingRequired") };
  const next = cloneJson(config);
  next.upstreams ||= [];
  next.models ||= [];
  if (target.create) {
    if (!channel?.name.trim() || next.upstreams.some(up => up.name.trim() === channel.name.trim() || up.channelId === channel.channelId)) {
      return { error: t("ui.identityRequired") };
    }
    if (!channel.baseUrl.trim() || (channel.auth.mode === "apiKey" && !channel.auth.apiKey?.trim())) return { error: t("publish.connectionRequired") };
    next.upstreams.push(cloneJson(channel));
  }
  const up = next.upstreams.find(item => item.channelId && item.channelId === target.channelId);
  if (!up || up.status === "disabled") return { error: t("channel.unavailable") };
  const ref = { channelId: up.channelId, sourceModelId: target.add ? source.trim() : target.sourceModelId };
  const choice = choices.find(item => sameBinding(item.ref, ref));
  let row;
  if (target.add) {
    if (isCopilotChannel(up) || !Array.isArray(up.modelMappings)) return { error: t("channel.unavailable") };
    if (!ref.sourceModelId) return { error: t("publish.sourceRequired") };
    row = { sourceModelId: ref.sourceModelId, canonicalModelId: card.id, enabled: true };
    if (Object.keys(card.proxyTemplate?.routes || {}).length) row.routes = { ...card.proxyTemplate.routes };
    up.modelMappings.push(row);
  } else {
    if (!choice?.available && !choice?.canEnable) return { error: choice?.issue || t("channel.unavailable") };
    row = up.modelMappings.find(item => item.sourceModelId === ref.sourceModelId);
    row.enabled = true;
  }
  try {
    validateMappingRows(up.modelMappings, "modelMappings", catalogIds);
  } catch (error) {
    return { error: error.message };
  }
  const result = { next, row, up, ref, added: !!target.add, enabled: !target.add && choice.canEnable };
  if (action === "deploy") return result;
  if (action === "switch") {
    const model = next.models.find(item => item.id === modelId && item.canonicalModelId === card.id && item.selectedBinding);
    if (!model || (!result.enabled && sameBinding(model.selectedBinding, ref))) return { ...result, error: t("publish.different") };
    if (!sameBinding(model.selectedBinding, ref)) switchBinding(model, ref);
    return { ...result, model };
  }
  if (action !== "new") return { ...result, error: t("publish.chooseAction") };
  const id = publicId.trim();
  if (!id || next.models.some(item => item.id.trim() === id)) return { ...result, error: t("ui.identityRequired") };
  const model = publishedModel(card, ref, row, id);
  if (displayName.trim()) model.displayName = displayName.trim();
  if (status === "disabled") model.status = status;
  if (route && !isCopilotChannel(up)) {
    model.bindingOverride = { ...ref, routes: { ...(row.routes || model.bindingOverride?.routes), "*": route } };
  }
  next.models.push(model);
  if (importPrice && canImportPrice(next, card)) upsertPricingCatalogEntry(next, card);
  return { ...result, model };
}
