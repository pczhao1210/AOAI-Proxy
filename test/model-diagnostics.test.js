import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { withTestContext } from "./lib/harness.js";

const headers = { "x-aoai-admin-csrf": "1" };
const post = (ctx, json, path = "/one", signal) => ctx.adminRequest(`/admin/api/models/validate${path}`, {
  method: "POST", headers, json, signal
});

test("diagnostics list is static; single-model probes use only the requested active binding and redact provider errors", async () => {
  await withTestContext(async ctx => {
    const list = await post(ctx, { probe: false }, "");
    assert.equal(list.json.diagnostics.singleModel, true);
    const { revision } = list.json.diagnostics;
    assert.ok(revision);
    assert.equal(list.json.items.find(row => row.modelId === "model-router").probeSupported, true);
    for (const json of [{}, { modelId: "" }, { modelId: ["model-router"] }, { modelId: "model-router", targetUrl: "ignored" }]) {
      assert.equal((await post(ctx, json)).status, 400);
    }
    assert.equal((await post(ctx, { modelId: "unknown" })).status, 404);
    assert.equal((await post(ctx, { modelId: "model-router", revision: "stale" })).status, 409);
    const disabled = await post(ctx, { modelId: "inactive" });
    assert.equal(disabled.json.item.state, "skipped");
    assert.equal(ctx.upstreamRequests.length, 0);

    const result = await post(ctx, { modelId: "model-router", revision });
    assert.equal(result.status, 200);
    assert.equal(ctx.upstreamRequests.length, 1);
    assert.equal(ctx.getUpstreamRequest().body.model, "model-router");
    assert.equal(ctx.getUpstreamRequest().url, "/openai/v1/chat/completions");
    assert.equal(result.json.item.state, "failed");
    assert.equal(result.json.item.probe.status, 404);
    assert.equal(result.json.item.probe.upstreamCode, "DeploymentNotFound");
    assert.ok(result.json.item.durationMs >= 0);
    assert.doesNotMatch(result.text, /test-upstream-key|private-content/);
  }, {
    configureConfig(config) {
      config.models.push({ ...config.models[0], id: "inactive", status: "disabled" });
    },
    upstreamHandler({ res }) {
      res.writeHead(404).end(JSON.stringify({ error: { code: "DeploymentNotFound", message: "api-key: test-upstream-key",
        headers: { authorization: "private-content" } } }));
      return true;
    }
  });
});

function configureSpeech(config) {
  config.upstreams.push({
    name: "speech", provider: "azure-speech", baseUrl: config.upstreams[0].baseUrl,
    auth: { mode: "apiKey", apiKey: "mock-speech-resource-key" },
    routes: { "audio/transcriptions": "/speechtotext/transcriptions:transcribe?api-version=2025-10-15" }
  });
  config.models = ["2", "2.5"].map(version => ({
    id: `voice-${version}`, pricingRef: `mai-transcribe-${version}`, targetModel: `MAI-Transcribe-${version}`, upstream: "speech"
  }));
}

test("MAI transcription is explicit, respects the media gate, sends the approved WAV and verifies recognized text", async () => {
  const audio = await readFile(new URL("../src/assets/transcription-health-check.wav", import.meta.url));
  let response = { combinedPhrases: [{ text: "Hello, this is a test." }] };
  await withTestContext(async ctx => {
    ctx.allowUpstreamApiKey("mock-speech-resource-key");
    const oldList = await post(ctx, { probe: false }, "");
    const disabled = await post(ctx, { modelId: "voice-2" });
    assert.equal(disabled.json.item.state, "skipped");
    assert.equal(disabled.json.item.probe.errorCode, "MEDIA_HTTP_DISABLED");
    const config = await ctx.readConfigFile();
    config.media = { http: { enabled: true } };
    const save = await ctx.adminRequest("/admin/api/config", { method: "PUT", headers, json: config });
    assert.equal(save.status, 200, save.text);
    const stale = await post(ctx, { modelId: "voice-2", revision: oldList.json.diagnostics.revision });
    assert.equal(stale.json.code, "DIAGNOSTICS_STALE");
    const legacy = await post(ctx, { probe: true }, "");
    assert.equal(legacy.json.summary.skipped, 2);
    const list = await post(ctx, { probe: false }, "");
    assert.ok(list.json.items.every(item => item.probeSupported));
    assert.equal(ctx.upstreamRequests.length, 0);

    for (const version of ["2", "2.5"]) {
      ctx.clearUpstreamRequests();
      const result = await post(ctx, { modelId: `voice-${version}` });
      assert.equal(result.json.item.state, "ok", result.text);
      assert.equal(result.json.item.probe.transcript, "Hello, this is a test.");
      assert.equal(result.json.item.probe.audioDurationMs, 2000);
      assert.equal(ctx.upstreamRequests.length, 1);
      const request = ctx.getUpstreamRequest();
      assert.equal(request.url, "/speechtotext/transcriptions:transcribe?api-version=2025-10-15");
      assert.equal(request.headers["ocp-apim-subscription-key"], "mock-speech-resource-key");
      assert.equal(request.headers["api-key"], undefined);
      const form = await new Response(request.rawBody, { headers: request.headers }).formData();
      assert.deepEqual(JSON.parse(form.get("definition")), {
        enhancedMode: { enabled: true, model: `MAI-Transcribe-${version}` }, locales: ["en-US"]
      });
      assert.deepEqual(Buffer.from(await form.get("audio").arrayBuffer()), audio);
    }
    response = { combinedPhrases: [] };
    assert.equal((await post(ctx, { modelId: "voice-2.5" })).json.item.state, "warning");
    response = { unrelated: true };
    const invalid = await post(ctx, { modelId: "voice-2" });
    assert.equal(invalid.json.item.state, "failed");
    assert.equal(invalid.json.item.probe.errorCode, "INVALID_SPEECH_RESULT");
    const stats = await ctx.adminRequest("/admin/api/stats");
    assert.equal(stats.json.perModel?.["voice-2"]?.requests ?? 0, 0);
    ctx.clearUpstreamRequests();
    config.upstreams.find(item => item.name === "speech").routes["audio/transcriptions"] = "/v1/audio/transcriptions";
    const updated = await ctx.adminRequest("/admin/api/config", { method: "PUT", headers, json: config });
    assert.equal(updated.status, 200, updated.text);
    const unsupported = await post(ctx, { modelId: "voice-2" });
    assert.equal(unsupported.json.item.probe.errorCode, "MODEL_VALIDATION_PROBE_UNSUPPORTED");
    assert.equal(ctx.upstreamRequests.length, 0);
  }, {
    configureConfig: configureSpeech,
    upstreamHandler({ res }) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(response));
      return true;
    }
  });
});

test("aborting a single diagnostic cancels the upstream request", { timeout: 15000 }, async () => {
  const started = Promise.withResolvers();
  const closed = Promise.withResolvers();
  await withTestContext(async ctx => {
    const controller = new AbortController();
    const request = post(ctx, { modelId: "model-router" }, "/one", controller.signal);
    await Promise.race([started.promise, request.then(result => assert.fail(result.text))]);
    controller.abort();
    await assert.rejects(request, { name: "AbortError" });
    await closed.promise;
  }, { upstreamHandler({ res }) {
    res.once("close", closed.resolve);
    started.resolve();
    return true;
  } });
});
