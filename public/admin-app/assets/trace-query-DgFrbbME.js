import{i}from"./request-tracing-CHewI97D.js";var t={"15m":15,"1h":60,"24h":1440,"7d":10080};function n(n,r){let e=i(n);return e?`AzureDiagnostics
| where TimeGenerated > ago(${Object.hasOwn(t,r)?r:`7d`})
| where ResourceProvider == "MICROSOFT.COGNITIVESERVICES"
| where CorrelationId == ${JSON.stringify(e)}
| order by TimeGenerated asc`:``}export{t as n,n as t};