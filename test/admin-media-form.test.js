import assert from "node:assert/strict";
import test from "node:test";
import { fireEvent, renderWorkspace, setupWorkspaceFormTests } from "./lib/admin-workspace-form.js";
import { formatEstimatedCost } from "../admin-ui/src/utils.js";

setupWorkspaceFormTests();

test("media reference costs show the settled USD subtotal without unknown-fee suffixes", () => {
  assert.equal(formatEstimatedCost({ estimatedCostAmount: 0 }), "0.0000 USD");
  assert.equal(formatEstimatedCost({ estimatedCostAmount: 0.006, media: { costAmounts: { USD: 0.006 }, unknownCostRequests: 0 } }), "0.0060 USD");
  const stats = { estimatedCostAmount: 0.008, estimatedCostCurrency: "EUR", media: { costAmounts: { USD: 0.008 }, unknownCostRequests: 1 } };
  assert.equal(formatEstimatedCost(stats), "0.0080 USD");
  assert.equal(formatEstimatedCost(stats, () => "unpriced"), "0.0080 USD");
});

function mediaConfig({ enabled = true, mode = "adaptive", remote = false, generation = false } = {}) {
  return { routing: { routeProfiles: { imageGenerations: { enabled: generation } } }, media: {
    inputCompression: {
      enabled, mode, maxLongSidePx: 1600, quality: 0.85, minQuality: 0.1, outputFormat: "jpeg",
      minBytes: 0, minSavingsRatio: 0, maxPixels: 40000000, maxConcurrent: 2, maxQueue: 0, timeoutMs: 5000,
      progressive: false, useMozJpeg: true
    },
    remoteImages: { allow: remote, allowedHosts: ["images.example"], allowedMimeTypes: ["image/png"] },
    inlineImages: { maxBase64Bytes: 20971520, maxImages: 0, maxTotalBytes: 0, logPreviewChars: 0, redactInLogs: true },
    generation: { defaultModel: "image-model", maxImages: 4 }
  } };
}

test("media form keeps its navigation anchor, accordion group and five mode states", () => {
  const view = renderWorkspace(mediaConfig({ enabled: false }));
  assert.equal(view.section.tagName, "DETAILS");
  assert.equal(view.section.dataset.accordionGroup, "workspace-sections");
  assert.ok(view.section.classList.contains("accordion-section"));
  assert.equal(view.section.querySelectorAll(".form-grid").length, 1);
  assert.equal(view.section.querySelectorAll(".checkbox-row").length, 1);
  for (const scenario of [
    { enabled: false, mode: "adaptive", selector: false, quality: false, output: false, adaptive: false },
    { enabled: true, mode: "legacy", selector: true, quality: true, output: true, adaptive: false },
    { enabled: true, mode: "preserve", selector: true, quality: false, output: false, adaptive: false },
    { enabled: true, mode: "adaptive", selector: true, quality: true, output: false, adaptive: true },
    { enabled: true, mode: "webp", selector: true, quality: false, output: false, adaptive: true }
  ]) {
    view.updateConfig(mediaConfig(scenario));
    for (const [label, present] of [
      ["Compression Mode", scenario.selector], ["Quality", scenario.quality],
      ["Output Format", scenario.output], ["Minimum Input Bytes", scenario.adaptive]
    ]) assert.equal(!!view.fields.queryByLabelText(label, { exact: true }), present, `${scenario.mode}: ${label}`);
    assert.ok(view.fields.getByLabelText("Inline Max Base64 Bytes"));
    assert.equal(view.section.querySelectorAll('input[type="checkbox"]').length, scenario.mode === "webp" ? 5 : 7);
  }
  assert.deepEqual(view.changes, []);
});

