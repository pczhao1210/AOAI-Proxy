import { useEffect, useRef, useState } from "react";
import { diagnoseModel, fetchDiagnosticModels } from "../../api.js";

export const outcomes = ["ok", "failed", "warning", "skipped"];

function emptySession() {
  return { rows: [], selected: new Set(), results: new Map(), batch: null, revision: null, issue: "", loading: false };
}

function summarize(items) {
  const summary = { ok: 0, failed: 0, warning: 0, skipped: 0 };
  for (const item of items) summary[item.state]++;
  return summary;
}

async function runQueue(queue, signal, run) {
  const active = new Map();
  const image = row => row.backendRouteKey === "images/generations";
  while (!signal.aborted && (active.size || queue.length)) {
    const index = active.size < 3 ? queue.findIndex(row => ![...active.keys()].some(
      other => other.upstream === row.upstream || (image(other) && image(row))
    )) : -1;
    if (index < 0) {
      await Promise.race(active.values());
      continue;
    }
    const [row] = queue.splice(index, 1);
    active.set(row, run(row).finally(() => active.delete(row)));
  }
}

export function useModelDiagnostics(visible, loadedText, application) {
  const [session, setSession] = useState(emptySession);
  const [catalogUpdate, setCatalogUpdate] = useState(0);
  const operation = useRef(null);
  const { rows, results, batch, selected, revision } = session;
  const busy = Boolean(batch && !batch.finishedAt);

  async function refresh() {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setSession(current => ({ ...current, loading: true, issue: "" }));
    try {
      const data = await fetchDiagnosticModels(controller.signal);
      if (controller.signal.aborted) return;
      if (!data.ok || data.mode !== "static" || !Array.isArray(data.items)) throw new Error("Invalid static validation response");
      const nextRows = data.items.filter(row => row.modelStatus?.toLowerCase() !== "disabled");
      const capabilities = data.diagnostics;
      const nextRevision = capabilities?.version === 1 && capabilities.singleModel === true
        && typeof capabilities.revision === "string" && capabilities.revision;
      setSession(current => ({
        ...(nextRevision && current.revision === nextRevision ? current : emptySession()),
        rows: nextRows, loading: false, revision: nextRevision, issue: nextRevision ? "" : "upgrade"
      }));
    } catch (error) {
      if (!controller.signal.aborted) setSession({ ...emptySession(), issue: "loadError", status: error.status });
    } finally {
      if (operation.current === controller) operation.current = null;
    }
  }

  // Keep the session across page navigation, but not across configuration applications.
  useEffect(() => {
    setSession(emptySession());
    return () => {
      operation.current?.abort();
      operation.current = null;
    };
  }, [loadedText, application, catalogUpdate]);
  useEffect(() => {
    if (visible) void refresh();
  }, [visible, loadedText, application, catalogUpdate]);

  function select(ids, checked, replace = false) {
    setSession(current => {
      const next = new Set(replace ? [] : current.selected);
      for (const id of ids) checked ? next.add(id) : next.delete(id);
      return { ...current, selected: next };
    });
  }

  function stop(issue = "") {
    operation.current?.abort();
    operation.current = null;
    setSession(current => ({
      ...current, issue,
      batch: { ...current.batch, running: new Map(), finishedAt: Date.now(), stopped: true }
    }));
  }

  async function start(onlyId) {
    if (!revision || session.issue || operation.current) return;
    const queue = rows.filter(row => onlyId === undefined ? selected.has(row.modelId) : row.modelId === onlyId);
    if (!queue.length) return;
    const controller = new AbortController();
    operation.current = controller;
    const ids = new Set(queue.map(row => row.modelId));
    setSession(current => ({
      ...current, batch: { ids, startedAt: Date.now(), running: new Map(), completed: new Map() }
    }));
    await runQueue(queue, controller.signal, async ({ modelId }) => {
      const started = Date.now();
      setSession(current => ({ ...current, batch: {
        ...current.batch, running: new Map(current.batch.running).set(modelId, started)
      } }));
      let result;
      try {
        const response = await diagnoseModel(modelId, revision, controller.signal);
        if (!response.ok || response.item?.modelId !== modelId || !outcomes.includes(response.item.state)) {
          throw new Error("Invalid single-model diagnostic response");
        }
        result = response.item;
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error.payload?.code === "DIAGNOSTICS_STALE") return stop("stale");
        if ([401, 403, 404].includes(error.status)) return stop("adminError");
        result = { modelId, state: "failed", adminError: true, status: error.status, checkedAt: new Date().toISOString() };
      }
      if (controller.signal.aborted) return;
      setSession(current => {
        const running = new Map(current.batch.running);
        running.delete(modelId);
        return {
          ...current, results: new Map(current.results).set(modelId, result),
          batch: { ...current.batch, running, completed: new Map(current.batch.completed).set(modelId, result) }
        };
      });
    });
    if (controller.signal.aborted) return;
    operation.current = null;
    setSession(current => ({ ...current, batch: { ...current.batch, finishedAt: Date.now() } }));
  }

  const items = rows.map(row => {
    const id = row.modelId;
    const queued = busy && batch.ids.has(id) && !batch.completed.has(id);
    const result = queued ? null : results.get(id);
    const started = batch?.running.get(id);
    return { ...row, result, started, state: started ? "running" : result?.state || "pending" };
  });
  return {
    ...session, items, busy, select, start, stop, refresh, invalidate: () => setCatalogUpdate(value => value + 1),
    summary: { total: rows.length, ...summarize(results.values()) },
    batchSummary: batch && summarize(batch.completed.values())
  };
}
