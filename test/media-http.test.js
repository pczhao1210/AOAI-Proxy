import assert from "node:assert/strict";
import http from "node:http";
import { Readable } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withTestContext } from "./lib/harness.js";

test("multipart preserves JSON-typed field text and handles uploads beyond a stream buffer", { timeout: 10000 }, async () => {
  let received;
  await withTestContext(async ctx => {
    const config = await ctx.readConfigFile();
    config.media = { http: { enabled: true, maxUploadBytes: 128 * 1024, uploadTimeoutMs: 1000 } };
    const upstream = config.upstreams[0];
    upstream.routes["audio/transcriptions"] = "/v1/audio/transcriptions";
    upstream.routes["audio/translations"] = "/v1/audio/translations";
    config.models.push({ id: "transcribe", targetModel: "whisper-1", pricingRef: "whisper-1", upstream: upstream.name });
    const saved = await ctx.adminRequest("/admin/api/config", { method: "PUT", headers: { "x-aoai-admin-csrf": "1" }, json: config });
    assert.equal(saved.status, 200, saved.text);
    const jsonText = '{ "large": 9007199254740993, "format": "raw" }';
    const body = Buffer.concat([
      Buffer.from('--media-boundary\r\nContent-Disposition: form-data; name="file"; filename="clip.wav"\r\nContent-Type: audio/wav\r\n\r\n'),
      Buffer.alloc(80 * 1024, 0xfe),
      Buffer.from(`\r\n--media-boundary\r\nContent-Disposition: form-data; name="model"\r\n\r\ntranscribe\r\n--media-boundary\r\nContent-Disposition: form-data; name="definition"\r\nContent-Type: application/json\r\n\r\n${jsonText}\r\n--media-boundary--\r\n`)
    ]);
    const response = await ctx.publicRequest("/v1/audio/transcriptions", { method: "POST", body,
      headers: { "content-type": "multipart/form-data; boundary=media-boundary" } });
    assert.equal(response.status, 200, response.text);
    assert.equal(received.get("definition"), jsonText);
    assert.deepEqual(Buffer.from(await received.get("file").arrayBuffer()), Buffer.alloc(80 * 1024, 0xfe));
    const logs = await ctx.adminRequest("/admin/api/logs?view=requests&lookupId=media-transcription");
    assert.equal(logs.json.items[0].modelId, "transcribe");
    assert.equal(logs.json.items[0].attempts[0].apimRequestId, "media-transcription");
  }, { upstreamHandler: async ({ req, res, rawBody }) => {
    if (req.url !== "/v1/audio/transcriptions") return false;
    received = await new Response(rawBody, { headers: { "content-type": req.headers["content-type"] } }).formData();
    res.writeHead(200, { "content-type": "text/plain", "apim-request-id": "media-transcription" });
    res.end("transcript");
    return true;
  } });
});

