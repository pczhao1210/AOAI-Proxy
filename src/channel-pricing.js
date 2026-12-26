const CHANNELS = ["text", "audio", "image"];
const TITLES = { text: "Text", audio: "Audio", image: "Image" };

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

// Unreported per-channel detail belongs to the channel the route natively carries.
export function routeTokenChannelDefaults(routeKey = "") {
  const route = String(routeKey || "");
  if (route === "images/edits" || route === "mai-image-edits") return { input: null, output: "image" };
  if (route.startsWith("images/") || ["openai-image", "mai-image", "blackforest-image"].includes(route)) {
    return { input: "text", output: "image" };
  }
  if (route === "audio/speech" || route === "azure-speech-tts") return { input: "text", output: "audio" };
  if (["audio/transcriptions", "audio/translations", "azure-speech-transcribe"].includes(route)) {
    return { input: "audio", output: "text" };
  }
  return { input: "text", output: "text" };
}

export function normalizeTokenChannelUsage(raw) {
  const counters = {};
  if (!isObject(raw)) return counters;
  const add = (name, value) => {
    if (isCount(value)) counters[name] = value;
  };
  for (const [name, fields] of [["inputTokens", ["input_tokens", "prompt_tokens"]],
    ["outputTokens", ["output_tokens", "completion_tokens"]], ["totalTokens", ["total_tokens"]]]) {
    const field = fields.find(candidate => Object.hasOwn(raw, candidate));
    if (field) add(name, raw[field]);
  }
  const input = raw.input_token_details ?? raw.input_tokens_details ?? raw.prompt_tokens_details;
  const output = raw.output_token_details ?? raw.output_tokens_details ?? raw.completion_tokens_details;
  add("cachedTokens", input?.cached_tokens);
  for (const [direction, details] of [["input", input], ["output", output]]) {
    for (const channel of CHANNELS) add(`${direction}${TITLES[channel]}Tokens`, details?.[`${channel}_tokens`]);
  }
  for (const channel of CHANNELS) add(`cached${TITLES[channel]}Tokens`, input?.cached_tokens_details?.[`${channel}_tokens`]);
  return counters;
}

export function splitTokenChannels(counters, routeKey = "", { inputOnly = false } = {}) {
  const defaults = routeTokenChannelDefaults(routeKey);
  const split = { input: {}, output: {}, cached: {} };
  for (const direction of inputOnly ? ["input"] : ["input", "output"]) {
    const total = counters[`${direction}Tokens`];
    if (!isCount(total)) return { error: `missing ${direction} token usage` };
    let reported = 0;
    for (const channel of CHANNELS) {
      const value = counters[`${direction}${TITLES[channel]}Tokens`];
      if (value === undefined) continue;
      if (!isCount(value)) return { error: `invalid ${direction} ${channel} token usage` };
      split[direction][channel] = value;
      reported += value;
    }
    const fallback = defaults[direction];
    if (fallback && split[direction][fallback] === undefined) {
      if (reported > total) return { error: `${direction} channel tokens exceed the ${direction} total` };
      split[direction][fallback] = total - reported;
    } else if (reported !== total) {
      return { error: `${direction} channel tokens do not equal the ${direction} total` };
    }
  }
  let cachedBreakdown = 0;
  let hasBreakdown = false;
  for (const channel of CHANNELS) {
    const value = counters[`cached${TITLES[channel]}Tokens`];
    if (value === undefined) continue;
    if (!isCount(value)) return { error: `invalid cached ${channel} token usage` };
    split.cached[channel] = value;
    cachedBreakdown += value;
    hasBreakdown = true;
  }
  const cachedTotal = counters.cachedTokens;
  if (cachedTotal !== undefined && !isCount(cachedTotal)) return { error: "invalid cached token usage" };
  if (hasBreakdown) {
    if (cachedTotal !== undefined && cachedTotal !== cachedBreakdown) {
      return { error: "cached channel tokens do not equal cached input tokens" };
    }
  } else if (cachedTotal > 0) {
    const inputs = CHANNELS.filter(channel => (split.input[channel] ?? 0) > 0);
    if (inputs.length !== 1) return { error: "cached input tokens cannot be attributed to one pricing channel" };
    split.cached[inputs[0]] = cachedTotal;
  }
  for (const channel of CHANNELS) {
    if ((split.cached[channel] ?? 0) > (split.input[channel] ?? 0)) {
      return { error: `cached ${channel} tokens exceed ${channel} input tokens` };
    }
  }
  if (!inputOnly && counters.totalTokens !== undefined && counters.totalTokens !== counters.inputTokens + counters.outputTokens) {
    return { error: "total tokens do not equal input plus output tokens" };
  }
  return { split };
}

// rateFor(channel, "input" | "cachedInput" | "output") returns a USD per-1M-token rate or undefined.
export function priceTokenChannels(split, rateFor, { inputOnly = false } = {}) {
  let amount = 0;
  const components = [];
  for (const channel of CHANNELS) {
    const input = split.input[channel] ?? 0;
    const cached = split.cached[channel] ?? 0;
    const parts = [[`input${TITLES[channel]}Tokens`, input - cached, "input"], [`cached${TITLES[channel]}Tokens`, cached, "cachedInput"]];
    if (!inputOnly) parts.push([`output${TITLES[channel]}Tokens`, split.output[channel] ?? 0, "output"]);
    for (const [counter, quantity, rateName] of parts) {
      const rate = rateFor(channel, rateName);
      if (quantity > 0 && rate === undefined) return { error: `missing ${channel} ${rateName} rate` };
      const cost = quantity === 0 ? 0 : quantity * rate / 1000000;
      if (!Number.isFinite(cost) || !Number.isFinite(amount + cost)) return { error: "channel token cost exceeds finite range" };
      amount += cost;
      components.push({ counter, quantity, rate: rate ?? null, scale: 1000000, amount: cost });
    }
  }
  return { amount, components };
}
