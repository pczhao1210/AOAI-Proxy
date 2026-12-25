import{i as e}from"./request-tracing-cT0cVhfL.js";var t={"15m":15,"1h":60,"24h":1440,"7d":10080};function n(n,r){let i=e(n);return i?`AzureDiagnostics
| where TimeGenerated > ago(${Object.hasOwn(t,r)?r:`7d`})
| where ResourceProvider == "MICROSOFT.COGNITIVESERVICES"
| where CorrelationId == ${JSON.stringify(i)}
| order by TimeGenerated asc`:``}export{t as n,n as t};