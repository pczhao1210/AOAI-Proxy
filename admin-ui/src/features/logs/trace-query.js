import { traceValue } from "../../../../src/request-tracing.js";

export const lookupWindows = { "15m": 15, "1h": 60, "24h": 1440, "7d": 10080 };

export function buildFoundryQuery(apimRequestId, lookback) {
  const id = traceValue(apimRequestId);
  if (!id) return "";
  const range = Object.hasOwn(lookupWindows, lookback) ? lookback : "7d";
  return `AzureDiagnostics
| where TimeGenerated > ago(${range})
| where ResourceProvider == "MICROSOFT.COGNITIVESERVICES"
| where CorrelationId == ${JSON.stringify(id)}
| order by TimeGenerated asc`;
}
