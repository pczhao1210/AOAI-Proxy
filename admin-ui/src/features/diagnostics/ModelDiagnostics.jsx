import { Fragment, useEffect, useState } from "react";
import { Circle, CircleCheck, CircleMinus, CircleX, LoaderCircle, TriangleAlert } from "lucide-react";
import toast from "react-hot-toast";
import { formatDateTime } from "../../utils.js";
import { outcomes } from "./use-model-diagnostics.js";

const icons = { pending: Circle, running: LoaderCircle, ok: CircleCheck, failed: CircleX, warning: TriangleAlert, skipped: CircleMinus };
const routes = { "chat/completions": "Chat", responses: "Responses", messages: "Messages", "images/generations": "Images" };
const interfaceName = (key, t) => key === "audio/transcriptions" ? t("diag.transcription") : routes[key] || key || "—";
const duration = ms => ms == null ? "—" : `${(ms / 1000).toFixed(2)} s`;

function explanation(row, t) {
  const { result, probeBlocker, messages } = row;
  if (row.state === "running") return "";
  if (result?.adminError) return t("diag.requestError");
  if (messages?.length) return `${t("diag.configuration")}: ${messages.join("; ")}`;
  const probe = result?.probe;
  const code = probe?.errorCode || probeBlocker;
  const status = probe?.status;
  const reason = probe?.upstreamCode || code;
  const http = status ? `HTTP ${status}` : "";
  const label = reason && t(`diag.reason.${reason}`, "");
  const detail = label || (status && t(`diag.http.${status}`, "")) || probe?.upstreamCode || (code && probe?.message);
  return [http, detail].filter(Boolean).join(" · ") || "";
}

function RawResult({ data, t }) {
  const text = JSON.stringify(data, null, 2);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t("logs.trace.copied"));
    } catch {
      toast.error(t("diag.copyFailed"));
    }
  }
  return <details className="diagnostic-json">
    <summary>{t("diag.json")}</summary>
    <button type="button" className="ghost" onClick={copy}>{t("logs.trace.copy")}</button>
    <pre>{text}</pre>
  </details>;
}