test("large multipart uploads do not stall native or compatible audio and image routes", { timeout: 20000 }, async context => {
  const file = Buffer.alloc(256 * 1024, 0xfe);
  let received;
  await withTestContext(async ctx => {
    const config = await ctx.readConfigFile();
    config.media = { http: { enabled: true, maxUploadBytes: 512 * 1024, uploadTimeoutMs: 2000, maxConcurrentUploads: 1 } };
    const upstream = config.upstreams[0];
    upstream.routes["audio/transcriptions"] = "/v1/audio/transcriptions";
    config.models.push(
      { id: "gpt-transcribe", pricingRef: "gpt-4o-transcribe", upstream: upstream.name },
      { id: "mai-transcribe", targetModel: "MAI-Transcribe-2", pricingRef: "mai-transcribe-2",
        upstream: upstream.name, routes: { "audio/transcriptions": "azure-speech-transcribe" } },
      { id: "mai-edit", pricingRef: "mai-image-2.6", upstream: upstream.name }
    );
    const saved = await ctx.adminRequest("/admin/api/config", {
      method: "PUT", headers: { "x-aoai-admin-csrf": "1" }, json: config
    });
    assert.equal(saved.status, 200, saved.text);
    for (const [model, path, inputName, upstreamName, upstreamPath] of [
      ["gpt-transcribe", "/v1/audio/transcriptions", "file", "file", "/v1/audio/transcriptions"],
      ["mai-transcribe", "/v1/audio/transcriptions", "file", "audio", "/speechtotext/transcriptions:transcribe?api-version=2025-10-15"],
      ["mai-transcribe", "/v1/providers/azure-speech/mai-transcribe/transcriptions", "audio", "audio", "/speechtotext/transcriptions:transcribe?api-version=2025-10-15"],
      ["mai-edit", "/v1/images/edits", "image", "image", "/mai/v1/images/edits"]
    ]) {
      for (const chunked of [false, true]) {
        await context.test(`${path} ${model} ${chunked ? "chunked" : "content-length"}`, async () => {
          const form = new FormData();
          form.append(inputName, new Blob([file], { type: inputName === "image" ? "image/png" : "audio/wav" }), "fixture.bin");
          if (inputName === "audio") form.append("definition", JSON.stringify({ enhancedMode: { enabled: true, model: "MAI-Transcribe-2" } }));
          else form.append("model", model);
          const encoded = new Request(`${ctx.baseUrl}${path}`, { method: "POST", body: form });
          const bytes = Buffer.from(await encoded.arrayBuffer());
          const body = chunked ? Readable.from((async function* () {
            for (let offset = 0; offset < bytes.length; offset += 16384) {
              yield bytes.subarray(offset, offset + 16384);
              await delay(2);
            }
          })()) : bytes;
          ctx.clearUpstreamRequests();
          const response = await ctx.publicRequest(path, {
            method: "POST", headers: { "content-type": encoded.headers.get("content-type") }, body,
            ...(chunked ? { duplex: "half" } : {}), signal: AbortSignal.timeout(5000)
          });
          assert.equal(response.status, 200, response.text);
          assert.deepEqual(response.json, inputName === "audio"
            ? { durationMilliseconds: 1000, combinedPhrases: [{ text: "transcript" }] }
            : inputName === "image" ? { data: [] } : { text: "transcript" });
          assert.equal(ctx.upstreamRequests.length, 1);
          assert.equal(ctx.getUpstreamRequest().url, upstreamPath);
          assert.deepEqual(Buffer.from(await received.get(upstreamName).arrayBuffer()), file);
        });
      }
    }
  }, { upstreamHandler: async ({ req, res, rawBody }) => {
    received = await new Response(rawBody, { headers: { "content-type": req.headers["content-type"] } }).formData();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url.startsWith("/speechtotext/")
      ? { durationMilliseconds: 1000, combinedPhrases: [{ text: "transcript" }] }
      : req.url.includes("/images/") ? { data: [] } : { text: "transcript" }));
    return true;
  } });
});

test("multipart wire byte limits include framing for chunked uploads and release capacity", async () => {
  await withTestContext(async ctx => {
    const config = await ctx.readConfigFile();
    config.media = { http: { enabled: true, maxUploadBytes: 2048, maxConcurrentUploads: 1 } };
    config.upstreams[0].routes["audio/transcriptions"] = "/v1/audio/transcriptions";
    config.models.push({ id: "transcribe", pricingRef: "gpt-4o-transcribe", upstream: config.upstreams[0].name });
    const saved = await ctx.adminRequest("/admin/api/config", {
      method: "PUT", headers: { "x-aoai-admin-csrf": "1" }, json: config
    });
    assert.equal(saved.status, 200, saved.text);
    const prefix = Buffer.from('--wire-limit\r\nContent-Disposition: form-data; name="file"; filename="clip.wav"\r\nContent-Type: audio/wav\r\n\r\n');
    const suffix = Buffer.from('\r\n--wire-limit\r\nContent-Disposition: form-data; name="model"\r\n\r\ntranscribe\r\n--wire-limit--\r\n');
    for (const chunked of [false, true]) {
      for (const delta of [-1, 0, 1]) {
        const bytes = Buffer.concat([prefix, Buffer.alloc(2048 - prefix.length - suffix.length + delta), suffix]);
        assert.equal(bytes.length, 2048 + delta);
        ctx.clearUpstreamRequests();
        const response = await ctx.publicRequest("/v1/audio/transcriptions", {
          method: "POST", headers: { "content-type": "multipart/form-data; boundary=wire-limit" },
          body: chunked ? Readable.from([bytes]) : bytes, ...(chunked ? { duplex: "half" } : {})
        });
        assert.equal(response.status, delta > 0 ? 413 : 200, response.text);
        assert.equal(ctx.upstreamRequests.length, delta > 0 ? 0 : 1);
        if (chunked && delta > 0) assert.equal(response.json.error.code, "UPLOAD_TOO_LARGE");
      }
    }
    ctx.clearUpstreamRequests();
    const valid = new FormData();
    valid.append("file", new Blob(["audio"]), "clip.wav");
    valid.append("model", "transcribe");
    const recovered = await ctx.publicRequest("/v1/audio/transcriptions", { method: "POST", body: valid });
    assert.equal(recovered.status, 200, recovered.text);
    assert.deepEqual(recovered.json, { text: "transcript" });
    assert.equal(ctx.upstreamRequests.length, 1);
  }, { upstreamHandler: ({ res }) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ text: "transcript" }));
    return true;
  } });
});

