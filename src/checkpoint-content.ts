import { inflateSync } from "node:zlib";

// Split frames and chunks without comparing size fields, which can change
// when the editor recompresses a cel. Every other byte remains significant.
function* parts(bytes: Buffer) {
  yield { data: bytes.subarray(4, 128), compressed: false };
  let pos = 128;
  for (let f = 0; f < bytes.readUInt16LE(6); f++) {
    const end = pos + bytes.readUInt32LE(pos);
    if (end < pos + 16 || end > bytes.length) throw Error("Invalid frame");
    yield { data: bytes.subarray(pos + 4, pos + 16), compressed: false };
    pos += 16;
    while (pos < end) {
      const next = pos + bytes.readUInt32LE(pos);
      if (next < pos + 6 || next > end) throw Error("Invalid chunk");
      const data = bytes.subarray(pos + 4, next);
      pos = next;
      yield { data, compressed: data.readUInt16LE() === 0x2005 && data.readUInt16LE(9) === 2 };
    }
  }
  if (pos !== bytes.length) throw Error("Trailing data");
}

// The first checkpoint can reuse input zlib streams. Compare native pixels
// for changed compressed chunks, including hidden layers and duplicate
// palette slots. Fail closed on unsupported layouts or excessive expansion.
export function sameCheckpoint(a: Buffer, b: Buffer): boolean {
  if (a.equals(b)) return true;
  let remaining = 64 * 1024 * 1024;
  const inflate = (data: Buffer) => {
    if (remaining <= 0) throw Error("Expansion limit");
    const pixels = inflateSync(data.subarray(22), { maxOutputLength: remaining });
    remaining -= pixels.length;
    return pixels;
  };
  try {
    const other = parts(b);
    for (const part of parts(a)) {
      const next = other.next();
      if (next.done) return false;
      const lhs = part.data,
        rhs = next.value.data;
      if (lhs.equals(rhs)) continue;
      if (!part.compressed || !next.value.compressed || !lhs.subarray(0, 22).equals(rhs.subarray(0, 22)))
        return false;
      if (!inflate(lhs).equals(inflate(rhs))) return false;
    }
    return !!other.next().done;
  } catch {
    return false;
  }
}
