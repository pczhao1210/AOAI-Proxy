import { cloneJson, computeConfigDiff, DEFAULT_UPSTREAM_TEMPLATE, summarizeConfigDiff } from "../../utils.js";
import { isCopilotChannel, newCopilotChannel } from "../../copilot.js";
import { validateMappingRows } from "../../../../src/channel-bindings.js";

export const channelProviders = [
  { value: "azure-openai", label: "Azure" },
  { value: "azure-speech", label: "Azure Speech" },
  { value: "github-copilot", label: "GitHub Copilot" },
  { value: "openai", label: "OpenAI Compatible" },
  { value: "anthropic", label: "Anthropic" }
];

// Speech TTS uses the regional tts.speech.microsoft.com host while transcription uses the resource endpoint,
// so a channel carries only Speech routes and its Base URL selects the host. Public route keys also serve
// cards without a Catalog route alias.
const AZURE_SPEECH_ROUTES = {
  "audio/speech": DEFAULT_UPSTREAM_TEMPLATE.routes["azure-speech-tts"],
  "audio/transcriptions": DEFAULT_UPSTREAM_TEMPLATE.routes["azure-speech-transcribe"]
};

export function channelProviderLabel(value) {
  return channelProviders.find(provider => provider.value === value)?.label || value;
}

export function renameChannel(config, index, name) {
  const channel = config.upstreams[index];
  if (channel.name === name) return;
  for (const model of config.models || []) if (model.upstream === channel.name) model.upstream = name;
  channel.name = name;
}

export function parseChannelJson(text, current, catalogIds, t) {
  const channel = JSON.parse(text);
  if (!channel || typeof channel !== "object" || Array.isArray(channel) || Array.isArray(channel.upstreams)) {
    throw new Error(t("channel.jsonObjectRequired"));
  }
  const locked = isCopilotChannel(current) || isCopilotChannel(channel)
    ? ["channelId", "provider", "baseUrl", "routes", "auth", "copilot"] : ["channelId"];
  for (const key of locked) {
    if (summarizeConfigDiff(computeConfigDiff({ [key]: current[key] }, { [key]: channel[key] }))) {
      throw new Error(`${t("channel.jsonReadOnly")}: ${key}`);
    }
  }
  for (const key of ["provider", "baseUrl", "status"]) {
    if (channel[key] != null && typeof channel[key] !== "string") throw new Error(`${t("channel.jsonStringRequired")}: ${key}`);
  }
  if (JSON.stringify(channel.modelMappings) !== JSON.stringify(current.modelMappings)) {
    validateMappingRows(channel.modelMappings, "modelMappings", catalogIds);
  }
  return channel;
}

export function createChannel(provider, channelId, name) {
  if (provider === "github-copilot") return newCopilotChannel(channelId, name);
  if (!channelProviders.some(item => item.value === provider)) throw new Error(`Unknown channel provider: ${provider}`);
  const channel = { ...cloneJson(DEFAULT_UPSTREAM_TEMPLATE), provider, channelId, name, modelMappings: [] };
  if (provider !== "azure-openai") {
    channel.auth = { mode: "apiKey", apiKey: "" };
    channel.routes = provider === "azure-speech"
      ? { ...AZURE_SPEECH_ROUTES }
      : provider === "anthropic"
        ? { messages: "/v1/messages", "messages/count_tokens": "/v1/messages/count_tokens" }
        : { "chat/completions": "/v1/chat/completions", responses: "/v1/responses", "responses/compact": "/v1/responses/compact" };
  }
  return channel;
}