test("multipart wire limits reject unfinished parts promptly and release upload capacity", { timeout: 15000 }, async context => {
  await withTestContext(async ctx => {
    const config = await ctx.readConfigFile();
    config.media = { http: { enabled: true, maxUploadBytes: 2048, maxConcurrentUploads: 1, uploadTimeoutMs: 10000 } };
    config.upstreams[0].routes["audio/transcriptions"] = "/v1/audio/transcriptions";
    config.models.push({ id: "transcribe", pricingRef: "gpt-4o-transcribe", upstream: config.upstreams[0].name });
    const saved = await ctx.adminRequest("/admin/api/config", {
      method: "PUT", headers: { "x-aoai-admin-csrf": "1" }, json: config
    });
    assert.equal(saved.status, 200, saved.text);
    for (const [phase, prefix] of [
      ["preamble", ""],
      ["part headers", '--partial\r\nContent-Disposition: form-data; name="'],
      ["field", '--partial\r\nContent-Disposition: form-data; name="prompt"\r\n\r\n'],
      ["file", '--partial\r\nContent-Disposition: form-data; name="file"; filename="clip.wav"\r\n\r\n']
    ]) {
      await context.test(phase, async () => {
        ctx.clearUpstreamRequests();
        const response = await new Promise((resolve, reject) => {
          const request = http.request(`${ctx.baseUrl}/v1/audio/transcriptions`, {
            method: "POST", headers: {
              authorization: "Bearer test-client-key",
              "content-type": "multipart/form-data; boundary=partial"
            }
          }, response => {
            const chunks = [];
            response.on("data", chunk => chunks.push(chunk));
            response.on("error", reject);
            response.on("end", () => {
              request.destroy();
              resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString() });
            });
          });
          request.on("error", reject);
          request.setTimeout(1500, () => request.destroy(new Error("Oversized unfinished upload did not receive a prompt rejection")));
          request.write(prefix + "a".repeat(1024), async error => {
            if (error) return request.destroy(error);
            await delay(20);
            if (!request.destroyed) request.write("a".repeat(2048));
          });
        });
        assert.equal(response.status, 413, response.text);
        assert.equal(JSON.parse(response.text).error.code, "UPLOAD_TOO_LARGE");
        assert.equal(ctx.upstreamRequests.length, 0);
        const form = new FormData();
        form.append("file", new Blob(["audio"]), "clip.wav");
        form.append("model", "transcribe");
        const recovered = await ctx.publicRequest("/v1/audio/transcriptions", { method: "POST", body: form });
        assert.equal(recovered.status, 200, recovered.text);
        assert.equal(ctx.upstreamRequests.length, 1);
      });
    }
  }, { upstreamHandler: ({ res }) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ text: "transcript" }));
    return true;
  } });
});

