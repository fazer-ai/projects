// NOTE: Builds zips byte by byte for the reader's tests, with every header field under the test's
// control (a name the writer would refuse, a size that lies, a CRC that does not match), so the
// hostile archives never depend on the writer under test.
import { crc32, deflateRawSync } from "node:zlib";

export interface ForgedEntry {
  name: string;
  data: Uint8Array | string;
  method?: 0 | 8;
  // NOTE: Overrides of what the headers claim; left out, the truth.
  declaredSize?: number;
  crc?: number;
  flags?: number;
  methodField?: number;
}

const encoder = new TextEncoder();

export function forgeZip(entries: ForgedEntry[]): Uint8Array {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw =
      typeof entry.data === "string" ? encoder.encode(entry.data) : entry.data;
    const method = entry.method ?? 0;
    const body = method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw;
    const name = encoder.encode(entry.name);
    const crc = entry.crc ?? crc32(raw) >>> 0;
    const size = entry.declaredSize ?? raw.length;
    const flags = (entry.flags ?? 0) | 0x0800;
    const methodField = entry.methodField ?? method;
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, methodField, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    const head = new Uint8Array(46 + name.length);
    const cv = new DataView(head.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, methodField, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    head.set(name, 46);
    central.push(head);
    parts.push(local, body);
    offset += local.length + body.length;
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  const all = [...parts, ...central, end];
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of all) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function memorySink() {
  const chunks: Uint8Array[] = [];
  return {
    sink: {
      write: (chunk: Uint8Array) => {
        chunks.push(chunk.slice());
      },
    },
    bytes: () => {
      const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      let at = 0;
      for (const chunk of chunks) {
        out.set(chunk, at);
        at += chunk.length;
      }
      return out;
    },
  };
}
