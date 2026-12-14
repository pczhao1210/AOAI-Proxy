export function buildContentSnapshotFields(prefix, snapshot) {
  return {
    [`${prefix}Preview`]: snapshot.preview,
    [`${prefix}BodyJson`]: snapshot.bodyJson,
    [`${prefix}Bytes`]: snapshot.bytes,
    [`${prefix}Sha256`]: snapshot.sha256,
    [`${prefix}Truncated`]: snapshot.truncated,
    [`${prefix}MessageCount`]: snapshot.messageCount,
    [`${prefix}ToolCount`]: snapshot.toolCount,
    [`${prefix}ItemCount`]: snapshot.itemCount
  };
}

export function estimateLocalTokensFromBytes(value) {
  const bytes = Number(value);
  return Number.isFinite(bytes) && bytes > 0 ? Math.max(1, Math.ceil(bytes / 4)) : 0;
}

export function estimateSemanticTextBytes(value) {
  const visited = new WeakSet();
  let totalBytes = 0;

  const visit = (current, key = "", parentType = "") => {
    if (typeof current === "string") {
      const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      const mediaValue = /(?:image|audio|file|blob|bytes|base64|b64)/.test(normalizedKey)
        || /(?:image|audio|file|screenshot)/.test(parentType);
      const encodedValue = /^data:[^,]*;base64,/i.test(current)
        || (
          current.length >= 256
          && current.length % 4 === 0
          && !/\s/.test(current)
          && /^[A-Za-z0-9+/_-]+={0,2}$/.test(current)
        );
      if (!mediaValue && !encodedValue) totalBytes += Buffer.byteLength(current, "utf8");
      return;
    }
    if (!current || typeof current !== "object" || visited.has(current)) return;
    visited.add(current);
    const currentType = typeof current.type === "string" ? current.type.toLowerCase() : parentType;
    for (const [childKey, childValue] of Object.entries(current)) {
      visit(childValue, childKey, currentType);
    }
  };

  visit(value);
  return totalBytes;
}

export function createStreamContentCollector(maxPayloadBytes) {
  const configuredLimit = Number(maxPayloadBytes);
  const limit = Number.isInteger(configuredLimit) && configuredLimit > 0
    ? Math.min(configuredLimit, 10 * 1024 * 1024)
    : 102400;
  let captured = "";
  let capturedBytes = 0;
  let observedBytes = 0;
  let truncated = false;
  let lastKind = "";

  return {
    append(value, kind = "text") {
      if (typeof value !== "string" || !value) return;
      const separator = kind === "tool" && lastKind !== "tool" ? "\n[tool]\n" : "";
      const bytes = separator.length + Buffer.byteLength(value);
      observedBytes += bytes;
      lastKind = kind;
      if (truncated) return;
      const remaining = limit - capturedBytes;
      if (bytes <= remaining) {
        captured += separator + value;
        capturedBytes += bytes;
        return;
      }
      truncated = true;
      if (!remaining) return;
      // Buffer.write stops at a complete UTF-8 character, including a literal U+FFFD.
      const tail = Buffer.allocUnsafe(remaining);
      const written = tail.write(separator + value);
      captured += tail.toString("utf8", 0, written);
      capturedBytes += written;
    },
    finish() {
      return {
        payload: { output: [{ type: "stream_text", text: captured }] },
        observedBytes,
        capturedBytes,
        truncated
      };
    }
  };
}