test("native media preserves SSE terminals and errors and releases failed streams without retries", async context => {
  let scenario = "complete";
  let wire = "";
  await withTestContext(async ctx => {
    const config = await ctx.readConfigFile();
    const upstream = config.upstreams[0];
    upstream.routes["audio/speech"] = "/openai/deployments/{deployment}/audio/speech?api-version=2025-04-01-preview";
    config.models.push({ id: "speech", targetModel: "speech-deployment", pricingRef: "gpt-4o-mini-tts", upstream: upstream.name });
    config.apiKeys[0].rateLimit = { concurrency: 1 };
    config.proxy.retries = { ...config.proxy.retries, maxRetries: 2 };
    config.media = { ...config.media, http: { enabled: true, maxResponseBytes: 1024 } };
    const saved = await ctx.adminRequest("/admin/api/config", { method: "PUT", headers: { "x-aoai-admin-csrf": "1" }, json: config });
    assert.equal(saved.status, 200, saved.text);
    for (const mode of ["complete", "cr-only", "incomplete", "http-error", "provider-error", "oversize", "complete"]) {
      await context.test(mode, async () => {
        scenario = mode;
        ctx.clearUpstreamRequests();
        const request = ctx.publicRequest("/v1/audio/speech", { method: "POST", json: {
          model: "speech", input: "Speak", voice: "alloy", stream_format: "sse"
        } });
        if (["incomplete", "oversize"].includes(mode)) await assert.rejects(request);
        else {
          const response = await request;
          assert.equal(response.status, mode === "http-error" ? 429 : 200, response.text);
          assert.equal(response.text, wire);
          if (mode === "cr-only") {
            const stats = (await ctx.adminRequest("/admin/api/stats")).json;
            assert.equal(stats.perModel.speech.media.counters.outputTokens, 8);
          }
          if (mode === "http-error") assert.equal(response.headers.get("retry-after"), "2");
        }
        assert.equal(ctx.upstreamRequests.length, 1);
        assert.equal(ctx.getUpstreamRequest().url, "/openai/deployments/speech-deployment/audio/speech?api-version=2025-04-01-preview");
        assert.equal(ctx.getUpstreamRequest().headers["api-key"], "test-upstream-key");
        const logs = await ctx.adminRequest("/admin/api/logs?event=proxy.media_failed");
        assert.equal(logs.status, 200);
      });
    }
  }, { upstreamHandler: ({ req, res }) => {
    if (!req.url.includes("/audio/speech")) return false;
    if (scenario === "http-error") {
      wire = "upstream quota reached";
      res.writeHead(429, { "content-type": "text/plain", "retry-after": "2" });
    } else if (scenario === "oversize") {
      wire = "X".repeat(2048);
      res.writeHead(200, { "content-type": "audio/mpeg" });
    } else {
      wire = ': native\r\n\r\ndata: {"type":"speech.audio.delta","audio":"AAH/"}\r\n\r\n';
      if (scenario === "complete") wire += 'data: {"type":"speech.audio.done","usage":{"input_tokens":0,"output_tokens":4}}\r\n\r\n';
      if (scenario === "cr-only") wire += 'data: {"type":"speech.audio.done","usage":{"input_tokens":0,"output_tokens":4}}\r\r';
      if (scenario === "provider-error") wire += 'event: error\r\ndata: {"type":"error","error":{"message":"failed"}}\r\n\r\n';
      res.writeHead(200, { "content-type": "text/event-stream" });
    }
    res.end(wire);
    return true;
  } });
});

