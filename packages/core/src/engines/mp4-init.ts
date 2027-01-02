/**
 * The little of MP4 a remux needs (okf:architecture/remux-engine): what an
 * fMP4 `init.mp4` says about its video, and two corrections to the ones
 * Stremio's server writes. Input comes from an engine, so a box whose size
 * doesn't fit is ignored rather than trusted.
 */

interface Box {
  type: string;
  start: number;
  /** First byte after the size and type. */
  body: number;
  end: number;
}

const CONTAINERS: ReadonlySet<string> = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts']);
/** Bytes of a visual sample entry before its own boxes. */
const VISUAL_ENTRY_BYTES = 78;

function boxesIn(buf: Buffer, from: number, to: number): Box[] {
  const out: Box[] = [];
  let at = from;
  while (at + 8 <= to) {
    const size = buf.readUInt32BE(at);
    // 64-bit sizes and "to the end" don't occur in an init segment's metadata.
    if (size < 8 || at + size > to) break;
    out.push({
      type: buf.toString('latin1', at + 4, at + 8),
      start: at,
      body: at + 8,
      end: at + size,
    });
    at += size;
  }
  return out;
}

/** Every box of a type, with the boxes around it, outermost first. */
function find(buf: Buffer, type: string): { box: Box; parents: Box[] }[] {
  const out: { box: Box; parents: Box[] }[] = [];
  const walk = (from: number, to: number, parents: Box[]) => {
    for (const box of boxesIn(buf, from, to)) {
      if (box.type === type) out.push({ box, parents });
      if (CONTAINERS.has(box.type)) walk(box.body, box.end, [...parents, box]);
    }
  };
  walk(0, buf.length, []);
  return out;
}

/** The sample entries (`avc1`, `hev1`, `mp4a`, …) of every track. */
function sampleEntries(buf: Buffer): Box[] {
  // Full box header and entry count first.
  return find(buf, 'stsd').flatMap(({ box }) => boxesIn(buf, box.body + 8, box.end));
}

/** ffmpeg's name of the codec each video sample entry holds. */
const ENTRY_CODECS: Readonly<Record<string, string>> = {
  avc1: 'h264',
  avc3: 'h264',
  hev1: 'hevc',
  hvc1: 'hevc',
  dvh1: 'hevc',
  dvhe: 'hevc',
  vp09: 'vp9',
  av01: 'av1',
};

const H264_PROFILES: Readonly<Record<number, string>> = {
  66: 'Baseline',
  77: 'Main',
  88: 'Extended',
  100: 'High',
  110: 'High 10',
  122: 'High 4:2:2',
  244: 'High 4:4:4 Predictive',
};
const HEVC_PROFILES: Readonly<Record<number, string>> = { 1: 'Main', 2: 'Main 10', 4: 'Rext' };

/** `dv_bl_signal_compatibility_id`: what a Dolby Vision picture is without it. 0: nothing that looks right. */
const DOLBY_BASES: Readonly<Record<number, string>> = {
  1: 'hdr10',
  2: 'none',
  4: 'hlg',
  6: 'hdr10',
};

export interface InitVideo {
  /** ffmpeg's codec name. */
  codec: string;
  profile?: string;
  bitDepth?: number;
  /**
   * `hdr10` or `hlg`; `none` when the colours say it is neither; absent when
   * nothing says, and for a Dolby Vision picture that looks wrong without it.
   */
  hdr?: string;
  dolbyVision?: { profile?: number };
}

