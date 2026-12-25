let configRevision = "";

async function readJson(response) {
  const text = await response.text();
  let json = {};
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      if (response.ok) throw new Error("The server returned invalid JSON.");
      json = {};
    }
  }
  if (!response.ok) {
    const errorValue = json?.error;
    const message = (typeof errorValue === "string" ? errorValue : errorValue?.message)
      || json?.message
      || text?.slice(0, 500)
      || response.statusText
      || "Request failed";
    const error = new Error(message);
    error.payload = json;
    error.status = response.status;
    throw error;
  }
  return json;
}

export function getAdminBasePath() {
  if (typeof window === "undefined") return "/admin";
  const injected = document.querySelector('meta[name="aoai-admin-base"]')?.getAttribute("content");
  if (injected?.startsWith("/") && !injected.startsWith("//")) return injected.replace(/\/+$/, "") || "/admin";
  const pathname = window.location?.pathname || "/admin/";
  if (pathname === "/admin" || pathname.startsWith("/admin/")) return "/admin";
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed || "/admin";
}

function adminApiUrl(path) {
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${getAdminBasePath()}/api${suffix}`;
}

function adminFetch(path, options = {}) {
  const method = String(options.method || "GET").toUpperCase();
  const headers = {
    ...(method === "GET" || method === "HEAD" ? {} : { "x-aoai-admin-csrf": "1" }),
    ...(options.headers || {})
  };
  return fetch(adminApiUrl(path), {
    ...options,
    headers
  });
}

export async function fetchConfig() {
  const response = await fetch(adminApiUrl("/config"));
  const config = await readJson(response);
  configRevision = response.headers.get("etag") || "";
  return config;
}

export async function fetchLatestConfig() {
  const response = await adminFetch("/config/latest");
  return { config: await readJson(response), activeRevision: response.headers.get("x-aoai-active-config-revision") || "" };
}

export async function fetchConfigHistory(id) {
  return readJson(await adminFetch(`/config/history${id ? `/${encodeURIComponent(id)}` : ""}`));
}

export async function rollbackConfiguration(id) {
  const response = await adminFetch(`/config/history/${encodeURIComponent(id)}/rollback`, {
    method: "POST", headers: configRevision ? { "If-Match": configRevision } : {}
  });
  const result = await readJson(response);
  configRevision = response.headers.get("etag") || configRevision;
  return result;
}

export async function retryConfigurationApplication(stage) {
  return readJson(await adminFetch("/config/apply", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(configRevision ? { "If-Match": configRevision } : {}) },
    body: JSON.stringify({ stage })
  }));
}

export async function fetchApiKeySecret(id) {
  return readJson(await adminFetch("/keys/reveal", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id })
  }));
}

export async function saveConfig(config) {
  const response = await adminFetch("/config", {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      ...(configRevision ? { "If-Match": configRevision } : {})
    },
    body: JSON.stringify(config)
  });
  const result = await readJson(response);
  configRevision = response.headers.get("etag") || configRevision;
  return result;
}

export async function reloadConfig({ discardPendingDatabaseSync = false, expectedRevision = configRevision } = {}) {
  const response = await adminFetch("/reload", {
    method: "POST",
    ...(discardPendingDatabaseSync ? {
      headers: { "Content-Type": "application/json", ...(expectedRevision ? { "If-Match": expectedRevision } : {}) },
      body: JSON.stringify({ discardPendingDatabaseSync: true })
    } : {})
  });
  const result = await readJson(response);
  configRevision = response.headers.get("etag") || "";
  return result;
}

export async function fetchRuntime() {
  return readJson(await fetch(adminApiUrl("/runtime")));
}

export async function syncRuntime() {
  return readJson(await adminFetch("/runtime/sync", { method: "POST" }));
}

export async function resetModelStats() {
  return readJson(await adminFetch("/stats/models/reset", { method: "POST" }));
}

export async function fetchDatabaseConfig() {
  return readJson(await fetch(adminApiUrl("/database/config")));
}

export async function testDatabaseConnection(payload = {}) {
  return readJson(await adminFetch("/database/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  }));
}

export async function initializeLogAnalytics(payload = {}) {
  return readJson(await adminFetch("/log-analytics/initialize", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  }));
}

export async function fetchPricingLibrary() {
  return readJson(await fetch(adminApiUrl("/pricing-library")));
}

export async function fetchDiagnosticModels(signal) {
  return readJson(await adminFetch("/models/validate", {
    method: "POST", signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ probe: false })
  }));
}

export async function diagnoseModel(modelId, revision, signal) {
  return readJson(await adminFetch("/models/validate/one", {
    method: "POST", signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ modelId, revision })
  }));
}

export async function fetchHarnessEligibility(config, { signal } = {}) {
  return readJson(await adminFetch("/harness/eligibility", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal,
    body: JSON.stringify({ config })
  }));
}

export async function fetchCopilotStatus(channelId, { profile, credentialRef, operationId }, signal) {
  const query = new URLSearchParams({ profile });
  if (credentialRef) query.set("credentialRef", credentialRef);
  if (operationId) query.set("operationId", operationId);
  return readJson(await adminFetch(`/copilot/${encodeURIComponent(channelId)}/status?${query}`, { cache: "no-store", signal }));
}

export async function runCopilotAction(channelId, action, { profile, credentialRef, operationId }, signal) {
  return readJson(await adminFetch(`/copilot/${encodeURIComponent(channelId)}/${action}`, {
    method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" }, signal,
    body: JSON.stringify({ profile, ...(credentialRef && { credentialRef }), ...(operationId && { operationId }) })
  }));
}

export async function discoverOpenAIChannel(channelId, signal) {
  return readJson(await adminFetch(`/channels/${encodeURIComponent(channelId)}/discover`, {
    method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" }, signal, body: "{}"
  }));
}

export async function syncPricingLibrary(source = {}) {
  return readJson(await adminFetch("/pricing-library/sync", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(source)
  }));
}

export async function fetchStats(params = {}) {
  const search = new URLSearchParams();
  ["keyId", "timeRange"].forEach((key) => {
    const value = params[key];
    if (value != null && value !== "") {
      search.set(key, String(value));
    }
  });
  const query = search.toString();
  const url = adminApiUrl("/stats");
  return readJson(await fetch(query ? `${url}?${query}` : url));
}

export async function fetchLogs(params = {}) {
  const search = new URLSearchParams();
  if (params.view) search.set("view", String(params.view));
  if (params.outcome) search.set("outcome", String(params.outcome));
  if (Array.isArray(params.level) && params.level.length > 0) {
    search.set("level", params.level.join(","));
  }
  ["event", "excludeEvent", "modelId", "keyId", "requestId", "lookupId", "keyword", "since", "limit", "recordSource", "connectionId", "operationId", "configRevision"].forEach((key) => {
    const value = params[key];
    if (value != null && value !== "") {
      search.set(key, String(value));
    }
  });
  const query = search.toString();
  const url = adminApiUrl("/logs");
  return readJson(await fetch(query ? `${url}?${query}` : url));
}

export async function fetchCaddyStatus() {
  return readJson(await fetch(adminApiUrl("/caddy/status")));
}

export async function verifyAad() {
  return readJson(await adminFetch("/verify-aad", { method: "POST" }));
}

export async function restartService() {
  return readJson(await adminFetch("/restart", { method: "POST" }));
}

export async function sendProxyRequest(endpoint, payload, apiKey) {
  return fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: apiKey ? `Bearer ${apiKey}` : ""
    },
    body: JSON.stringify(payload)
  });
}