test("audio multipart preserves file-before-model bytes and fields and rejects ambiguous controls", async context => {
  const audio = Buffer.from([0x52, 0x49, 0x46, 0x46, 0xff, 0x00, 0xfe, 0x81]);
  let recordedParts;
  await withTestContext(async ctx => {
    const config = await ctx.readConfigFile();
    const upstream = config.upstreams[0];
    upstream.provider = "openai";
    upstream.routes["audio/transcriptions"] = "/v1/audio/transcriptions";
    upstream.routes["audio/translations"] = "/v1/audio/translations";
    config.models.push({ id: "transcribe", targetModel: "whisper-1", pricingRef: "whisper-1", upstream: upstream.name });
    config.media = { ...config.media, http: { enabled: true, maxUploadBytes: 2048 } };
    const saved = await ctx.adminRequest("/admin/api/config", { method: "PUT", headers: { "x-aoai-admin-csrf": "1" }, json: config });
    assert.equal(saved.status, 200, saved.text);
    const makeForm = () => {
      const form = new FormData();
      form.append("file", new Blob([audio], { type: "audio/wav" }), "clip.wav");
      form.append("model", "transcribe");
      form.append("response_format", "text");
      form.append("timestamp_granularities[]", "word");
      form.append("timestamp_granularities[]", "segment");
      form.append("provider_extension", "preserved");
      return form;
    };
    for (const operation of ["transcriptions", "translations"]) {
      await context.test(operation, async () => {
        ctx.clearUpstreamRequests();
        const response = await ctx.publicRequest(`/v1/audio/${operation}`, { method: "POST", body: makeForm() });
        assert.equal(response.status, 200, response.text);
        assert.equal(response.text, "Transcribed text\n");
        assert.equal(response.headers.get("content-type"), "text/plain");
        assert.equal(ctx.upstreamRequests.length, 1);
        assert.equal(ctx.getUpstreamRequest().url, `/v1/audio/${operation}`);
        assert.deepEqual(recordedParts, [["file", "clip.wav", "audio/wav", audio], ["model", "whisper-1"],
          ["response_format", "text"], ["timestamp_granularities[]", "word"], ["timestamp_granularities[]", "segment"], ["provider_extension", "preserved"]]);
      });
    }
    for (const scenario of ["duplicate", "oversize", "unauthorized"]) {
      await context.test(scenario, async () => {
        ctx.clearUpstreamRequests();
        const form = makeForm();
        if (scenario === "duplicate") form.append("model", "another-model");
        if (scenario === "oversize") form.append("file", new Blob([Buffer.alloc(4096)]), "large.wav");
        const response = await ctx.publicRequest("/v1/audio/transcriptions", { method: "POST", body: form,
          ...(scenario === "unauthorized" ? { headers: { authorization: "Bearer invalid-key" } } : {}) });
        assert.equal(response.status, scenario === "duplicate" ? 400 : scenario === "oversize" ? 413 : 401, response.text);
        assert.equal(ctx.upstreamRequests.length, 0);
      });
    }
  }, { upstreamHandler: async ({ req, res, rawBody }) => {
    if (!req.url.startsWith("/v1/audio/")) return false;
    const form = await new Response(rawBody, { headers: { "content-type": req.headers["content-type"] } }).formData();
    recordedParts = [];
    for (const [name, value] of form) recordedParts.push(typeof value === "string" ? [name, value]
      : [name, value.name, value.type, Buffer.from(await value.arrayBuffer())]);
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("Transcribed text\n");
    return true;
  } });
});

test("native speech is opt-in and preserves binary audio, model mapping and credential isolation", async () => {
  const audio = Buffer.from([0x49, 0x44, 0x33, 0x00, 0xff, 0x81, 0x00, 0x01]);
  await withTestContext(async ctx => {
    const config = await ctx.readConfigFile();
    const upstream = config.upstreams[0];
    upstream.provider = "openai";
    upstream.headersTemplate = { "Content-Type": "application/template", "Content-Encoding": "gzip" };
    upstream.routes["audio/speech"] = "/v1/audio/speech";
    config.models.push({ id: "speech", targetModel: "gpt-4o-mini-tts", pricingRef: "gpt-4o-mini-tts", upstream: upstream.name });
    const save = async () => {
      const saved = await ctx.adminRequest("/admin/api/config", { method: "PUT", headers: { "x-aoai-admin-csrf": "1" }, json: config });
      assert.equal(saved.status, 200, saved.text);
    };
    await save();
    const body = { model: "speech", input: "Read this", voice: { id: "existing-custom-voice" }, response_format: "mp3", extension: true };
    const disabled = await ctx.publicRequest("/v1/audio/speech", { method: "POST", json: body });
    assert.equal(disabled.status, 404);
    assert.equal(ctx.upstreamRequests.length, 0);
    config.media = { ...config.media, http: { enabled: true } };
    await save();
    const response = await ctx.publicRequest("/v1/audio/speech", {
      method: "POST", json: body, headers: { "ocp-apim-subscription-key": "client-secret" }
    });
    assert.equal(response.status, 200, response.text);
    assert.equal(response.headers.get("content-type"), "audio/mpeg");
    assert.deepEqual(response.bytes, audio);
    assert.equal(ctx.upstreamRequests.length, 1);
    const request = ctx.getUpstreamRequest();
    assert.equal(request.url, "/v1/audio/speech");
    assert.equal(request.headers["content-type"], "application/json");
    assert.equal(request.headers["content-encoding"], undefined);
    assert.deepEqual(request.body, { ...body, model: "gpt-4o-mini-tts" });
    assert.equal(request.headers.authorization, "Bearer test-upstream-key");
    for (const name of ["api-key", "x-api-key", "ocp-apim-subscription-key"]) assert.equal(request.headers[name], undefined);
  }, { upstreamHandler: ({ req, res }) => {
    if (req.url !== "/v1/audio/speech") return false;
    res.writeHead(200, { "content-type": "audio/mpeg" });
    res.write(audio.subarray(0, 4));
    res.end(audio.subarray(4));
    return true;
  } });
});

