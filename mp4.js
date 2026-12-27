"use strict";
// Joins several .m4a files with identical AAC settings into one .m4a, without
// re-encoding. iOS suspends a web app as soon as its audio ends, so the queue
// has to be a single file that never ends between songs.
const Mp4 = (() => {
  const FRAME = 1024; // audio samples in one AAC-LC frame
  const name = (v, p) => String.fromCharCode(v.getUint8(p), v.getUint8(p + 1), v.getUint8(p + 2), v.getUint8(p + 3));

  function children(v, start, end) {
    const out = {};
    for (let p = start; p + 8 <= end;) {
      let size = v.getUint32(p), head = 8;
      if (size === 1) { size = Number(v.getBigUint64(p + 8)); head = 16; }
      if (size === 0) size = end - p;
      if (size < head || p + size > end) throw new Error("mp4 dañado");
      const t = name(v, p + 4);
      if (out[t] && t === "trak") throw new Error("más de una pista");
      out[t] = [p + head, p + size];
      p += size;
    }
    return out;
  }

  async function readMoov(blob) {
    for (let p = 0; p + 8 <= blob.size;) {
      const h = new DataView(await blob.slice(p, p + 16).arrayBuffer());
      let size = h.getUint32(0), head = 8;
      if (size === 1) { size = Number(h.getBigUint64(8)); head = 16; }
      if (size === 0) size = blob.size - p;
      if (size < 8) return null;
      if (name(h, 4) === "moov") return { v: new DataView(await blob.slice(p + head, p + size).arrayBuffer()), base: p + head };
      p += size;
    }
    return null;
  }

  // Title, album and where the cover sits in the file. Anything may be missing.
  function tags({ v, base }) {
    try {
      const meta = children(v, ...children(v, 0, v.byteLength).udta).meta;
      const list = children(v, ...children(v, meta[0] + 4, meta[1]).ilst);
      const data = key => list[key] && children(v, ...list[key]).data;
      const text = key => { const d = data(key); return d ? new TextDecoder().decode(new Uint8Array(v.buffer, d[0] + 8, d[1] - d[0] - 8)).normalize("NFC").trim() : ""; };
      const c = data("covr");
      return {
        title: text("\u00a9nam"), artist: text("\u00a9ART"), album: text("\u00a9alb"), lyrics: text("\u00a9lyr"),
        cover: c ? { start: base + c[0] + 8, end: base + c[1], type: v.getUint32(c[0]) === 14 ? "image/png" : "image/jpeg" } : null
      };
    } catch { return {}; }
  }
  async function read(blob) {
    const moov = await readMoov(blob).catch(() => null);
    return moov ? { tables: tables(blob, moov.v), tags: tags(moov), trak: trakAt(moov) } : { tables: null, tags: {}, trak: null };
  }
  // Where the track box sits in the file: later sessions read only that, not
  // the whole header with its cover.
  function trakAt({ v, base }) {
    try {
      const [s, e] = children(v, 0, v.byteLength).trak;
      return v.getUint32(s - 8) === e - s + 8 ? [base + s - 8, base + e] : null;
    } catch { return null; }
  }
  async function fast(blob, at) {
    try { return tables(blob, new DataView(await blob.slice(at[0], at[1]).arrayBuffer())); } catch { return null; }
  }

  // Returns the sample tables, or null when the file cannot be joined.
  function tables(blob, moov) {
    try {
      const v = moov, at = (box, path) => path.reduce((b, k) => children(v, ...b)[k], box);
      const mdia = at([0, v.byteLength], ["trak", "mdia"]);
      const mdhd = at(mdia, ["mdhd"])[0];
      const rate = v.getUint32(mdhd + (v.getUint8(mdhd) === 1 ? 20 : 12));
      const t = children(v, ...at(mdia, ["minf", "stbl"]));
      if (!t.stco) return null;
      const stsd = new Uint8Array(v.buffer.slice(...t.stsd));
      if (String.fromCharCode(...stsd.slice(12, 16)) !== "mp4a") return null;

      const stts = t.stts[0], runs = v.getUint32(stts + 4);
      for (let i = 0; i < runs; i++) {
        const n = v.getUint32(stts + 8 + i * 8), d = v.getUint32(stts + 12 + i * 8);
        // only the very last frame of a song may be shorter
        if (d !== FRAME && !(i === runs - 1 && n === 1 && d < FRAME)) return null;
      }
      const stsz = t.stsz[0], fixed = v.getUint32(stsz + 4), count = v.getUint32(stsz + 8);
      const sizes = new Uint32Array(count);
      for (let i = 0; i < count; i++) sizes[i] = fixed || v.getUint32(stsz + 12 + i * 4);

      const stco = t.stco[0], nChunks = v.getUint32(stco + 4), stsc = t.stsc[0], nRuns = v.getUint32(stsc + 4);
      const chunks = [];
      let sample = 0, start = Infinity, end = 0;
      for (let c = 0, r = 0; c < nChunks; c++) {
        while (r + 1 < nRuns && v.getUint32(stsc + 8 + (r + 1) * 12) <= c + 1) r++;
        const samples = v.getUint32(stsc + 12 + r * 12), offset = v.getUint32(stco + 8 + c * 4);
        let bytes = 0;
        for (let i = 0; i < samples; i++) bytes += sizes[sample++];
        chunks.push({ offset, samples });
        start = Math.min(start, offset);
        end = Math.max(end, offset + bytes);
      }
      if (!count || sample !== count || end > blob.size) return null;
      return { blob, key: rate + ":" + stsd.join(), rate, stsd, sizes, chunks, start, end, seconds: count * FRAME / rate };
    } catch { return null; }
  }

  const u32 = (...n) => { const b = new Uint8Array(n.length * 4), v = new DataView(b.buffer); n.forEach((x, i) => v.setUint32(i * 4, x)); return b; };
  const ascii = s => Uint8Array.from(s, c => c.charCodeAt(0));
  function box(type, ...parts) {
    const size = 8 + parts.reduce((n, p) => n + p.length, 0), out = new Uint8Array(size);
    out.set(u32(size)); out.set(ascii(type), 4);
    let p = 8;
    for (const x of parts) { out.set(x, p); p += x.length; }
    return out;
  }
  const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];

  function join(songs) {
    const { rate, stsd } = songs[0];
    const frames = songs.reduce((n, s) => n + s.sizes.length, 0), dur = frames * FRAME;
    const sizes = new Uint8Array(frames * 4), sv = new DataView(sizes.buffer);
    let i = 0;
    for (const s of songs) for (const x of s.sizes) sv.setUint32(4 * i++, x);
    const chunks = [], stsc = [];
    let data = 0;
    for (const s of songs) {
      for (const c of s.chunks) {
        chunks.push(data + c.offset - s.start);
        if (stsc[stsc.length - 2] !== c.samples) stsc.push(chunks.length, c.samples, 1);
      }
      data += s.end - s.start;
    }
    const ftyp = box("ftyp", ascii("M4A "), u32(0x200), ascii("M4A mp42isom"));
    const moov = base => box("moov",
      box("mvhd", u32(0, 0, 0, rate, dur, 0x10000, 0x1000000, 0, 0, ...MATRIX, 0, 0, 0, 0, 0, 0, 2)),
      box("trak",
        box("tkhd", u32(7, 0, 0, 1, 0, dur, 0, 0, 0, 0x1000000, ...MATRIX, 0, 0)),
        box("mdia",
          box("mdhd", u32(0, 0, 0, rate, dur, 0x55c40000)),
          box("hdlr", u32(0, 0), ascii("soun"), u32(0, 0, 0), new Uint8Array(1)),
          box("minf", box("smhd", u32(0, 0)), box("dinf", box("dref", u32(0, 1), box("url ", u32(1)))),
            box("stbl", box("stsd", stsd), box("stts", u32(0, 1, frames, FRAME)),
              box("stsc", u32(0, stsc.length / 3), Uint32List(stsc, 0)), box("stsz", u32(0, 0, frames), sizes),
              box("stco", u32(0, chunks.length), Uint32List(chunks, base)))))));
    const base = ftyp.length + moov(0).length + 8;
    const head = [ftyp, moov(base), u32(data + 8), ascii("mdat")];
    return new Blob([...head, ...songs.map(s => s.blob.slice(s.start, s.end))], { type: "audio/mp4" });
  }
  function Uint32List(list, add) {
    const b = new Uint8Array(list.length * 4), v = new DataView(b.buffer);
    list.forEach((x, i) => v.setUint32(i * 4, x + add));
    return b;
  }
  return { read, fast, join };
})();
