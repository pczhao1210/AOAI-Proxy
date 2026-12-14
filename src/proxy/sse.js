import { markErrorWithCode } from "./reliability.js";

const MAX_SSE_EVENT_BYTES = 8 * 1024 * 1024;
const LF = 0x0a;
const CR = 0x0d;
const EMPTY_BUFFER = Buffer.alloc(0);

function sseDataFromBlock(block) {
  // Most Chat chunks consist of one data line. Avoid allocating line arrays for each token.
  if (block.startsWith("data:") && block.endsWith("\n\n")
    && block.indexOf("\n") === block.length - 2 && !block.includes("\r")) {
    return block.slice(block[5] === " " ? 6 : 5, -2);
  }
  const dataLines = [];
  for (const line of block.split(/\r\n|\r|\n/)) {
    if (line === "data") {
      dataLines.push("");
    } else if (line.startsWith("data:")) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }
  return dataLines.length ? dataLines.join("\n") : null;
}

export function createSseDataParser() {
  const parser = createRawSseParser();
  function* payloads(events) {
    for (const event of events) if (event.payload != null) yield event.payload;
  }
  return {
    feed: chunk => payloads(parser.feed(chunk)),
    finish: () => payloads(parser.finish())
  };
}

export function createRawSseParser({ maxEventBytes = MAX_SSE_EVENT_BYTES } = {}) {
  let pending = EMPTY_BUFFER;
  let pendingLength = 0;
  const queue = [];
  let queuedLength = 0;
  const checkSize = length => {
    if (length > maxEventBytes) {
      throw markErrorWithCode(new Error("upstream SSE event exceeded buffer limit"), "UPSTREAM_STREAM_EVENT_TOO_LARGE");
    }
  };
  const appendPending = (buf, length = buf.length) => {
    const required = pendingLength + length;
    checkSize(required);
    if (required > pending.length) {
      const capacity = Math.min(maxEventBytes, Math.max(required, pending.length ? pending.length * 2 : 4096));
      // Own the storage rather than retaining one wrapper per fragment or a pooled slab.
      const next = Buffer.allocUnsafeSlow(capacity);
      pending.copy(next, 0, 0, pendingLength);
      pending = next;
    }
    buf.copy(pending, pendingLength, 0, length);
    pendingLength = required;
  };
  const takePending = () => {
    const raw = pending.subarray(0, pendingLength);
    // The consumer owns raw until it finishes writing; never reuse its backing buffer.
    pending = EMPTY_BUFFER;
    pendingLength = 0;
    return raw;
  };

  // Event boundaries follow WHATWG SSE: lines end in LF, CR or CRLF, and an empty line ends the event.
  // A blank-line CR at the end waits for the next byte so a split CRLF stays inside its frame.
  let lineStart = false;
  let afterCR = false;
  let boundaryCR = false;
  // Cached search results for queue[0]: null = unknown, -1 = absent. Keeps scanning linear per chunk.
  let nextLF = null;
  let nextCR = null;
  const shiftSearchCache = consumed => {
    if (nextLF !== null && nextLF !== -1) nextLF = nextLF >= consumed ? nextLF - consumed : null;
    if (nextCR !== null && nextCR !== -1) nextCR = nextCR >= consumed ? nextCR - consumed : null;
  };
  const findTerminator = (buf, pos) => {
    if (nextLF !== -1 && (nextLF === null || nextLF < pos)) nextLF = buf.indexOf(LF, pos);
    if (nextCR !== -1 && (nextCR === null || nextCR < pos)) nextCR = buf.indexOf(CR, pos);
    if (nextLF === -1) return nextCR;
    if (nextCR === -1) return nextLF;
    return Math.min(nextLF, nextCR);
  };
  const findEventEnd = buf => {
    if (boundaryCR) {
      boundaryCR = false;
      return buf[0] === LF ? 1 : 0;
    }
    for (let pos = 0; ;) {
      const terminator = findTerminator(buf, pos);
      if (terminator === -1) {
        if (pos < buf.length) lineStart = afterCR = false;
        return -1;
      }
      if (terminator > pos) lineStart = afterCR = false;
      pos = terminator + 1;
      if (buf[terminator] === LF) {
        if (afterCR) {
          afterCR = false;
        } else if (lineStart) {
          lineStart = false;
          return pos;
        } else {
          lineStart = true;
        }
        continue;
      }
      if (lineStart) {
        lineStart = afterCR = false;
        if (pos < buf.length) return buf[pos] === LF ? pos + 1 : pos;
        boundaryCR = true;
        return -1;
      }
      lineStart = afterCR = true;
    }
  };

  // Parse lazily so terminal evidence stops interpretation of trailing bytes.
  // Enforce the complete raw frame size before UTF-8 or JSON decoding.
  function* drain(final = false) {
    while (queue.length) {
      const buf = queue[0];
      const consumed = findEventEnd(buf);
      if (consumed === -1) {
        appendPending(buf);
        queuedLength -= buf.length;
        queue.shift();
        nextLF = nextCR = null;
        continue;
      }
      checkSize(pendingLength + consumed);
      let raw;
      if (pendingLength) {
        appendPending(buf, consumed);
        raw = takePending();
      } else {
        raw = buf.subarray(0, consumed);
      }
      queuedLength -= consumed;
      if (consumed < buf.length) {
        queue[0] = buf.subarray(consumed);
        shiftSearchCache(consumed);
      } else {
        queue.shift();
        nextLF = nextCR = null;
      }
      yield { raw, payload: sseDataFromBlock(raw.toString("utf8")) };
    }
    if (final) {
      boundaryCR = lineStart = afterCR = false;
    }
    if (final && pendingLength) {
      const raw = takePending();
      yield { raw, payload: sseDataFromBlock(raw.toString("utf8")) };
    }
  }

  return {
    feed(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (buf.length) {
        queue.push(buf);
        queuedLength += buf.length;
      }
      return drain();
    },
    finish: () => drain(true),
    get bufferedLength() { return pendingLength + queuedLength; }
  };
}
