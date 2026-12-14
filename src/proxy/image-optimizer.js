import sharp from "sharp";
import { createImageWorkQueue } from "./image-work-queue.js";

const imageWorkQueue = createImageWorkQueue();
const preservedPngChunks = new Set(["acTL", "fcTL", "fdAT", "iCCP", "gAMA", "cHRM", "cICP", "mDCv", "cLLi"]);

function canEncodeLosslessPng(buffer, metadata) {
  if (metadata.space !== "srgb" || metadata.depth !== "uchar" || metadata.bitsPerSample !== 8 || metadata.hasProfile) return false;
  // Sharp exposes APNG as a single PNG frame and does not expose every colour chunk.
  for (let offset = 8; offset + 12 <= buffer.length;) {
    const end = offset + buffer.readUInt32BE(offset) + 12;
    if (end > buffer.length) return false;
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    if (preservedPngChunks.has(type)) return false;
    if (type === "IEND") return end === buffer.length;
    offset = end;
  }
  return false;
}

export async function optimizeInlineImage(buffer, settings = {}, context = {}) {
  const startedAt = performance.now();
  const result = (reason, output = buffer, dimensions = {}) => ({
    buffer: output,
    reason,
    inputBytes: buffer.length,
    outputBytes: output.length,
    durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
    ...dimensions
  });
  const minBytes = settings.minBytes ?? 256 * 1024;
  const clientError = () => Object.assign(new Error("client disconnected"), { code: "CLIENT_DISCONNECTED", status: 499 });
  if (context.signal?.aborted) throw clientError();
  if (buffer.length < minBytes) return result("below_threshold");
  const maxPixels = settings.maxPixels ?? 40_000_000;
  const timeoutMs = Math.max(1, Math.min(settings.timeoutMs ?? 5000, context.remainingMs ?? Infinity));
  const controller = new AbortController();
  const onAbort = () => controller.abort(clientError());
  context.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(Object.assign(new Error("Image optimization timed out"), { code: "IMAGE_OPTIMIZATION_TIMEOUT" })), timeoutMs);
  try {
    return await imageWorkQueue.run(async () => {
      controller.signal.throwIfAborted();
      const metadata = await sharp(buffer, { limitInputPixels: maxPixels }).metadata();
      controller.signal.throwIfAborted();
      const dimensions = { width: metadata.width, height: metadata.height };
      const webpMode = settings.mode === "webp";
      const losslessPng = webpMode && metadata.format === "png" && canEncodeLosslessPng(buffer, metadata);
      const supportedJpeg = metadata.format === "jpeg" && !metadata.hasAlpha;
      if ((!supportedJpeg && !losslessPng) || (metadata.pages || 1) > 1) {
        return result("preserve_format", buffer, dimensions);
      }
      if (webpMode && (metadata.width > 16383 || metadata.height > 16383)) {
        return result("preserve_dimensions", buffer, dimensions);
      }
      const requestedQuality = webpMode ? settings.webpQuality ?? 0.9 : settings.quality ?? 0.85;
      const quality = Math.round(Math.min(1, Math.max(0.6, settings.minQuality || 0, requestedQuality)) * 100);
      let pipeline = sharp(buffer, { limitInputPixels: maxPixels }).rotate();
      if (webpMode) {
        pipeline = losslessPng
          ? pipeline.webp({ lossless: true, exact: true })
          : pipeline.withIccProfile("srgb").webp({ quality, smartSubsample: true });
      } else {
        const maxSide = settings.maxLongSidePx ?? 1600;
        pipeline = pipeline
          .resize({ width: maxSide, height: maxSide, fit: "inside", withoutEnlargement: true })
          .withIccProfile("srgb")
          .jpeg({ quality, mozjpeg: settings.useMozJpeg !== false, progressive: settings.progressive === true });
      }
      const { data, info } = await pipeline
        .timeout({ seconds: Math.max(1, Math.ceil(timeoutMs / 1000)) })
        .toBuffer({ resolveWithObject: true });
      controller.signal.throwIfAborted();
      if (data.length >= buffer.length || (buffer.length - data.length) / buffer.length < (settings.minSavingsRatio ?? 0.1)) {
        return result("insufficient_savings", buffer, dimensions);
      }
      return result("optimized", data, { ...dimensions, outputWidth: info.width, outputHeight: info.height, mime: `image/${info.format}` });
    }, { signal: controller.signal, maxConcurrent: settings.maxConcurrent ?? 2, maxQueue: settings.maxQueue ?? 8 });
  } catch (error) {
    if (context.signal?.aborted || error?.code === "CLIENT_DISCONNECTED") throw clientError();
    return result(error?.code === "IMAGE_QUEUE_FULL" ? "queue_full" : controller.signal.aborted ? "timeout" : "processing_unavailable");
  } finally {
    clearTimeout(timer);
    context.signal?.removeEventListener("abort", onAbort);
  }
}