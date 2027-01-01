# Model Catalog, pricing sync, and billing

[English](model-catalog.en.md) | [简体中文](model-catalog.zh-CN.md) | [Docs index](../README.md)

The canonical reference for card fields and pricing semantics is the [model card guide](../../pricing/README.md).

## Model Catalog schema

Each `pricing/*.json` file is also a Model Catalog definition. Besides pricing, it can declare `aliases`, `defaultInterface`, and `protocolProfiles`. Text protocol profiles may define a reasoning parameter path, supported levels, default, aliases, validation mode, and Messages thinking types. An `images/generations` profile may define request transport matching, model removal, quality aliases, dropped parameters, and size expansion into width/height fields.

Cards follow the [canonical authoring format](../../pricing/README.md#canonical-authoring-format):
one per-million price table and a `proxyTemplate` containing only overrides.
Backend and admin loaders fill defaults while preserving explicit null opt-outs
and legacy full cards. Run `npm run cards:format` and `npm run cards:check` when
editing active cards; archives are excluded. Deploy this loader/admin upgrade
before syncing compact cards to older installations.

Catalog definitions are compiled when config is loaded or saved and after a successful remote update. Every active configured model must resolve a definition through its `pricingRef`, public ID, or target model before the candidate config or catalog can become active. Requests then reuse that immutable descriptor for routing, provider/interface selection, normalization, discovery, image adaptation, and governance pricing.

`models[].routes` is constrained by that descriptor. A route target must be one of its hosting-resolved `interfaces` or a transport target explicitly declared by its Catalog `proxyTemplate.routes`; arbitrary aliases and direct URL paths are rejected. Concrete paths belong in `upstreams[].routes`. Administrator policies may narrow behavior, but cannot route a model outside its Catalog definition. See [model route overrides](../guides/api-usage.en.md#model-route-overrides).

Catalog levels are compatibility metadata, not a global upstream capability gate. Profiles default to `validation: "passthrough"`, so an unlisted future field or level is forwarded to the real upstream unless an explicit administrator policy rejects it.

## Pricing sync

- `PRICING_SYNC_GITHUB_OWNER`: GitHub owner for pricing sync, default `pczhao1210`
- `PRICING_SYNC_GITHUB_REPO`: GitHub repository for pricing sync, default `AOAI-Proxy`
- `PRICING_SYNC_GITHUB_PATH`: repository path containing pricing JSON files, default `pricing`
- `PRICING_SYNC_GITHUB_REF`: optional branch, tag, or commit. When omitted, the proxy resolves the repository default branch through the GitHub API.
- `PRICING_SYNC_GITHUB_TOKEN`: optional GitHub token for higher API limits or private repositories

The admin Operations page can override owner, repo, path, and ref per sync request. Successful syncs persist the selected GitHub source into pricing sync metadata so the same source shows up on the next load.

When you trigger `Sync From GitHub` from `/admin`, the proxy downloads pricing JSON files into a staging directory, normalizes every definition, and compiles a candidate Model Catalog before changing active state. It then swaps the persistent directory, in-memory pricing indexes, and immutable runtime snapshot as one generation. A failed parse or compile leaves the previous directory and snapshot active. In Azure Files-style deployments, successful updates survive container replacement without rebuilding the image.

After manual edits to the active card directory, save or reload configuration to re-read the cards. The proxy activates the candidate lookup indexes and Catalog together; validation failures leave the previous generation serving requests. In-flight requests keep their original pricing, and explicit configuration prices still take precedence.

## Billing

Text billing supports [whole-request context tiers](../../pricing/README.md#whole-request-text-pricing).
JSON and SSE accounting use upstream usage (including cached input), not output
text deltas. Numeric tier boundaries must be verified; labels such as `short` and
`long` alone do not enable billing. Prices are frozen per request, and unknown
costs remain visibly incomplete rather than free. Installing this runtime
feature requires an updated container; later supported price-table updates can
use catalog sync.

Cache reads and cache writes are separate reporting dimensions. Runtime statistics
and PostgreSQL event/rollup storage retain reported write tokens and write costs;
missing write evidence or prices remain unknown instead of becoming zero. Writes
are already part of input usage and are not added to total tokens a second time.
For Chat/Responses, billed ordinary input excludes both reads and writes.
