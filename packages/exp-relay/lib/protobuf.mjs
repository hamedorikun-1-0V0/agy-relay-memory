// Safe, zero-dependency Protobuf wire reader (64-bit BigInt varint with strict bounds checking).
// Shared across exp-relay token telemetry and chat-history-mcp native fork summary extraction.

const MAX_VARINT_SHIFT = 63n;
const UUID_ASCII_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function readVarint(buf, offset) {
  let val = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    if (shift === MAX_VARINT_SHIFT && (b & 0x7e) !== 0) return null;
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return { value: Number(val), bigValue: val, next: pos };
    }
    shift += 7n;
    if (shift > MAX_VARINT_SHIFT) return null;
  }
  return null;
}

export function parseProtoFields(input) {
  const out = new Map();
  if (!input || input.length === 0) return out;
  const buf = Buffer.isBuffer(input)
    ? input
    : input instanceof Uint8Array
      ? Buffer.from(input.buffer, input.byteOffset, input.byteLength)
      : Buffer.from(input);
  let p = 0;
  while (p < buf.length) {
    const tag = readVarint(buf, p);
    if (!tag || tag.bigValue <= 0n || tag.bigValue > 0xffffffffn) break;
    p = tag.next;
    const fieldNo = tag.value >>> 3;
    const wireType = tag.value & 7;
    if (fieldNo <= 0) break;
    if (wireType === 0) {
      const v = readVarint(buf, p);
      if (!v) break;
      p = v.next;
      out.set(fieldNo, v.value);
    } else if (wireType === 2) {
      const len = readVarint(buf, p);
      if (!len || !Number.isSafeInteger(len.value) || len.value < 0 || len.next + len.value > buf.length) break;
      out.set(fieldNo, buf.subarray(len.next, len.next + len.value));
      p = len.next + len.value;
    } else if (wireType === 5) {
      if (p + 4 > buf.length) break;
      p += 4;
    } else if (wireType === 1) {
      if (p + 8 > buf.length) break;
      p += 8;
    } else {
      break;
    }
  }
  return out;
}

export function extractForkParentFromRawSummary(blob) {
  if (!blob || blob.length === 0) return '';
  const raw = parseProtoFields(blob).get(24);
  if (!Buffer.isBuffer(raw) || raw.length !== 36) return '';
  const id = raw.toString('ascii').toLowerCase();
  return UUID_ASCII_RE.test(id) ? id : '';
}

export function parseStepModelUsage(blob) {
  if (!blob) return null;
  const muBuf = parseProtoFields(blob).get(9);
  if (!Buffer.isBuffer(muBuf)) return null;
  const mu = parseProtoFields(muBuf);
  const inputTokens = Number(mu.get(2) || 0);
  const outputTokens = Number(mu.get(3) || 0);
  const cacheReadTokens = Number(mu.get(5) || 0);
  if (inputTokens <= 0 && outputTokens <= 0 && cacheReadTokens <= 0) return null;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    totalTokens: inputTokens + cacheReadTokens + outputTokens,
  };
}