test("WebP form exposes its own quality and budgets without mutating hidden JPEG settings", () => {
  const config = mediaConfig({ mode: "legacy" });
  const original = structuredClone(config);
  const view = renderWorkspace(config);
  fireEvent.change(view.fields.getByLabelText("Compression Mode"), { target: { value: "webp" } });
  assert.deepEqual(view.changes, [["media.inputCompression.mode", "webp"]]);
  assert.equal(view.fields.getByLabelText("WebP Quality (JPEG Inputs)").value, "0.9");
  assert.equal(view.fields.getByLabelText("Queue Capacity").value, "0");
  assert.equal(view.fields.queryByLabelText("Max Long Side px"), null);
  assert.equal(view.fields.queryByLabelText("Output Format"), null);
  assert.equal(view.fields.queryByLabelText("Progressive"), null);
  assert.equal(view.fields.queryByLabelText("Prefer mozjpeg"), null);
  assert.ok(view.fields.getByText(/without resizing/));
  fireEvent.change(view.fields.getByLabelText("WebP Quality (JPEG Inputs)"), { target: { value: "0.95" } });
  assert.deepEqual(view.changes.at(-1), ["media.inputCompression.webpQuality", 0.95]);
  fireEvent.change(view.fields.getByLabelText("Compression Mode"), { target: { value: "legacy" } });
  assert.equal(view.fields.getByLabelText("Quality", { exact: true }).value, "0.85");
  assert.equal(view.fields.getByLabelText("Max Long Side px").value, "1600");
  assert.equal(view.fields.getByLabelText("Output Format").value, "jpeg");
  fireEvent.change(view.fields.getByLabelText("Compression Mode"), { target: { value: "webp" } });
  assert.equal(view.fields.getByLabelText("WebP Quality (JPEG Inputs)").value, "0.95");
  assert.deepEqual(config, original);
});

test("media form preserves numeric zeros and maps adaptive inputs to exact configuration paths", () => {
  const view = renderWorkspace(mediaConfig());
  const fields = [
    ["Minimum Input Bytes", "minBytes", "0", 0],
    ["Minimum Savings Ratio", "minSavingsRatio", "0", 0],
    ["Decode Pixel Limit", "maxPixels", "40000000", 12000000],
    ["Concurrent Encoders", "maxConcurrent", "2", 3],
    ["Queue Capacity", "maxQueue", "0", 0],
    ["Preparation Budget ms", "timeoutMs", "5000", 6000]
  ];
  for (const [label, field, initial, expected] of fields) {
    const input = view.fields.getByLabelText(label, { exact: true });
    assert.equal(input.value, initial);
    fireEvent.change(input, { target: { value: "9" } });
    fireEvent.change(input, { target: { value: String(expected) } });
    assert.deepEqual(view.changes.at(-1), [`media.inputCompression.${field}`, expected]);
  }
  for (const [label, path] of [
    ["Image Count Limit (0 = unlimited)", "media.inlineImages.maxImages"],
    ["Total Inline Bytes (0 = unlimited)", "media.inlineImages.maxTotalBytes"]
  ]) {
    const input = view.fields.getByLabelText(label, { exact: true });
    assert.equal(input.value, "0");
    fireEvent.change(input, { target: { value: "5" } });
    fireEvent.change(input, { target: { value: "" } });
    assert.deepEqual(view.changes.at(-1), [path, 0]);
  }
});

test("media mode changes preserve hidden settings and use the existing update callback", () => {
  const config = mediaConfig({ mode: "legacy" });
  const original = structuredClone(config);
  const view = renderWorkspace(config);
  fireEvent.change(view.fields.getByLabelText("Compression Mode"), { target: { value: "adaptive" } });
  assert.deepEqual(view.changes, [["media.inputCompression.mode", "adaptive"]]);
  view.updateConfig({ ...config, media: { ...config.media, inputCompression: { ...config.media.inputCompression, mode: "adaptive" } } });
  assert.equal(view.fields.getByLabelText("Queue Capacity").value, "0");
  view.updateConfig(config);
  assert.equal(view.fields.getByLabelText("Output Format").value, "jpeg");
  assert.deepEqual(config, original);
});