test("media cancellation and idle timeout release upload reservations and governance leases", { timeout: 10000 }, async () => {
  let started;
  let closed;
  let scenario = "stall";
  await withTestContext(async ctx => {
    const config = await ctx.readConfigFile();
    const upstream = config.upstreams[0];
    upstream.routes["audio/transcriptions"] = "/v1/audio/transcriptions";
    config.models.push({ id: "transcribe", targetModel: "gpt-4o-transcribe", pricingRef: "gpt-4o-transcribe", upstream: upstream.name });
    config.apiKeys[0].rateLimit = { concurrency: 1 };
    config.media = { ...config.media, http: { enabled: true, maxUploadBytes: 2048, maxBufferedUploadBytes: 6144, maxConcurrentUploads: 1 } };
    config.proxy.timeouts = { ...config.proxy.timeouts, idleMs: 200, firstByteMs: 2000, requestMs: 5000 };
    const saved = await ctx.adminRequest("/admin/api/config", { method: "PUT", headers: { "x-aoai-admin-csrf": "1" }, json: config });
    assert.equal(saved.status, 200, saved.text);
    const makeRequest = async signal => {
      const form = new FormData();
      form.append("file", new Blob(["audio"]), "clip.wav");
      form.append("model", "transcribe");
      const encoded = new Request(`${ctx.baseUrl}/v1/audio/transcriptions`, { method: "POST", body: form });
      return ctx.publicRequest("/v1/audio/transcriptions", { method: "POST", body: Buffer.from(await encoded.arrayBuffer()),
        headers: { "content-type": encoded.headers.get("content-type") }, signal });
    };
    for (const mode of ["cancel", "timeout"]) {
      scenario = "stall";
      const upstreamStarted = new Promise(resolve => { started = resolve; });
      const upstreamClosed = new Promise(resolve => { closed = resolve; });
      const controller = new AbortController();
      const failedRequest = assert.rejects(makeRequest(controller.signal));
      await upstreamStarted;
      const blocked = await makeRequest();
      assert.equal(blocked.status, 429, blocked.text);
      if (mode === "cancel") controller.abort();
      await failedRequest;
      await upstreamClosed;
      scenario = "complete";
      const recovered = await makeRequest();
      assert.equal(recovered.status, 200, recovered.text);
      assert.equal(recovered.text, "transcript");
    }
  }, { upstreamHandler: ({ req, res }) => {
    if (req.url !== "/v1/audio/transcriptions") return false;
    res.writeHead(200, { "content-type": "text/plain" });
    if (scenario === "complete") res.end("transcript");
    else {
      res.on("close", () => closed());
      res.write("partial");
      started();
    }
    return true;
  } });
});