function DiagnosticDetails({ row, t, onEditModel, onEditChannel }) {
  const { result } = row;
  const probe = result?.probe;
  const fields = [
    [t("field.model"), row.displayName],
    [t("field.targetModel"), row.deployment],
    [t("field.upstream"), row.upstream],
    [t("logs.meta.route"), row.routeKey],
    [t("diag.backend"), row.backendRouteKey],
    [t("ops.validationCheckedAt"), result && formatDateTime(probe?.checkedAt || result.checkedAt)],
    [t("logs.meta.errorCode"), probe?.upstreamCode || probe?.errorCode]
  ];
  return <div className="diagnostic-detail">
    <dl>{fields.filter(([, value]) => value).map(([key, value]) =>
      <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
    <p>{explanation(row, t)}</p>
    {probe?.upstreamCode === "DeploymentNotFound" && <p>{t("diag.checkDeployment")}</p>}
    {probe?.audioDurationMs && <>
      <p>{t("diag.sample")}: WAV · 16 kHz · {duration(probe.audioDurationMs)} · Hello, this is a test.</p>
      <p>{t("diag.transcript")}: {probe.transcript || "—"}</p>
    </>}
    <div className="toolbar">
      <button type="button" className="ghost" onClick={() => onEditModel(row.modelId)}>{t("harness.editModel")}</button>
      <button type="button" className="ghost" onClick={() => onEditChannel(row.upstream)}>{t("harness.editUpstream")}</button>
    </div>
    {result && <RawResult data={result} t={t} />}
  </div>;
}

function Progress({ batch, summary, now, stop, t }) {
  const done = batch.completed.size;
  const total = batch.ids.size;
  const waiting = total - done - batch.running.size;
  const status = batch.stopped ? "stopped" : batch.finishedAt ? "complete" : "running";
  return <div className="diagnostic-progress">
    <div className="toolbar">
      <strong role="status">{t(`diag.${status}`)} · {done} / {total} ({Math.floor(done * 100 / total)}%)</strong>
      <span>{t("diag.elapsed")}: {duration((batch.finishedAt || now) - batch.startedAt)}</span>
      {!batch.finishedAt && <button type="button" className="ghost danger" onClick={() => stop()}>{t("diag.stop")}</button>}
    </div>
    <progress value={done} max={total} aria-label={t("diag.progress")} />
    <div className="toolbar">
      {outcomes.map(key => <span key={key}>{t(`diag.${key}`)} {summary[key]}</span>)}
      {!batch.finishedAt && <span>{t("diag.running")} {batch.running.size}</span>}
      <span>{t(batch.stopped ? "diag.unfinished" : "diag.pending")} {waiting}</span>
    </div>
    {batch.stopped && <p>{t("diag.cancelCost")}</p>}
  </div>;
}

export default function ModelDiagnostics({ session, onEditModel, onEditChannel, t }) {
  const { items, summary, selected, select, start, batch, batchSummary, stop, issue, busy, loading, refresh } = session;
  const [search, setSearch] = useState("");
  const [upstream, setUpstream] = useState("");
  const [route, setRoute] = useState("");
  const [status, setStatus] = useState("");
  const [expanded, setExpanded] = useState("");
  const [, tick] = useState(0);
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => tick(value => value + 1), 500);
    return () => clearInterval(timer);
  }, [busy]);
  const now = Date.now();
  const disabled = busy || loading || !session.revision || Boolean(issue);
  const query = search.trim().toLowerCase();
  const visible = items.filter(row => (!status || row.state === status) && (!upstream || row.upstream === upstream)
    && (!route || row.backendRouteKey === route)
    && [row.modelId, row.displayName, row.upstream].some(value => value?.toLowerCase().includes(query)));
  const checked = visible.filter(row => selected.has(row.modelId)).length;
  const hidden = selected.size - checked;
  const options = key => [...new Set(items.map(row => row[key]).filter(Boolean))];
  return <>
    <div className="diagnostic-stats">
      {["total", ...outcomes].map(key => <button type="button" className="ghost" key={key}
        aria-pressed={status === (key === "total" ? "" : key)}
        onClick={() => setStatus(key === "total" || key === status ? "" : key)}>
        <span>{t(`diag.${key}`)}</span><strong data-outcome={key}>{summary[key]}</strong>
      </button>)}
    </div>
    <div className="toolbar">
      <button type="button" onClick={() => start()} disabled={disabled || !selected.size}>{t("diag.start")} ({selected.size})</button>
      <button type="button" className="ghost" disabled={disabled || !summary.failed}
        onClick={() => select(items.filter(row => row.state === "failed").map(row => row.modelId), true, true)}>{t("diag.failedOnly")}</button>
      <button type="button" className="ghost" disabled={busy || !selected.size} onClick={() => select([], false, true)}>{t("diag.clear")}</button>
      <button type="button" className="ghost" disabled={busy || loading} onClick={refresh}>{t("diag.refresh")}</button>
      <span className="field-hint">{t("ui.probeCost")}</span>
    </div>
    <div className="table-toolbar diagnostic-filters">
      <input type="search" aria-label={t("harness.search")} placeholder={t("harness.search")} value={search}
        onChange={event => setSearch(event.target.value)} />
      <select aria-label={t("field.upstream")} value={upstream} onChange={event => setUpstream(event.target.value)}>
        <option value="">{t("diag.allUpstreams")}</option>
        {options("upstream").map(value => <option key={value}>{value}</option>)}
      </select>
      <select aria-label={t("field.status")} value={status} onChange={event => setStatus(event.target.value)}>
        <option value="">{t("ui.allStatuses")}</option>
        {Object.keys(icons).map(key => <option value={key} key={key}>{t(`diag.${key}`)}</option>)}
      </select>
      <select aria-label={t("diag.backend")} value={route} onChange={event => setRoute(event.target.value)}>
        <option value="">{t("diag.allRoutes")}</option>
        {options("backendRouteKey").map(value => <option value={value} key={value}>{interfaceName(value, t)}</option>)}
      </select>
      <span>{t("ui.selectedCount", undefined, { count: selected.size })} / {items.length}</span>
      {hidden > 0 && <strong role="status">{t("diag.hidden", undefined, { count: hidden })}</strong>}
    </div>
    {loading && <p role="status">{t("common.loading")}</p>}
    {issue && <p className="inline-error" role="alert">{t(`diag.${issue}`)} {session.status}</p>}
    {batch && <Progress batch={batch} summary={batchSummary} now={now} stop={stop} t={t} />}
    <div className="data-table diagnostic-table">
      <div className="table-scroll" tabIndex={0} role="region" aria-label={t("ops.validationTitle")}>
        <table>
          <thead><tr>
            <th><input type="checkbox" aria-label={t("ui.selectAll")} disabled={disabled || !visible.length}
              ref={box => { if (box) box.indeterminate = checked > 0 && checked < visible.length; }}
              checked={visible.length > 0 && checked === visible.length}
              onChange={event => select(visible.map(row => row.modelId), event.target.checked)} /></th>
            {["field.model", "field.upstream", "diag.backend", "field.status", "diag.elapsed", "diag.result", "ui.actions"].map(key =>
              <th key={key}>{t(key)}</th>)}
          </tr></thead>
          <tbody>{visible.map(row => {
            const id = row.modelId;
            const Icon = icons[row.state];
            const detail = explanation(row, t);
            return <Fragment key={id}>
              <tr>
                <td><input type="checkbox" aria-label={t("ui.selectRow", undefined, { name: id })} disabled={disabled}
                  checked={selected.has(id)} onChange={event => select([id], event.target.checked)} /></td>
                <td><button type="button" className="table-link" onClick={() => onEditModel(id)}>{id}</button></td>
                <td><button type="button" className="table-link" onClick={() => onEditChannel(row.upstream)}>{row.upstream}</button></td>
                <td>{interfaceName(row.backendRouteKey, t)}</td>
                <td><span className="status-pill" data-outcome={row.state}>
                  <Icon size={14} aria-hidden="true" />{t(`diag.${row.state}`)}
                </span></td>
                <td>{duration(row.started ? now - row.started : row.result?.durationMs)}</td>
                <td><span className="diagnostic-summary" title={detail}>{detail || "—"}</span></td>
                <td><div className="row-actions">
                  <button type="button" className="table-link" aria-expanded={expanded === id}
                    onClick={() => setExpanded(expanded === id ? "" : id)}>{t("ui.details")}</button>
                  <button type="button" className="ghost" disabled={disabled} onClick={() => start(id)}>
                    {t(row.result ? "diag.retry" : "diag.run")}
                  </button>
                </div></td>
              </tr>
              {expanded === id && <tr className="table-detail-row"><td colSpan={8}>
                <DiagnosticDetails row={row} onEditModel={onEditModel} onEditChannel={onEditChannel} t={t} />
              </td></tr>}
            </Fragment>;
          })}</tbody>
        </table>
        {!loading && !visible.length && <p className="empty-state">{t("ui.noRows")}</p>}
      </div>
    </div>
    {batch && <RawResult t={t} data={{
      modelIds: [...batch.ids], stopped: !!batch.stopped, startedAt: new Date(batch.startedAt),
      finishedAt: batch.finishedAt && new Date(batch.finishedAt), summary: batchSummary, items: [...batch.completed.values()]
    }} />}
  </>;
}