test("remote and generation fields retain their independent visibility and list parsing", () => {
  const view = renderWorkspace(mediaConfig());
  assert.equal(view.fields.queryByLabelText("Remote Allowed Hosts"), null);
  assert.equal(view.fields.queryByLabelText("Default Generation Model"), null);
  view.updateConfig(mediaConfig({ remote: true }));
  assert.ok(view.fields.getByLabelText("Remote Allowed Hosts"));
  assert.equal(view.fields.queryByLabelText("Default Generation Model"), null);
  view.updateConfig(mediaConfig({ generation: true }));
  assert.equal(view.fields.queryByLabelText("Remote Allowed Hosts"), null);
  assert.ok(view.fields.getByLabelText("Default Generation Model"));
  view.updateConfig(mediaConfig({ remote: true, generation: true }));
  for (const [label, path, value, expected] of [
    ["Remote Allowed Hosts", "media.remoteImages.allowedHosts", " first.example, second.example ", ["first.example", "second.example"]],
    ["Remote Allowed MIME Types", "media.remoteImages.allowedMimeTypes", "image/jpeg, image/png", ["image/jpeg", "image/png"]],
    ["Allowed Sizes", "media.generation.allowedSizes", "1024x1024, 1024x1536", ["1024x1024", "1024x1536"]],
    ["Allowed Quality Modes", "media.generation.allowedQualityModes", "high, auto", ["high", "auto"]],
    ["Default Generation Model", "media.generation.defaultModel", "new-model", "new-model"]
  ]) {
    fireEvent.change(view.fields.getByLabelText(label, { exact: true }), { target: { value } });
    assert.deepEqual(view.changes.at(-1), [path, expected]);
  }
});

test("media switches retain their exact boolean configuration paths", () => {
  const view = renderWorkspace(mediaConfig());
  for (const [label, path] of [
    ["Enable Input Compression", "media.inputCompression.enabled"],
    ["Progressive", "media.inputCompression.progressive"],
    ["Prefer mozjpeg", "media.inputCompression.useMozJpeg"],
    ["Allow Remote Images", "media.remoteImages.allow"],
    ["Enable HTTP Audio and Image Edits", "media.http.enabled"],
    ["Enable Realtime WebSocket", "media.realtime.enabled"],
    ["Enable WebRTC Setup and Control", "media.webrtc.enabled"]
  ]) {
    const checkbox = view.fields.getByLabelText(label, { exact: true });
    const expected = !checkbox.checked;
    fireEvent.click(checkbox);
    assert.deepEqual(view.changes.at(-1), [path, expected]);
  }
});

test("media form makes forced redaction read-only and uses the single routing image gate", () => {
  const config = mediaConfig({ generation: false });
  config.media.inlineImages.redactInLogs = false;
  const view = renderWorkspace(config);
  assert.equal(view.fields.queryByLabelText("Redact Inline Image Logs"), null);
  assert.equal(view.fields.queryByLabelText("Enable Image Generation Route"), null);
  assert.ok(view.fields.getByText(/always redacted from logs/));
  assert.ok(view.fields.getByText(/controlled by Enable image generations/));
  assert.equal(view.fields.queryByLabelText("Default Generation Model"), null);
  view.updateConfig(mediaConfig({ generation: true }));
  assert.equal(view.fields.getByLabelText("Default Generation Model").value, "image-model");
  assert.deepEqual(view.changes, []);
});

test("audio transport limits retain hidden settings and require confirmation for provider credential export", context => {
  const config = mediaConfig({ enabled: false });
  config.media.http = { enabled: false, maxUploadBytes: 4096 };
  config.media.realtime = { enabled: true, idleTimeoutMs: 90000 };
  config.media.webrtc = { enabled: true, allowClientSecrets: false };
  const view = renderWorkspace(config);
  assert.equal(view.fields.queryByLabelText("HTTP Upload Limit Bytes"), null);
  assert.equal(view.fields.getByLabelText("Realtime Idle Timeout ms").value, "90000");
  assert.equal(view.fields.getByLabelText("Client Secret TTL Seconds").value, "60");
  fireEvent.change(view.fields.getByLabelText("Realtime Idle Timeout ms"), { target: { value: "60000" } });
  assert.deepEqual(view.changes.at(-1), ["media.realtime.idleTimeoutMs", 60000]);
  const confirm = context.mock.method(window, "confirm", () => false);
  const before = view.changes.length;
  fireEvent.click(view.fields.getByLabelText("Export Upstream Client Secrets"));
  assert.equal(view.changes.length, before);
  confirm.mock.mockImplementation(() => true);
  fireEvent.click(view.fields.getByLabelText("Export Upstream Client Secrets"));
  assert.deepEqual(view.changes.at(-1), ["media.webrtc.allowClientSecrets", true]);
  fireEvent.click(view.fields.getByLabelText("Enable HTTP Audio and Image Edits"));
  assert.equal(view.fields.getByLabelText("HTTP Upload Limit Bytes").value, "4096");
});