test("unmetered media cannot bypass token or monetary governance and uses validated opt-in limits", async () => {
  await withTestContext(async ctx => {
    const config = await ctx.readConfigFile();
    const loaded = await ctx.adminRequest("/admin/api/config");
    assert.equal(loaded.status, 200, loaded.text);
    config.media = loaded.json.media;
    assert.equal(config.media.http.enabled, false);
    assert.equal(config.media.http.maxUploadBytes, 25 * 1024 * 1024);
    const upstream = config.upstreams[0];
    upstream.routes["audio/speech"] = "/v1/audio/speech";
    config.models.push({ id: "speech", targetModel: "gpt-4o-mini-tts", pricingRef: "gpt-4o-mini-tts", upstream: upstream.name });
    config.media.http.enabled = true;
    const save = () => ctx.adminRequest("/admin/api/config", { method: "PUT", headers: { "x-aoai-admin-csrf": "1" }, json: config });
    for (const guard of ["tpm", "budget", "model"]) {
      config.apiKeys[0].rateLimit = guard === "tpm" ? { tpm: 100 } : {};
      config.apiKeys[0].budget = guard === "budget" ? { limitAmount: 1 } : {};
      config.apiKeys[0].allowedModels = guard === "model" ? ["gpt-5-mini"] : [];
      const saved = await save();
      assert.equal(saved.status, 200, saved.text);
      const rejected = await ctx.publicRequest("/v1/audio/speech", { method: "POST", json: { model: "speech", input: "Read", voice: "alloy" } });
      assert.equal(rejected.status, 403, rejected.text);
      assert.equal(rejected.json.error.code, guard === "model" ? "MODEL_ACCESS_DENIED" : "MEDIA_METERING_REQUIRED");
      assert.equal(ctx.upstreamRequests.length, 0);
    }
    config.media.http.maxUploadBytes = -1;
    const invalid = await save();
    assert.equal(invalid.status, 400, invalid.text);
  });
});

test("media native duration usage settles known cost without changing response bytes", async () => {
  const wire = '{"text":"private-transcript", "usage":{"type":"duration","seconds":60}}';
  await withTestContext(async ctx => {
    const config = await ctx.readConfigFile();
    config.media = { http: { enabled: true } };
    config.upstreams[0].routes["audio/transcriptions"] = "/v1/audio/transcriptions";
    config.upstreams[0].routes["audio/translations"] = "/v1/audio/translations";
    config.models.push({ id: "priced-transcribe", pricingRef: "whisper-1", targetModel: "whisper-1", upstream: config.upstreams[0].name,
      pricing: { currency: "USD", billingUnit: "minute", perMinute: 0.006 } });
    const saved = await ctx.adminRequest("/admin/api/config", { method: "PUT", headers: { "x-aoai-admin-csrf": "1" }, json: config });
    assert.equal(saved.status, 200, saved.text);
    const form = new FormData();
    form.append("file", new Blob(["audio"]), "clip.wav");
    form.append("model", "priced-transcribe");
    const result = await ctx.publicRequest("/v1/audio/transcriptions", { method: "POST", body: form });
    assert.equal(result.text, wire);
    const logs = await ctx.adminRequest("/admin/api/logs?event=proxy.media_completed");
    assert.match(logs.text, /"costStatus":"priced"/);
    assert.match(logs.text, /"estimatedCostAmount":0.006/);
    assert.equal(logs.text.includes("private-transcript"), false);
    const snapshot = (await ctx.adminRequest("/admin/api/stats")).json;
    const [speech] = snapshot.canonicalModels;
    assert.deepEqual([speech.canonicalModelId, speech.requests, speech.knownCostAmount, speech.channels[0].channelId],
      ["whisper-1", 1, 0.006, null]); // A legacy upstream name is not a stable channel ID.
  }, { logLevel: "info", upstreamHandler: ({ req, res }) => {
    if (req.url !== "/v1/audio/transcriptions") return false;
    res.writeHead(200, { "content-type": "application/json" }).end(wire);
    return true;
  } });
});

