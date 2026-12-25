const RESPONSE_HEADERS = {
  apimRequestId: "apim-request-id",
  msRequestId: "x-ms-request-id",
  msClientRequestId: "x-ms-client-request-id",
  msCorrelationRequestId: "x-ms-correlation-request-id",
  upstreamRequestId: "x-request-id",
  providerRequestId: "request-id"
};

export const ATTEMPT_IDS = [...Object.keys(RESPONSE_HEADERS), "azureRequestId", "upstreamResponseId", "responseId"];
export const REQUEST_IDS = ["traceId", "requestId", "conversationId", "sessionId", "clientMsRequestId"];
export const LOOKUP_IDS = [...REQUEST_IDS, ...ATTEMPT_IDS];
export const MAX_CORRELATION_ID_LENGTH = 256;

export function traceValue(value) {
  if (typeof value !== "string" || value.length > MAX_CORRELATION_ID_LENGTH) return "";
  const id = value.trim();
  return /^[\w.:~-]+$/.test(id) && !/^(?:sk-|gh[pousr]_|github_pat_|eyJ[\w-]*\.)/i.test(id) ? id : "";
}

function envelopeId(payload, stream) {
  if (!stream) return payload?.id;
  if (payload?.type === "message_start") return payload.message?.id;
  if (typeof payload?.type === "string" && payload.type.startsWith("response.")) return payload.response?.id;
  if (Array.isArray(payload?.choices)) return payload.id;
}

// One instance per outbound attempt. Only already parsed envelopes are observed on the SSE hot path.
export function beginAttempt(req, attempt) {
  const started = Date.now();
  const fields = { attempt };
  const capture = (key, value) => {
    if (fields[key] || !value) return;
    const id = traceValue(value);
    if (id) fields[key] = id;
  };
  const upstream = (payload, stream = false) => {
    if (!fields.upstreamResponseId) capture("upstreamResponseId", envelopeId(payload, stream));
    capture("azureRequestId", payload?.error?.request_id || payload?.response?.error?.request_id || payload?.request_id);
  };
  const downstream = (payload, stream = false) => {
    if (!fields.responseId) capture("responseId", envelopeId(payload, stream));
  };
  const trace = {
    upstream,
    downstream,
    headers(response) {
      fields.upstreamStatus = response.status;
      for (const [key, name] of Object.entries(RESPONSE_HEADERS)) capture(key, response.headers.get(name));
      capture("upstreamRequestId", fields.providerRequestId);
      const region = response.headers.get("x-ms-region");
      if (region && /^[a-z0-9 -]{1,64}$/i.test(region)) fields.msRegion = region;
    },
    httpError(text, passthrough = false) {
      if (typeof text !== "string" || text.length > 65536 || !/^\s*\{/.test(text)) return;
      let payload;
      try { payload = JSON.parse(text); } catch (error) {
        if (error instanceof SyntaxError) return;
        throw error;
      }
      upstream(payload);
      if (passthrough) downstream(payload);
    },
    snapshot() {
      // Access and deferred completion events must report the same attempt duration.
      fields.attemptLatencyMs ??= Date.now() - started;
      return { ...fields };
    }
  };
  req.upstreamAttempt = trace;
  return trace;
}