/** What the init segment's first video track holds; undefined without one Multitap knows. */
export function videoOfInit(bytes: Uint8Array): InitVideo | undefined {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entry = sampleEntries(buf).find((box) => ENTRY_CODECS[box.type] !== undefined);
  if (entry === undefined) return undefined;
  const out: InitVideo = { codec: ENTRY_CODECS[entry.type] ?? '' };
  const boxes = boxesIn(buf, entry.body + VISUAL_ENTRY_BYTES, entry.end);
  for (const { type, body, end } of boxes) {
    const length = end - body;
    if (type === 'avcC' && length >= 4) {
      const idc = buf.readUInt8(body + 1);
      const profile = H264_PROFILES[idc];
      if (profile !== undefined) out.profile = profile;
      if (idc <= 100) out.bitDepth = 8;
      else if (idc === 110) out.bitDepth = 10;
    } else if (type === 'hvcC' && length >= 19) {
      const profile = HEVC_PROFILES[buf.readUInt8(body + 1) & 31];
      if (profile !== undefined) out.profile = profile;
      out.bitDepth = (buf.readUInt8(body + 17) & 7) + 8;
    } else if (type === 'vpcC' && length >= 7) {
      out.profile = `Profile ${String(buf.readUInt8(body + 4))}`;
      out.bitDepth = buf.readUInt8(body + 6) >> 4;
    } else if (type === 'av1C' && length >= 3) {
      const flags = buf.readUInt8(body + 2);
      out.bitDepth = (flags & 0x40) === 0 ? 8 : (flags & 0x20) === 0 ? 10 : 12;
    } else if (type === 'colr' && length >= 10) {
      // `nclx`/`nclc`: primaries, transfer, matrix. 2 is "unspecified".
      const transfer = buf.readUInt16BE(body + 6);
      if (transfer !== 2) out.hdr ??= transfer === 16 ? 'hdr10' : transfer === 18 ? 'hlg' : 'none';
    }
  }
  const dolby = boxes.find(({ type }) => type === 'dvcC' || type === 'dvvC' || type === 'dvwC');
  if (dolby !== undefined) {
    const length = dolby.end - dolby.body;
    // Two bytes of version, then seven bits of profile.
    out.dolbyVision = length >= 3 ? { profile: buf.readUInt8(dolby.body + 2) >> 1 } : {};
    // What the picture is to others: half a byte, after the level and three flags.
    const base = length >= 5 ? DOLBY_BASES[buf.readUInt8(dolby.body + 4) >> 4] : undefined;
    // A player without Dolby Vision refuses the entry's name, whatever is in it.
    const named = entry.type === 'dvh1' || entry.type === 'dvhe';
    delete out.hdr;
    if (base !== undefined && !named) out.hdr = base;
  }
  return out;
}

/** `buf` without the bytes from `from` to `to`, and the boxes around them that much smaller. */
function cut(buf: Buffer, from: number, to: number, around: readonly Box[]): Buffer {
  const out = Buffer.from(buf);
  for (const box of around) out.writeUInt32BE(box.end - box.start - (to - from), box.start);
  return Buffer.concat([out.subarray(0, from), out.subarray(to)]);
}

/**
 * Drops an edit list's leading empty edit. Stremio's server writes the delay
 * of a late track there and again in the times of its segments, so a player
 * that honours both starts it late twice.
 */
function withoutEmptyEdit(buf: Buffer): Buffer {
  for (const { box, parents } of find(buf, 'elst')) {
    if (box.end - box.body < 8) continue;
    const wide = buf.readUInt8(box.body) === 1;
    const count = buf.readUInt32BE(box.body + 4);
    const size = wide ? 20 : 12;
    const first = box.body + 8;
    if (count < 1 || first + size * count > box.end) continue;
    const time = wide ? buf.readBigInt64BE(first + 8) : BigInt(buf.readInt32BE(first + 4));
    if (time !== -1n) continue;
    const edts = parents.at(-1);
    if (count === 1 && edts?.type === 'edts') {
      return cut(buf, edts.start, edts.end, parents.slice(0, -1));
    }
    const fixed = Buffer.from(buf);
    fixed.writeUInt32BE(count - 1, box.body + 4);
    return cut(fixed, first, first + size, [...parents, box]);
  }
  return buf;
}

/** HEVC named the way Apple's players ask for: parameter sets are in the header either way. */
const RENAMED: Readonly<Record<string, string>> = { hev1: 'hvc1', dvhe: 'dvh1' };

/** An init segment from Stremio's server, corrected for players. */
export function correctInit(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const buf = Buffer.from(bytes);
  for (const entry of sampleEntries(buf)) {
    const name = RENAMED[entry.type];
    if (name !== undefined) buf.write(name, entry.start + 4, 'latin1');
  }
  return new Uint8Array(withoutEmptyEdit(buf));
}