test("media usage observation preserves JSON wire bytes and explicit zero without logging audio or transcript", async () => {
  const wire = '{ "text":"private-transcript", "usage":{"type":"tokens","input_tokens":0,"output_tokens":0,"total_tokens":0} }';
  await withTestContext(async ctx => {
    const config = await ctx.readConfigFile();
    config.media = { http: { enabled: true } };
    config.observability.logs = { ...config.observability.logs, messageContentMode: "full" };
    config.upstreams[0].routes["audio/transcriptions"] = "/v1/audio/transcriptions";
    config.upstreams[0].routes["audio/translations"] = "/v1/audio/translations";
    config.models.push({ id: "transcribe", targetModel: "whisper-1", pricingRef: "whisper-1", upstream: config.upstreams[0].name });
    assert.equal((await ctx.adminRequest("/admin/api/config", { method: "PUT", headers: { "x-aoai-admin-csrf": "1" }, json: config })).status, 200);
    const form = new FormData();
    form.append("model", "transcribe");
    form.append("file", new Blob(["private-audio"]), "clip.wav");
    const result = await ctx.publicRequest("/v1/audio/transcriptions", { method: "POST", body: form });
    assert.equal(result.status, 200);
    assert.equal(result.text, wire);
    const logs = await ctx.adminRequest("/admin/api/logs?event=proxy.media_completed");
    assert.match(logs.text, /"usageStatus":"observed"/);
    assert.match(logs.text, /"totalTokens":0/);
    assert.equal(logs.text.includes("private-transcript"), false);
    assert.equal(logs.text.includes("private-audio"), false);
  }, { logLevel: "info", upstreamHandler: ({ req, res }) => {
    if (req.url !== "/v1/audio/transcriptions") return false;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(wire);
    return true;
  } });
});

test("forwarded media HTTP failures increment model and global error statistics", async () => {
  await withTestContext(async ctx => {
    const config = await ctx.readConfigFile();
    config.media = { http: { enabled: true } };
    config.upstreams[0].routes["audio/transcriptions"] = "/v1/audio/transcriptions";
    config.upstreams[0].routes["audio/translations"] = "/v1/audio/translations";
    config.models.push({ id: "failed-transcribe", targetModel: "whisper-1", pricingRef: "whisper-1", upstream: config.upstreams[0].name });
    const saved = await ctx.adminRequest("/admin/api/config", {
      method: "PUT", headers: { "x-aoai-admin-csrf": "1" }, json: config
    });
    assert.equal(saved.status, 200, saved.text);
    const before = (await ctx.adminRequest("/admin/api/stats")).json;
    const form = new FormData();
    form.append("file", new Blob(["audio"]), "clip.wav");
    form.append("model", "failed-transcribe");
    const result = await ctx.publicRequest("/v1/audio/transcriptions", { method: "POST", body: form });
    assert.equal(result.status, 503, result.text);
    const after = (await ctx.adminRequest("/admin/api/stats")).json;
    assert.equal(after.totals.errors, before.totals.errors + 1);
    assert.equal(after.perModel["failed-transcribe"].errors, 1);
  }, { upstreamHandler: ({ req, res }) => {
    if (req.url !== "/v1/audio/transcriptions") return false;
    res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "provider unavailable" } }));
    return true;
  } });
});

test("oversized native media SSE events fail the request without terminating the proxy", { timeout: 15000 }, async () => {
  let oversized = true;
  await withTestContext(async ctx => {
    const config = await ctx.readConfigFile();
    config.upstreams[0].routes["audio/speech"] = "/v1/audio/speech";
    config.models.push({ id: "speech", targetModel: "gpt-4o-mini-tts", pricingRef: "gpt-4o-mini-tts", upstream: config.upstreams[0].name });
    config.media = { http: { enabled: true, maxResponseBytes: 16 * 1024 * 1024 } };
    assert.equal((await ctx.adminRequest("/admin/api/config", {
      method: "PUT", headers: { "x-aoai-admin-csrf": "1" }, json: config
    })).status, 200);
    const request = () => ctx.publicRequest("/v1/audio/speech", {
      method: "POST", json: { model: "speech", input: "Speak", voice: "alloy", stream_format: "sse" }, signal: AbortSignal.timeout(5000)
    });
    await assert.rejects(request());
    assert.equal((await ctx.request("/healthz")).status, 200);
    oversized = false;
    assert.equal((await request()).status, 200);
  }, { upstreamHandler({ req, res }) {
    if (req.url !== "/v1/audio/speech") return false;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(oversized ? `data: {"type":"speech.audio.delta","audio":"${"x".repeat(8 * 1024 * 1024)}"}\n\n`
      : 'data: {"type":"speech.audio.done"}\n\n');
    return true;
  } });
});
