import assert from "node:assert/strict";
import test from "node:test";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { maybeCompressImages } from "../src/proxy/body.js";
import { optimizeInlineImage } from "../src/proxy/image-optimizer.js";
import { createImageFixtures } from "./lib/image-fixtures.js";

const fixtures = await createImageFixtures();
const ADAPTIVE_CONFIG = { media: { inputCompression: {
  enabled: true, mode: "adaptive", minBytes: 1, minSavingsRatio: 0.1,
  maxLongSidePx: 320, quality: 0.8, outputFormat: "jpeg"
} } };
const WEBP_CONFIG = { media: { inputCompression: {
  ...ADAPTIVE_CONFIG.media.inputCompression, mode: "webp"
} } };

function chatImage(buffer, mime) {
  return { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:${mime};base64,${buffer.toString("base64")}`, detail: "high" } }] }] };
}

function pngChunk(type, data) {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

function withPngChunks(png, ...chunks) {
  return Buffer.concat([png.subarray(0, 33), ...chunks, png.subarray(33)]);
}

test("WebP mode preserves JPEG resolution and EXIF orientation with independent quality", async () => {
  for (const [fixture, width, height] of [[fixtures.photo, 640, 480], [fixtures.rotated, 480, 640]]) {
    const result = await optimizeInlineImage(fixture, WEBP_CONFIG.media.inputCompression);
    assert.equal(result.reason, "optimized");
    assert.equal(result.mime, "image/webp");
    assert.ok(result.outputBytes <= result.inputBytes * 0.9);
    const metadata = await sharp(result.buffer).metadata();
    assert.equal(metadata.format, "webp");
    assert.equal(metadata.width, width);
    assert.equal(metadata.height, height);
    assert.equal(metadata.hasProfile, true);
    assert.ok(!metadata.orientation || metadata.orientation === 1);
    const expected = await sharp(fixture).rotate().withIccProfile("srgb")
      .webp({ quality: 90, smartSubsample: true }).toBuffer();
    assert.ok(result.buffer.equals(expected), "The WebP default must not inherit legacy JPEG quality or resizing");
  }
  const lowerQuality = await optimizeInlineImage(fixtures.photo, { ...WEBP_CONFIG.media.inputCompression, webpQuality: 0.7 });
  const higherQuality = await optimizeInlineImage(fixtures.photo, { ...WEBP_CONFIG.media.inputCompression, webpQuality: 0.95 });
  assert.equal(lowerQuality.reason, "optimized");
  assert.equal(higherQuality.reason, "optimized");
  assert.ok(lowerQuality.outputBytes < higherQuality.outputBytes);
});

test("WebP mode compresses PNG losslessly including RGB underneath fully transparent pixels", async () => {
  const pixels = Buffer.alloc(64 * 64 * 4);
  for (let offset = 0; offset < pixels.length; offset += 4) {
    pixels.set([40, 180, 90, [0, 77, 255][offset / 4 % 3]], offset);
  }
  const transparent = await sharp(pixels, { raw: { width: 64, height: 64, channels: 4 } }).png({ compressionLevel: 0 }).toBuffer();
  for (const fixture of [fixtures.screenshot, fixtures.transparent, transparent]) {
    const result = await optimizeInlineImage(fixture, WEBP_CONFIG.media.inputCompression);
    assert.equal(result.reason, "optimized");
    assert.equal(result.mime, "image/webp");
    assert.ok(result.outputBytes <= result.inputBytes * 0.9);
    const before = await sharp(fixture).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const after = await sharp(result.buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.equal(after.info.width, before.info.width);
    assert.equal(after.info.height, before.info.height);
    assert.ok(before.data.equals(after.data), "Every decoded RGBA value must remain identical");
  }
});

test("WebP mode preserves animation, existing WebP and PNG color or bit-depth exceptions", async () => {
  const frameControl = Buffer.alloc(26);
  frameControl.writeUInt32BE(640, 4);
  frameControl.writeUInt32BE(200, 8);
  frameControl.writeUInt16BE(1, 20);
  frameControl.writeUInt16BE(10, 22);
  const animatedPng = withPngChunks(fixtures.screenshot,
    pngChunk("acTL", Buffer.from([0, 0, 0, 1, 0, 0, 0, 0])),
    pngChunk("fcTL", frameControl));
  assert.equal((await sharp(animatedPng).metadata()).format, "png");
  const gamma = Buffer.alloc(4);
  gamma.writeUInt32BE(100000);
  const exceptions = [
    fixtures.animated, animatedPng,
    await sharp(fixtures.photo).webp().toBuffer(),
    await sharp(fixtures.screenshot).withIccProfile("p3").png().toBuffer(),
    await sharp(fixtures.screenshot).toColourspace("rgb16").png().toBuffer(),
    withPngChunks(fixtures.screenshot, pngChunk("gAMA", gamma))
  ];
  for (const fixture of exceptions) {
    const result = await optimizeInlineImage(fixture, WEBP_CONFIG.media.inputCompression);
    assert.equal(result.reason, "preserve_format");
    assert.strictEqual(result.buffer, fixture);
  }
});

test("WebP mode applies decoded-byte thresholds and keeps MIME on fallback", async () => {
  for (const [settings, reason, mime] of [
    [{ minBytes: fixtures.photo.length + 1 }, "below_threshold", "image/jpeg"],
    [{ minBytes: fixtures.photo.length }, "optimized", "image/webp"],
    [{ minSavingsRatio: 0.999 }, "insufficient_savings", "image/jpeg"],
    [{ maxPixels: 10 }, "processing_unavailable", "image/jpeg"]
  ]) {
    const image = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: fixtures.photo.toString("base64") } };
    const body = { messages: [{ role: "user", content: [image] }] };
    const original = structuredClone(body);
    const events = [];
    await maybeCompressImages(body, { media: { inputCompression: {
      ...WEBP_CONFIG.media.inputCompression, ...settings
    } } }, "messages", { onImage: event => events.push(event) });
    assert.equal(events[0].reason, reason);
    assert.equal(image.source.media_type, mime);
    if (reason !== "optimized") assert.deepEqual(body, original);
  }
  const small = chatImage(fixtures.screenshot, "image/png");
  const original = structuredClone(small);
  await maybeCompressImages(small, { media: { inputCompression: { enabled: true, mode: "webp" } } }, "chat/completions");
  assert.deepEqual(small, original);
});

test("WebP mode updates protocol MIME and deduplicates nested tool-result images", async () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: fixtures.screenshot.toString("base64") }, cache_control: { type: "ephemeral" } };
  const duplicate = structuredClone(image);
  const body = { messages: [{ role: "user", content: [image, { type: "tool_result", tool_use_id: "call_1", content: [duplicate] }] }] };
  const events = [];
  await maybeCompressImages(body, WEBP_CONFIG, "messages", { onImage: event => events.push(event) });
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, "optimized");
  assert.equal(events[0].mime, "image/webp");
  assert.equal(image.source.media_type, "image/webp");
  assert.equal(duplicate.source.media_type, "image/webp");
  assert.equal(duplicate.source.data, image.source.data);
  assert.deepEqual(image.cache_control, { type: "ephemeral" });
  assert.equal(body.messages[0].content[1].tool_use_id, "call_1");
  assert.ok(!JSON.stringify(events).includes(image.source.data));
  const chat = chatImage(fixtures.photo, "image/jpeg");
  await maybeCompressImages(chat, WEBP_CONFIG, "chat/completions");
  const part = chat.messages[0].content[0];
  assert.ok(part.image_url.url.startsWith("data:image/webp;base64,"));
  assert.equal(part.image_url.detail, "high");
});

test("WebP mode leaves disabled processing, remote URLs, file IDs and image edits untouched", async () => {
  const disabled = chatImage(fixtures.photo, "image/jpeg");
  const snapshot = structuredClone(disabled);
  await maybeCompressImages(disabled, { media: { inputCompression: { ...WEBP_CONFIG.media.inputCompression, enabled: false } } }, "chat/completions");
  assert.deepEqual(disabled, snapshot);
  for (const [route, body] of [
    ["responses", { input: [{ role: "user", content: [
      { type: "input_image", image_url: "https://example.com/image.png", detail: "high" },
      { type: "input_image", file_id: "file-one", detail: "low" }
    ] }] }],
    ["images/edits", { image_base64: fixtures.photo.toString("base64"), mask: fixtures.transparent.toString("base64") }],
    ["images/generations", { image_url: `data:image/jpeg;base64,${fixtures.photo.toString("base64")}` }]
  ]) {
    const original = structuredClone(body);
    await maybeCompressImages(body, { media: { ...WEBP_CONFIG.media, remoteImages: { allow: true } } }, route);
    assert.deepEqual(body, original);
  }
});

test("WebP mode preserves unencodable dimensions, invalid inputs and timed-out work", async () => {
  const wide = await sharp({ create: { width: 16384, height: 1, channels: 3, background: "red" } }).jpeg().toBuffer();
  const dimensions = await optimizeInlineImage(wide, WEBP_CONFIG.media.inputCompression);
  assert.equal(dimensions.reason, "preserve_dimensions");
  assert.strictEqual(dimensions.buffer, wide);
  const invalid = Buffer.from("invalid image");
  const malformed = await optimizeInlineImage(invalid, WEBP_CONFIG.media.inputCompression);
  assert.equal(malformed.reason, "processing_unavailable");
  assert.strictEqual(malformed.buffer, invalid);
  const timedOut = await optimizeInlineImage(fixtures.photo, { ...WEBP_CONFIG.media.inputCompression, timeoutMs: 1 });
  assert.equal(timedOut.reason, "timeout");
  assert.strictEqual(timedOut.buffer, fixtures.photo);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(optimizeInlineImage(fixtures.photo, WEBP_CONFIG.media.inputCompression, { signal: controller.signal }), { code: "CLIENT_DISCONNECTED" });
});

test("adaptive images preserve lossless text and transparent inputs", async () => {
  for (const fixture of [fixtures.screenshot, fixtures.transparent]) {
    const body = chatImage(fixture, "image/png");
    const original = structuredClone(body);
    await maybeCompressImages(body, ADAPTIVE_CONFIG, "chat/completions");
    assert.ok(JSON.stringify(body) === JSON.stringify(original), "Lossless input must remain byte-identical");
  }
});

test("adaptive images below the byte threshold remain byte-identical", async () => {
  const body = chatImage(fixtures.photo, "image/jpeg");
  const original = structuredClone(body);
  await maybeCompressImages(body, { media: { inputCompression: {
    ...ADAPTIVE_CONFIG.media.inputCompression, minBytes: fixtures.photo.length + 1
  } } }, "chat/completions");
  assert.ok(JSON.stringify(body) === JSON.stringify(original), "Small images must remain byte-identical");
});

test("disabled image optimization preserves existing native payloads", async () => {
  const body = chatImage(fixtures.photo, "image/jpeg");
  const original = structuredClone(body);
  await maybeCompressImages(body, { media: { inputCompression: { enabled: false } } }, "chat/completions");
  assert.ok(JSON.stringify(body) === JSON.stringify(original), "Disabled optimization must preserve the payload");
});

test("adaptive JPEG optimization reduces bytes and applies EXIF orientation without cropping", async () => {
  const optimized = await optimizeInlineImage(fixtures.rotated, ADAPTIVE_CONFIG.media.inputCompression);
  assert.equal(optimized.reason, "optimized");
  assert.ok(optimized.outputBytes <= optimized.inputBytes * 0.9);
  const metadata = await sharp(optimized.buffer).metadata();
  assert.equal(metadata.format, "jpeg");
  assert.equal(metadata.width, 240);
  assert.equal(metadata.height, 320);
  assert.ok(!metadata.orientation || metadata.orientation === 1);
  assert.equal(metadata.hasProfile, true);
});

test("adaptive processing preserves animation, invalid inputs and decoder-limit fallbacks", async () => {
  assert.equal((await sharp(fixtures.animated).metadata()).pages, 2);
  for (const fixture of [fixtures.animated, fixtures.transparent, fixtures.screenshot, Buffer.from("invalid jpeg")]) {
    const output = await optimizeInlineImage(fixture, ADAPTIVE_CONFIG.media.inputCompression);
    assert.strictEqual(output.buffer, fixture);
    assert.notEqual(output.reason, "optimized");
  }
  const limited = await optimizeInlineImage(fixtures.photo, { ...ADAPTIVE_CONFIG.media.inputCompression, maxPixels: 10 });
  assert.equal(limited.reason, "processing_unavailable");
  assert.strictEqual(limited.buffer, fixtures.photo);
});

test("adaptive processing retains original bytes when savings are insufficient", async () => {
  const result = await optimizeInlineImage(fixtures.photo, { ...ADAPTIVE_CONFIG.media.inputCompression, minSavingsRatio: 0.999 });
  assert.equal(result.reason, "insufficient_savings");
  assert.strictEqual(result.buffer, fixtures.photo);
});

test("adaptive Messages optimization keeps MIME, cache controls and per-request deduplication", async () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: fixtures.photo.toString("base64") }, cache_control: { type: "ephemeral" } };
  const body = { messages: [{ role: "user", content: [image, structuredClone(image)] }] };
  const events = [];
  await maybeCompressImages(body, ADAPTIVE_CONFIG, "messages", { onImage: event => events.push(event) });
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, "optimized");
  assert.ok(!JSON.stringify(events).includes(image.source.data));
  assert.equal(image.source.media_type, "image/jpeg");
  assert.deepEqual(image.cache_control, { type: "ephemeral" });
  assert.equal(body.messages[0].content[1].source.data, image.source.data);
  assert.ok(Buffer.from(image.source.data, "base64").length < fixtures.photo.length);
});

test("adaptive processing observes cancellation before doing work", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(optimizeInlineImage(fixtures.photo, ADAPTIVE_CONFIG.media.inputCompression, { signal: controller.signal }), { code: "CLIENT_DISCONNECTED" });
});

test("explicit image count and aggregate budgets apply with compression disabled", async () => {
  const body = chatImage(Buffer.alloc(3), "image/png");
  body.messages[0].content.push(structuredClone(body.messages[0].content[0]));
  for (const [inlineImages, code] of [
    [{ maxImages: 1 }, "IMAGE_COUNT_LIMIT_EXCEEDED"],
    [{ maxTotalBytes: 5 }, "INLINE_IMAGES_TOTAL_TOO_LARGE"]
  ]) {
    await assert.rejects(maybeCompressImages(structuredClone(body), {
      media: { inputCompression: { enabled: false }, inlineImages }
    }, "chat/completions"), { code });
  }
  const original = structuredClone(body);
  await maybeCompressImages(body, { media: { inputCompression: { enabled: false }, inlineImages: { maxImages: 2, maxTotalBytes: 6 } } }, "chat/completions");
  assert.deepEqual(body, original);
});

test("explicit image count includes Responses file IDs without URL checks or encoding", async () => {
  const body = { input: [{ role: "user", content: [
    { type: "input_image", file_id: "file-one", detail: "high" },
    { type: "input_image", file_id: "file-two", detail: "low" }
  ] }] };
  await assert.rejects(maybeCompressImages(structuredClone(body), {
    media: { ...ADAPTIVE_CONFIG.media, inlineImages: { maxImages: 1 } }
  }, "responses"), { code: "IMAGE_COUNT_LIMIT_EXCEEDED" });
  const original = structuredClone(body);
  await maybeCompressImages(body, { media: { ...ADAPTIVE_CONFIG.media, inlineImages: { maxImages: 2 } } }, "responses");
  assert.deepEqual(body, original);
});

test("adaptive time budget falls back to original bytes", async () => {
  const result = await optimizeInlineImage(fixtures.photo, { ...ADAPTIVE_CONFIG.media.inputCompression, timeoutMs: 1 });
  assert.equal(result.reason, "timeout");
  assert.strictEqual(result.buffer, fixtures.photo);
});

test("preserve mode, remote URLs and image editing fields are never reencoded", async () => {
  const body = chatImage(fixtures.photo, "image/jpeg");
  const original = JSON.stringify(body);
  await maybeCompressImages(body, { media: { inputCompression: { enabled: true, mode: "preserve" } } }, "chat/completions");
  assert.equal(JSON.stringify(body) === original, true);
  const remote = { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/image?signature=private", detail: "high" } }] }] };
  const events = [];
  const before = structuredClone(remote);
  await maybeCompressImages(remote, { media: { ...ADAPTIVE_CONFIG.media, remoteImages: { allow: true } } }, "chat/completions", { onImage: event => events.push(event) });
  assert.deepEqual(remote, before);
  assert.deepEqual(events, [{ reason: "remote_passthrough" }]);
  const editing = { image_base64: fixtures.photo.toString("base64"), mask: fixtures.transparent.toString("base64") };
  const snapshot = JSON.stringify(editing);
  await maybeCompressImages(editing, ADAPTIVE_CONFIG, "images/edits");
  assert.equal(JSON.stringify(editing) === snapshot, true);
});