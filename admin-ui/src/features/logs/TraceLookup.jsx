import { useSearchParams } from "react-router";
import toast from "react-hot-toast";
import { ATTEMPT_IDS, MAX_CORRELATION_ID_LENGTH, REQUEST_IDS } from "../../../../src/request-tracing.js";
import { buildFoundryQuery, lookupWindows } from "./trace-query.js";

async function copy(text, t) {
  try {
    if (!navigator.clipboard?.writeText) throw new Error(t("messages.clipboardUnavailable"));
    await navigator.clipboard.writeText(text);
    toast.success(t("logs.trace.copied"));
  } catch (error) {
    toast.error(error.message);
  }
}

export function TraceLookup({ filters, setFilters, t }) {
  const id = filters.lookupId?.trim() || "";
  return <div className="trace-lookup">
    <form className="trace-toolbar" key={id} onSubmit={event => {
      event.preventDefault();
      const lookupId = event.currentTarget.elements.lookup.value.trim();
      setFilters(current => ({ ...current, lookupId }));
    }}>
      <input type="search" name="lookup" aria-label={t("logs.trace.lookup", "Look up a correlation ID")}
        placeholder={t("logs.trace.placeholder", "Enter a request, APIM, x-ms or response ID…")}
        autoComplete="off" maxLength={MAX_CORRELATION_ID_LENGTH} defaultValue={id} />
      <select aria-label={t("logs.trace.time", "Lookup time range")} value={filters.lookback} onChange={event => {
        const lookback = event.target.value;
        setFilters(current => ({ ...current, lookback }));
      }}>
        <option value="">{t("logs.trace.retained", "All retained logs")}</option>
        {Object.keys(lookupWindows).map(value => <option key={value} value={value}>{value}</option>)}
      </select>
      <button type="submit">{t("ui.search", "Search")}</button>
      <button type="button" className="ghost" onClick={event => {
        event.currentTarget.form.elements.lookup.value = "";
        setFilters(current => ({ ...current, lookupId: "" }));
      }}>{t("logs.trace.clear", "Clear ID")}</button>
    </form>
    <small className="muted">{t("logs.trace.scope", "Exact, case-sensitive lookup in local logs. Open request details to copy Foundry KQL for an attempt with an APIM Request ID.")}</small>
  </div>;
}

export function TraceDetails({ entry, lookback, t }) {
  const [, setParams] = useSearchParams();
  const lookup = id => setParams(current => {
    const next = new URLSearchParams(current);
    next.delete("detail");
    next.delete("requestId");
    next.set("lookupId", id);
    return next;
  });
  const groups = [
    { fields: REQUEST_IDS, data: entry },
    ...(entry.attempts || []).map(data => ({
      fields: [...ATTEMPT_IDS, "msRegion"], data, query: buildFoundryQuery(data.apimRequestId, lookback)
    }))
  ];
  const label = key => t(`logs.trace.${key}`);
  const attemptTitle = data => [
    `${t("logs.trace.attempt")} ${data.attempt}`,
    data.upstreamStatus ? `HTTP ${data.upstreamStatus}` : data.status && `${t("logs.meta.status")}: ${data.status}`,
    data.errorCode, data.attemptLatencyMs != null && `${data.attemptLatencyMs} ms`, data.retry && t("logs.trace.retry")
  ].filter(Boolean).join(" · ");
  const copyAll = () => copy(groups.flatMap(({ fields, data }) => [
    ...(data.attempt ? [attemptTitle(data)] : []),
    ...fields.filter(key => data[key]).map(key => `${label(key)}: ${data[key]}`)
  ]).join("\n"), t);
  return <section className="trace-details">
    <div className="trace-toolbar">
      <h3>{t("logs.trace.title")}</h3>
      <button type="button" className="ghost" onClick={copyAll}>{t("logs.trace.copyAll")}</button>
    </div>
    {groups.map(({ fields, data, query }) => <div className="trace-group" key={data.attempt || "request"}>
      {data.attempt && <div className="trace-toolbar">
        <strong>{attemptTitle(data)}</strong>
        {query && <button type="button" className="ghost" title={query} onClick={() => copy(query, t)}>
          {t("logs.trace.foundryKql", "Copy Foundry KQL")}
        </button>}
      </div>}
      {fields.filter(key => data[key]).map(key => <div className="trace-row" key={key}>
        <span>{label(key)}</span>
        {key === "msRegion" ? <code>{data[key]}</code> :
          <button type="button" className="table-link" title={t("logs.trace.lookup")} onClick={() => lookup(data[key])}>{data[key]}</button>}
        <button type="button" className="ghost" aria-label={`${t("logs.trace.copy")} ${label(key)}`}
          onClick={() => copy(data[key], t)}>{t("logs.trace.copy")}</button>
      </div>)}
    </div>)}
  </section>;
}
