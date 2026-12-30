// Texture engine: reads H3VR2's content file (footlong.base.hdog), lists its textures, makes
// previews, and swaps in custom pictures. A swapped texture keeps its original format, size and
// mip levels, so only picture bytes change; the edited bundle is LZMA-packed, padded to its
// original length and written back in its original spot. Originals are backed up first and
// every change can be undone. The paid preorder pack (a separate .hdog) is never touched.
"use strict";
const fs = require("fs"), fsp = fs.promises, path = require("path"), zlib = require("zlib");
const crypto = require("crypto"), cp = require("child_process"), os = require("os");
const COMMON = require("./commonstrings.json");
const MESH = require("./meshengine.js");

const BASE_FILE = "footlong.base.hdog";
const FMT = { 1:"Alpha8", 3:"RGB24", 4:"RGBA32", 48:"ASTC 4x4", 49:"ASTC 5x5", 50:"ASTC 6x6", 51:"ASTC 8x8", 52:"ASTC 10x10", 53:"ASTC 12x12" };
const ASTC = { 48:[4,4], 49:[5,5], 50:[6,6], 51:[8,8], 52:[10,10], 53:[12,12] };
const sha = b => crypto.createHash("sha256").update(b).digest("hex");

/* ---------------- compression ---------------- */
function lz4dec(src, outLen) {
  const dst = Buffer.allocUnsafe(outLen); let si = 0, di = 0;
  while (si < src.length) {
    const tok = src[si++]; let lit = tok >> 4;
    if (lit === 15) { let b; do { b = src[si++]; lit += b; } while (b === 255); }
    src.copy(dst, di, si, si + lit); si += lit; di += lit;
    if (si >= src.length) break;
    const off = src[si] | (src[si + 1] << 8); si += 2;
    let ml = tok & 15; if (ml === 15) { let b; do { b = src[si++]; ml += b; } while (b === 255); } ml += 4;
    let m = di - off; for (let k = 0; k < ml; k++) dst[di++] = dst[m++];
  }
  if (di !== outLen) throw new Error("LZ4 block size mismatch");
  return dst;
}
let LZMA = null;
function lzmaLib() { return LZMA ||= require("lzma"); }
function lzmaUnity(buf, mode = 1) {          // Unity's raw LZMA: 5 property bytes + stream (no size field)
  const out = lzmaLib().compress(buf, mode);
  const b = Buffer.from(Int8Array.from(out).buffer);
  return Buffer.concat([b.subarray(0, 5), b.subarray(13)]);
}
function lzmaUnityDec(buf, outLen) {
  const hdr = Buffer.alloc(8); hdr.writeBigUInt64LE(BigInt(outLen));
  const r = lzmaLib().decompress(Buffer.concat([buf.subarray(0, 5), hdr, buf.subarray(5)]));
  if (typeof r === "string") throw new Error("LZMA block decoded as text");
  return Buffer.from(Int8Array.from(r).buffer);
}
function decBlock(c, usize, flags) {
  switch (flags & 0x3f) { case 0: return c; case 1: return lzmaUnityDec(c, usize); case 2: case 3: return lz4dec(c, usize);
    default: throw new Error("unsupported bundle compression " + (flags & 0x3f)); }
}

/* ---------------- UnityFS bundles ---------------- */
function cstr(b, i) { const j = b.indexOf(0, i); return [b.toString("latin1", i, j), j + 1]; }
function readHeader(b) {
  let i = 0, sig, pv, uv; [sig, i] = cstr(b, 0); if (sig !== "UnityFS") throw new Error("not a UnityFS bundle");
  const ver = b.readUInt32BE(i); i += 4; [pv, i] = cstr(b, i); [uv, i] = cstr(b, i);
  const size = Number(b.readBigInt64BE(i)), cbi = b.readUInt32BE(i + 8), ubi = b.readUInt32BE(i + 12), flags = b.readUInt32BE(i + 16); i += 20;
  return { ver, pv, uv, size, cbi, ubi, flags, end: i };
}
// read a bundle's block table and file list; `read(off,len)` returns bytes relative to bundle start
async function bundleInfo(read, headBytes) {
  const h = readHeader(headBytes);
  let p = h.ver >= 7 ? Math.ceil(h.end / 16) * 16 : h.end, bi;
  if (h.flags & 0x80) bi = await read(h.size - h.cbi, h.cbi);
  else bi = await read(p, h.cbi);
  bi = decBlock(bi, h.ubi, h.flags);
  let dataStart = (h.flags & 0x80) ? p : p + h.cbi;
  if (h.flags & 0x200) dataStart = Math.ceil(dataStart / 16) * 16;
  let r = 16; const nb = bi.readInt32BE(r); r += 4; const blocks = []; let uo = 0, co = 0;
  for (let k = 0; k < nb; k++) { const u = bi.readUInt32BE(r), c = bi.readUInt32BE(r + 4), f = bi.readUInt16BE(r + 8); r += 10; blocks.push({ u, c, f, uo, co }); uo += u; co += c; }
  const nn = bi.readInt32BE(r); r += 4; const nodes = [];
  for (let k = 0; k < nn; k++) { const off = Number(bi.readBigInt64BE(r)), size = Number(bi.readBigInt64BE(r + 8)), f = bi.readUInt32BE(r + 16); let name; [name, r] = cstr(bi, r + 20); nodes.push({ off, size, f, name }); }
  return { h, dataStart, blocks, nodes, usize: uo };
}
// uncompressed bytes [from, from+len) of the bundle's data stream
async function readData(read, info, from, len) {
  const out = Buffer.allocUnsafe(len); let filled = 0;
  for (const b of info.blocks) {
    if (b.uo + b.u <= from || b.uo >= from + len) continue;
    const raw = decBlock(await read(info.dataStart + b.co, b.c), b.u, b.f);
    const s = Math.max(from, b.uo), e = Math.min(from + len, b.uo + b.u);
    raw.copy(out, s - from, s - b.uo, e - b.uo); filled += e - s;
  }
  if (filled !== len) throw new Error("bundle data out of range");
  return out;
}
// write a bundle exactly like the layout the game accepted: LZMA block table, one LZMA data block
function buildBundle(info, data) {
  const h = info.h, blk = lzmaUnity(data);
  const parts = [Buffer.alloc(16), i32(1), u32(data.length), u32(blk.length), u16(1), i32(info.nodes.length)];
  for (const n of info.nodes) parts.push(i64(n.off), i64(n.size), u32(n.f), Buffer.from(n.name + "\0", "latin1"));
  const binfoRaw = Buffer.concat(parts), binfo = lzmaUnity(binfoRaw);
  const head = Buffer.concat([Buffer.from("UnityFS\0", "latin1"), u32(h.ver), Buffer.from(h.pv + "\0" + h.uv + "\0", "latin1"), Buffer.alloc(8), u32(binfo.length), u32(binfoRaw.length), u32(0x41)]);
  const pad = (h.ver >= 7 ? Math.ceil(head.length / 16) * 16 : head.length) - head.length;
  const out = Buffer.concat([head, Buffer.alloc(pad), binfo, blk]);
  out.writeBigInt64BE(BigInt(out.length), head.length - 20);
  return out;
}
const u32 = v => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b; };
const i32 = v => { const b = Buffer.alloc(4); b.writeInt32BE(v); return b; };
const u16 = v => { const b = Buffer.alloc(2); b.writeUInt16BE(v); return b; };
const i64 = v => { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(v)); return b; };

/* ---------------- serialized files (type trees) ---------------- */
class R {
  constructor(b, le = false, p = 0) { this.b = b; this.le = le; this.p = p; }
  u8() { return this.b[this.p++]; } i8() { return this.b.readInt8(this.p++); }
  u16() { const v = this.le ? this.b.readUInt16LE(this.p) : this.b.readUInt16BE(this.p); this.p += 2; return v; }
  i16() { const v = this.le ? this.b.readInt16LE(this.p) : this.b.readInt16BE(this.p); this.p += 2; return v; }
  u32() { const v = this.le ? this.b.readUInt32LE(this.p) : this.b.readUInt32BE(this.p); this.p += 4; return v; }
  i32() { const v = this.le ? this.b.readInt32LE(this.p) : this.b.readInt32BE(this.p); this.p += 4; return v; }
  i64() { const v = this.le ? this.b.readBigInt64LE(this.p) : this.b.readBigInt64BE(this.p); this.p += 8; return v; }
  u64() { const v = this.le ? this.b.readBigUInt64LE(this.p) : this.b.readBigUInt64BE(this.p); this.p += 8; return v; }
  f32() { const v = this.le ? this.b.readFloatLE(this.p) : this.b.readFloatBE(this.p); this.p += 4; return v; }
  f64() { const v = this.le ? this.b.readDoubleLE(this.p) : this.b.readDoubleBE(this.p); this.p += 8; return v; }
  str() { const [s, j] = cstr(this.b, this.p); this.p = j; return s; }
  align(n = 4) { this.p = Math.ceil(this.p / n) * n; }
  bytes(n) { const v = this.b.subarray(this.p, this.p + n); this.p += n; return v; }
}
function parseSerialized(buf) {
  const r = new R(buf); r.u32(); r.u32(); const version = r.u32(); r.u32();
  if (version < 22) throw new Error("unsupported asset version " + version);
  const big = r.u8(); r.p += 3; r.u32(); r.i64(); const dataOffset = Number(r.i64()); r.i64();
  r.le = !big;
  r.str(); r.i32(); const tt = !!r.u8(); const nTypes = r.i32(); const types = [];
  for (let t = 0; t < nTypes; t++) {
    const classID = r.i32(); r.u8(); r.i16(); if (classID === 114) r.p += 16; r.p += 16;
    let nodes = null;
    if (tt) {
      const nn = r.i32(), sb = r.i32(), raw = [];
      for (let k = 0; k < nn; k++) raw.push({ ver: r.u16(), level: r.u8(), tflags: r.u8(), tOff: r.u32(), nOff: r.u32(), size: r.i32(), idx: r.i32(), meta: r.i32(), ref: r.u64() });
      const strs = r.bytes(sb), s = o => (o & 0x80000000) ? (COMMON[o & 0x7fffffff] ?? String(o & 0x7fffffff)) : cstr(strs, o)[0];
      nodes = raw.map(n => ({ level: n.level, type: s(n.tOff), name: s(n.nOff), size: n.size, meta: n.meta }));
      if (version >= 21) { const d = r.i32(); r.p += 4 * d; }
    }
    types.push({ classID, nodes });
  }
  const nObj = r.i32(), objects = [];
  for (let k = 0; k < nObj; k++) { r.align(4); const pathId = r.i64(); const entryAt = r.p; const start = Number(r.i64()); const size = r.u32(); const ti = r.i32(); objects.push({ pathId, start: dataOffset + start, size, type: types[ti], entryAt }); }
  return { le: r.le, objects };
}
// 64-bit values: plain numbers when exact, BigInt otherwise (object IDs)
const big = x => (x >= -9007199254740991n && x <= 9007199254740991n) ? Number(x) : x;
// read an object with its type tree; records where TypelessData bytes sit
function readTree(nodes, r) {
  const out = {}; let i = 1;
  const kids = idx => { const lv = nodes[idx].level, res = []; for (let j = idx + 1; j < nodes.length && nodes[j].level > lv; j++) if (nodes[j].level === lv + 1) res.push(j); return res; };
  function val(idx) {
    const n = nodes[idx], ch = kids(idx); let v;
    if (n.type === "string") { const len = r.i32(); v = r.b.toString("utf8", r.p, r.p + len); r.p += len; r.align(4); return v; }
    if (n.type === "TypelessData") { const len = r.i32(); v = { at: r.p, len }; r.p += len; if (n.meta & 0x4000) r.align(4); return v; }
    if (ch.length === 1 && nodes[ch[0]].type === "Array") return val(ch[0]);
    if (n.type === "Array") {
      const sizeN = ch[0], dataN = ch[1], cnt = r.i32(), dt = nodes[dataN];
      if (["char", "UInt8", "SInt8", "bool"].includes(dt.type) && dt.size === 1) { v = { at: r.p, len: cnt }; r.p += cnt; }
      else { v = []; for (let k = 0; k < cnt; k++) v.push(val(dataN)); }
      if ((n.meta | nodes[idx].meta) & 0x4000) r.align(4);
      return v;
    }
    if (ch.length) { v = {}; for (const c of ch) v[nodes[c].name] = val(c); if (n.meta & 0x4000) r.align(4); return v; }
    switch (n.type) {
      case "bool": case "UInt8": case "char": v = r.u8(); break; case "SInt8": v = r.i8(); break;
      case "SInt16": case "short": v = r.i16(); break; case "UInt16": case "unsigned short": v = r.u16(); break;
      case "SInt32": case "int": v = r.i32(); break; case "UInt32": case "unsigned int": case "Type*": v = r.u32(); break;
      case "SInt64": case "long long": v = big(r.i64()); break; case "UInt64": case "unsigned long long": case "FileSize": v = big(r.u64()); break;
      case "float": v = r.f32(); break; case "double": v = r.f64(); break;
      default: if (n.size === 4) v = r.u32(); else if (n.size === 8) v = Number(r.u64()); else if (n.size === 2) v = r.u16(); else if (n.size === 1) v = r.u8(); else throw new Error("unknown field " + n.type);
    }
    if (n.meta & 0x4000) r.align(4);
    return v;
  }
  const top = kids(0); for (const c of top) out[nodes[c].name] = val(c);
  return out;
}
const mipSizes = (fmt, w, h, mips) => {
  const out = []; for (let m = 0; m < Math.max(1, mips); m++) {
    const mw = Math.max(1, w >> m), mh = Math.max(1, h >> m);
    if (ASTC[fmt]) { const [bx, by] = ASTC[fmt]; out.push({ w: mw, h: mh, n: Math.ceil(mw / bx) * Math.ceil(mh / by) * 16 }); }
    else if (fmt === 4) out.push({ w: mw, h: mh, n: mw * mh * 4 }); else if (fmt === 3) out.push({ w: mw, h: mh, n: mw * mh * 3 }); else if (fmt === 1) out.push({ w: mw, h: mh, n: mw * mh });
    else return null;
  } return out;
};

/* ---------------- the engine ---------------- */
class TexEngine {
  constructor({ localAppData, nativeImage, astcencDir, log = () => {} }) {
    this.local = localAppData; this.nativeImage = nativeImage; this.astcencDir = astcencDir; this.log = log;
    this.job = null; this.catalog = null; this.game = null; this.decoder = null;
  }
  findGame() {
    const root = path.join(this.local, "Venture", "games", "com.rustltd.h3vr2");
    let best = null;
    try { for (const d of fs.readdirSync(root)) { const f = path.join(root, d, BASE_FILE); if (/^\d+$/.test(d) && fs.existsSync(f) && (!best || Number(d) > Number(best.code))) best = { code: d, file: f, dir: path.join(root, d) }; } } catch (e) {}
    if (best) { try { best.version = JSON.parse(fs.readFileSync(path.join(best.dir, "plan.json"), "utf8")).version; } catch (e) {} const st = fs.statSync(best.file); best.size = st.size; }
    return this.game = best;
  }
  stateDir() { return path.join(this.local, "H3VR2SaveEditor", "textures", String(this.game.code)); }
  regPath() { return path.join(this.stateDir(), "installed.json"); }
  loadReg() { try { return JSON.parse(fs.readFileSync(this.regPath(), "utf8")); } catch (e) { return { bundles: {} }; } }
  saveReg(reg) { fs.mkdirSync(this.stateDir(), { recursive: true }); fs.writeFileSync(this.regPath() + ".tmp", JSON.stringify(reg)); fs.renameSync(this.regPath() + ".tmp", this.regPath()); }
  status() {
    const g = this.game || this.findGame(); const reg = g ? this.loadReg() : { bundles: {} };
    const mods = Object.values(reg.bundles).reduce((n, b) => n + Object.keys(b.repl || {}).length, 0);
    const models = Object.values(reg.bundles).reduce((n, b) => n + Object.keys(b.models || {}).length, 0);
    const mats = Object.values(reg.bundles).reduce((n, b) => n + Object.keys(b.mats || {}).length, 0);
    return { found: !!g, file: g?.file, version: g?.version, code: g?.code, size: g?.size, catalog: !!(this.catalog || (g && fs.existsSync(this.catPath()))), installedTextures: mods, installedModels: models, installedMaterials: mats, job: this.jobInfo() };
  }
  catPath() { return path.join(this.stateDir(), `catalog3-${this.game.size}.json`); }
  jobInfo() { const j = this.job; return j ? { kind: j.kind, done: j.done, total: j.total, msg: j.msg, finished: j.finished, error: j.error, result: j.result } : null; }
  run(kind, total, fn) {
    if (this.job && !this.job.finished) throw new Error("Busy: " + this.job.msg);
    const j = this.job = { kind, done: 0, total, msg: "Starting…", finished: false };
    fn(j).then(res => { j.result = res; j.finished = true; j.msg = "Done"; }, err => { j.error = err.message || String(err); j.finished = true; j.msg = "Failed"; this.log(err.stack || err); });
    return this.jobInfo();
  }
  async open() { if (!this.game) this.findGame(); if (!this.game) throw new Error("H3VR2 isn't installed in Venture on this PC."); return fsp.open(this.game.file, "r"); }
  async loadCatalog() {
    if (this.catalog) return this.catalog;
    if (!this.game) this.findGame();
    try { this.catalog = JSON.parse(await fsp.readFile(this.catPath(), "utf8")); return this.catalog; } catch (e) { return null; }
  }
  // scan: every bundle's name and textures (reads only the small part of each bundle that describes it)
  scan() {
    this.findGame(); if (!this.game) throw new Error("H3VR2 isn't installed in Venture on this PC.");
    return this.run("scan", 0, async j => {
      const fh = await this.open(); const size = this.game.size;
      try {
        const head = Buffer.alloc(1 << 20); await fh.read(head, 0, head.length, 0);
        if (head.toString("latin1", 0, 4) !== "HDOG") throw new Error("Unexpected game file format.");
        let off = head.indexOf("UnityFS\0", 5, "latin1"); const spans = [];
        const rd = async (o, n) => { const b = Buffer.alloc(n); await fh.read(b, 0, n, o); return b; };
        while (off < size) { const h = await rd(off, 128); if (h.toString("latin1", 0, 8) !== "UnityFS\0") break; const hh = readHeader(h); spans.push([off, hh.size]); off += hh.size; }
        j.total = spans.length; const bundles = [];
        for (const [o, n] of spans) {
          j.done++; j.msg = `Reading game content ${j.done}/${j.total}`;
          const read = (p, l) => rd(o + p, l);
          try {
            const info = await bundleInfo(read, await rd(o, 128));
            const sNode = info.nodes.find(x => !x.name.endsWith(".resS") && !x.name.endsWith(".resource")) || info.nodes[0];
            const ser = await readData(read, info, sNode.off, sNode.size);
            const sf = parseSerialized(ser); let name = null, mats = 0; const tex = [], mesh = [];
            for (const ob of sf.objects) {
              const cid = ob.type.classID;
              if (cid === 21) { mats++; continue; }
              if (cid !== 142 && cid !== 28 && cid !== 43) continue;
              if (!ob.type.nodes) continue;
              const v = readTree(ob.type.nodes, new R(ser, sf.le, ob.start));
              if (cid === 142) name = v.m_Name;
              else if (cid === 43) mesh.push({ pid: String(ob.pathId), name: v.m_Name, vc: v.m_VertexData?.m_VertexCount || 0, slots: (v.m_SubMeshes || []).length, problem: MESH.meshProblem(v) });
              else {
                const sd = v.m_StreamData || {}, img = v["image data"] || { at: 0, len: 0 };
                tex.push({ pid: String(ob.pathId), name: v.m_Name, w: v.m_Width, h: v.m_Height, fmt: v.m_TextureFormat, mips: v.m_MipCount,
                  sd: sd.size ? { node: (sd.path || "").split("/").pop(), off: Number(sd.offset), size: Number(sd.size) } : null,
                  inl: !sd.size && img.len ? { node: sNode.name, off: img.at, size: img.len } : null });
              }
            }
            if (tex.length || mesh.length || mats) bundles.push({ off: o, size: n, name, tex, mesh, mats });
          } catch (e) { this.log("scan skip " + o + ": " + e.message); }
        }
        this.catalog = { size, code: this.game.code, version: this.game.version, bundles };
        fs.mkdirSync(this.stateDir(), { recursive: true }); await fsp.writeFile(this.catPath(), JSON.stringify(this.catalog));
        return { bundles: bundles.length, textures: bundles.reduce((a, b) => a + b.tex.length, 0), models: bundles.reduce((a, b) => a + b.mesh.length, 0) };
      } finally { await fh.close(); }
    });
  }
  find(bundleName, pid) {
    const b = this.catalog?.bundles.find(x => x.name === bundleName); if (!b) throw new Error("Unknown bundle " + bundleName);
    const t = b.tex.find(x => x.pid === String(pid)); if (!t) throw new Error("Unknown texture in " + bundleName);
    return { b, t };
  }
  replaceable(t) { const loc = t.sd || t.inl; const ms = mipSizes(t.fmt, t.w, t.h, t.mips); return !!(loc && ms && ms.reduce((a, m) => a + m.n, 0) === loc.size); }
  // original bundle bytes: the backup if we changed it, else the game file
  async originalBundle(b) {
    const reg = this.loadReg(), e = reg.bundles[b.name];
    if (e) { const buf = await fsp.readFile(path.join(this.stateDir(), "originals", e.file)); if (sha(buf) !== e.origSha) throw new Error("A texture backup is damaged."); return buf; }
    const fh = await this.open(); try { const buf = Buffer.alloc(b.size); await fh.read(buf, 0, b.size, b.off); return buf; } finally { await fh.close(); }
  }
  async textureBytes(b, t) {
    const buf = await this.originalBundle(b); const read = async (p, l) => buf.subarray(p, p + l);
    const info = await bundleInfo(read, buf.subarray(0, 128)); const loc = t.sd || t.inl;
    const node = info.nodes.find(n => n.name === loc.node); if (!node) throw new Error("texture data not found");
    return readData(read, info, node.off + loc.off, loc.size);
  }
  async decoderLib() { if (!this.decoder) { this.decoder = require("texture2ddecoder-wasm"); await this.decoder.initialize(); } return this.decoder; }
  // The item's own spawner picture from the game files (null if it has none). Cached as PNG on disk.
  async itemIcon(itemId, maxW = 512) {
    await this.loadCatalog(); if (!this.catalog) return null;
    const seg = String(itemId).replace(/\/+$/, "").split("/").pop(); if (!seg) return null;
    const norm = s => String(s).toLowerCase().replace(/[\s_-]+/g, "");
    if (!this.iconIndex || this.iconIndexFor !== this.catalog) {        // texture name -> candidates (any bundle)
      this.iconIndexFor = this.catalog;
      this.iconIndex = new Map();
      for (const b of this.catalog.bundles) for (const t of b.tex) { const k = norm(t.name); if (!this.iconIndex.has(k)) this.iconIndex.set(k, []); this.iconIndex.get(k).push({ b, t }); }
    }
    const c = this.iconIndex.get(norm(seg)); if (!c) return null;
    const own = x => norm(x.b.name) === norm("footlong.base_" + seg);
    const score = x => (own(x) ? 4 : 0) + (x.t.fmt === 4 ? 2 : 0) + (x.t.w >= x.t.h * 2 ? 1 : 0);   // the cut-out spawner picture is wide RGBA
    const best = [...c].filter(x => x.t.sd || x.t.inl).sort((a, z) => score(z) - score(a))[0]; if (!best) return null;
    const dir = path.join(this.stateDir(), "icons"), file = path.join(dir, `${best.b.name}__${best.t.pid}_${maxW}.png`.replace(/[^\w.-]/g, "_"));
    try { return await fsp.readFile(file); } catch {}
    const png = await this.preview(best.b.name, best.t.pid, maxW, false);
    fs.mkdirSync(dir, { recursive: true }); await fsp.writeFile(file, png).catch(() => {});
    return png;
  }
  // PNG of a texture (largest mip no wider than maxW); `modified` shows the installed replacement
  async preview(bundleName, pid, maxW = 256, modified = false) {
    await this.loadCatalog(); const { b, t } = this.find(bundleName, pid);
    if (modified) { const e = this.loadReg().bundles[b.name]; const r = e?.repl?.[t.pid]; if (r) { const img = this.nativeImage.createFromPath(path.join(this.stateDir(), "replacements", r.png)); return img.resize({ width: Math.min(maxW, t.w) }).toPNG(); } }
    const ms = mipSizes(t.fmt, t.w, t.h, t.mips); if (!ms || !(t.sd || t.inl)) throw new Error("No preview for this texture format.");
    let lvl = 0; while (lvl < ms.length - 1 && ms[lvl].w > maxW) lvl++;
    const all = await this.textureBytes(b, t); let o = 0; for (let k = 0; k < lvl; k++) o += ms[k].n;
    const m = ms[lvl], data = all.subarray(o, o + m.n);
    let bgra;
    if (ASTC[t.fmt]) { const d = await this.decoderLib(); bgra = Buffer.from(await d.decode_astc(data, m.w, m.h, ASTC[t.fmt][0], ASTC[t.fmt][1])); }
    else { bgra = Buffer.alloc(m.w * m.h * 4); for (let p = 0; p < m.w * m.h; p++) { if (t.fmt === 4) { bgra[p*4]=data[p*4+2]; bgra[p*4+1]=data[p*4+1]; bgra[p*4+2]=data[p*4]; bgra[p*4+3]=data[p*4+3]; } else if (t.fmt === 3) { bgra[p*4]=data[p*3+2]; bgra[p*4+1]=data[p*3+1]; bgra[p*4+2]=data[p*3]; bgra[p*4+3]=255; } else { bgra[p*4]=bgra[p*4+1]=bgra[p*4+2]=255; bgra[p*4+3]=data[p]; } } }
    return this.nativeImage.createFromBitmap(flipRows(bgra, m.w, m.h), { width: m.w, height: m.h }).toPNG();
  }
  // encode a picture into the texture's exact format, size and mip levels
  async encode(t, png, tmp) {
    const ms = mipSizes(t.fmt, t.w, t.h, t.mips); let img = this.nativeImage.createFromBuffer(png);
    if (img.isEmpty()) throw new Error("That file isn't a picture the editor can read (use PNG or JPG).");
    const parts = [];
    for (const [k, m] of ms.entries()) {
      const lvl = img.resize({ width: m.w, height: m.h, quality: "best" });
      const bgra = flipRows(Buffer.from(lvl.toBitmap()), m.w, m.h);
      if (ASTC[t.fmt]) {
        const tag = `${++this.encSeq || (this.encSeq = 1)}_${k}`, inP = path.join(tmp, `in${tag}.png`), outP = path.join(tmp, `out${tag}.astc`);
        await fsp.writeFile(inP, this.nativeImage.createFromBitmap(bgra, { width: m.w, height: m.h }).toPNG());
        await this.astcenc(["-cl", inP, outP, `${ASTC[t.fmt][0]}x${ASTC[t.fmt][1]}`, k === 0 ? "-medium" : "-fast", "-silent"]);
        const a = await fsp.readFile(outP); parts.push(a.subarray(16));
        for (const f of [inP, outP]) fsp.rm(f, { force: true }).catch(() => {});
      } else {
        const px = m.w * m.h, o = Buffer.alloc(m.n);
        for (let p = 0; p < px; p++) { if (t.fmt === 4) { o[p*4]=bgra[p*4+2]; o[p*4+1]=bgra[p*4+1]; o[p*4+2]=bgra[p*4]; o[p*4+3]=bgra[p*4+3]; } else if (t.fmt === 3) { o[p*3]=bgra[p*4+2]; o[p*3+1]=bgra[p*4+1]; o[p*3+2]=bgra[p*4]; } else o[p]=bgra[p*4+3]; }
        parts.push(o);
      }
      if (parts[k].length !== m.n) throw new Error("Encoded size mismatch on mip " + k);
    }
    return Buffer.concat(parts);
  }
  // run astcenc; retries because antivirus scanners briefly lock freshly written files on Windows
  async astcenc(args) {
    const tries = ["astcenc-avx2.exe", "astcenc-sse4.1.exe", "astcenc-sse2.exe", "astcenc-avx2", "astcenc-sse4.1", "astcenc-sse2"].map(n => path.join(this.astcencDir, n)).filter(f => fs.existsSync(f));
    if (!tries.length) throw new Error("The texture encoder is missing from the editor's folder (antivirus may have removed it). Re-download the editor, or allow it in your antivirus.");
    const run = exe => new Promise(res => cp.execFile(exe, args, { windowsHide: true, timeout: 600000 }, (err, so, se) => res(err ? { err, out: String(se || so || "").trim() } : null)));
    let last = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      for (const exe of (attempt === 0 ? tries : [this.goodEncoder || tries[0]])) {
        const r = await run(exe); if (!r) { this.goodEncoder = exe; return; }
        last = { exe: path.basename(exe), ...r };
        if (r.err.code === "ENOENT" || r.err.code === "EACCES" || r.err.code === "EPERM" || r.err.code === "UNKNOWN") continue;   // can't start this build: try the next one
      }
      await new Promise(r => setTimeout(r, 700 * (attempt + 1)));
    }
    const why = last ? (last.out ? last.out.split(/\r?\n/).slice(-2).join(" ") : last.err.code ? `${last.err.code}${last.err.errno ? " " + last.err.errno : ""}` : `exit ${last.err.code ?? "?"}${last.err.signal ? " " + last.err.signal : ""}`) : "unknown";
    this.log(`astcenc failed: ${last?.exe} ${why}`);
    throw new Error(`The texture encoder failed (${why}). Antivirus may be blocking it; try again, or allow the editor's folder in your antivirus.`);
  }
  // install replacements: items = [{bundle, pid, png(Buffer), pack}], models = [{bundle, pid, obj(text), pack}]
  apply(items, models = [], mats = []) {
    if (!items.length && !models.length && !mats.length) throw new Error("Nothing to install.");
    return this.run("apply", items.length + models.length + mats.length + 1, async j => {
      await this.loadCatalog(); if (!this.catalog) throw new Error("Scan the game first.");
      const reg = this.loadReg(), dir = this.stateDir(), tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "h3tex-"));
      fs.mkdirSync(path.join(dir, "replacements"), { recursive: true }); fs.mkdirSync(path.join(dir, "originals"), { recursive: true });
      const pending = new Map(), skipped = [];      // bundle -> [{kind, pid, entry}]
      const add = (b, x) => { if (!pending.has(b.name)) pending.set(b.name, { b, list: [] }); pending.get(b.name).list.push(x); };
      try {
        for (const it of items) {
          let label = it.texture || it.pid;
          try {
            const { b, t } = this.find(it.bundle, it.pid); label = t.name;
            if (!this.replaceable(t)) throw new Error("uses a format the editor can't replace yet");
            j.msg = `Encoding ${t.name} (${t.w}×${t.h}) ${j.done + 1}/${items.length + models.length}`;
            const key = `${b.name}__${t.pid}`.replace(/[^\w.-]/g, "_"), binP = path.join(dir, "replacements", key + ".bin"), pngP = path.join(dir, "replacements", key + ".png");
            const want = mipSizes(t.fmt, t.w, t.h, t.mips).reduce((a, m) => a + m.n, 0);
            let data = null;
            try { if (fs.readFileSync(pngP).equals(it.png)) { const d = fs.readFileSync(binP); if (d.length === want) data = d; } } catch {}   // same picture encoded before: reuse it
            if (!data) { data = await this.encode(t, it.png, tmp); await fsp.writeFile(binP, data); await fsp.writeFile(pngP, it.png); }
            add(b, { kind: "tex", pid: t.pid, entry: { name: t.name, bin: key + ".bin", png: key + ".png", pack: it.pack || null, sha: sha(data) } });
          } catch (err) { skipped.push(`${label}: ${err.message}`); this.log(`skipped ${label}: ${err.message}`); }
          j.done++;
        }
        if (models.length) fs.mkdirSync(path.join(dir, "models"), { recursive: true });
        for (const it of models) {
          let label = it.part || it.pid;
          try {
            const { b, m } = this.findMesh(it.bundle, it.pid); label = m.name; if (m.problem) throw new Error(m.problem);
            j.msg = `Checking model ${m.name} ${j.done + 1}/${items.length + models.length}`;
            const mesh = MESH.objToMesh(MESH.parseOBJ(it.obj), m.slots);       // validates the file early
            const key = `${b.name}__${m.pid}`.replace(/[^\w.-]/g, "_") + ".obj";
            await fsp.writeFile(path.join(dir, "models", key + ".new"), it.obj);
            add(b, { kind: "model", pid: m.pid, key, entry: { name: m.name, file: key + ".new", pack: it.pack || null, vertices: mesh.vc } });
          } catch (err) { skipped.push(`${label}: ${err.message}`); }
          j.done++;
        }
        for (const it of mats) {
          try {
            const b = this.catalog.bundles.find(x => x.name === it.bundle); if (!b) throw new Error("not in this version of the game");
            add(b, { kind: "mat", pid: it.material, entry: { name: it.material, colors: it.colors || {}, floats: it.floats || {}, pack: it.pack || null } });
          } catch (err) { skipped.push(`${it.material}: ${err.message}`); }
          j.done++;
        }
        if (!pending.size) throw new Error("Nothing could be installed. " + skipped.slice(0, 3).join("; "));
        let n = 0, written = 0;
        for (const [name, { b, list }] of pending) {
          j.msg = `Writing to the game file… ${++n}/${pending.size}`;
          const e = reg.bundles[name] ||= { off: b.off, size: b.size, repl: {} }; e.models ||= {}; e.mats ||= {};
          const tgtOf = x => x.kind === "tex" ? e.repl : x.kind === "mat" ? e.mats : e.models;
          const prev = list.map(x => [x, tgtOf(x)[x.pid]]);
          for (const x of list) tgtOf(x)[x.pid] = x.entry;
          try { await this.writeBundle(reg, name); }
          catch (err) {     // put this bundle's records back, keep going with the others
            for (const [x, p] of prev) { const tgt = tgtOf(x); if (p) tgt[x.pid] = p; else delete tgt[x.pid]; if (x.kind === "model") fs.rmSync(path.join(dir, "models", x.key + ".new"), { force: true }); }
            if (!Object.keys(e.repl).length && !Object.keys(e.models).length && !Object.keys(e.mats).length && !e.curSha) delete reg.bundles[name];
            this.saveReg(reg); for (const x of list) skipped.push(`${x.entry.name}: ${err.message}`); continue;
          }
          for (const x of list) if (x.kind === "model") { fs.renameSync(path.join(dir, "models", x.key + ".new"), path.join(dir, "models", x.key)); e.models[x.pid].file = x.key; }
          this.saveReg(reg); written += list.length;
        }
        if (!written) throw new Error("Nothing could be installed. " + skipped.slice(0, 3).join("; "));
        j.done++;
        return { installed: written, bundles: pending.size, skipped };
      } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    });
  }
  async writeBundle(reg, name) {
    const b = this.catalog.bundles.find(x => x.name === name), e = reg.bundles[name], dir = this.stateDir();
    const fh = await fsp.open(this.game.file, "r+").catch(err => { throw new Error(err.code === "EBUSY" || err.code === "EPERM" ? "The game file is in use. Close H3VR2 and Venture, then try again." : err.message); });
    try {
      const cur = Buffer.alloc(b.size); await fh.read(cur, 0, b.size, b.off);
      if (!e.origSha) {                        // first change to this bundle: back up the original
        if (cur.toString("latin1", 0, 7) !== "UnityFS") throw new Error("The game file doesn't match the scan. Scan again.");
        e.file = name.replace(/[^\w.-]/g, "_") + ".orig"; await fsp.writeFile(path.join(dir, "originals", e.file), cur);
        e.origSha = sha(cur); if (sha(await fsp.readFile(path.join(dir, "originals", e.file))) !== e.origSha) throw new Error("The backup didn't save correctly.");
      } else if (sha(cur) !== e.origSha && sha(cur) !== e.curSha) throw new Error(`${name} changed in the game file (game update?). Uninstall texture mods and scan again.`);
      const orig = e.origSha === sha(cur) ? cur : await fsp.readFile(path.join(dir, "originals", e.file));
      let out;
      const hasModels = Object.keys(e.models || {}).length, hasMats = Object.keys(e.mats || {}).length;
      if (!Object.keys(e.repl).length && !hasModels && !hasMats) out = orig;
      else {
        const read = async (p, l) => orig.subarray(p, p + l), info = await bundleInfo(read, orig.subarray(0, 128));
        const data = await readData(read, info, 0, info.usize);
        for (const [pid, r] of Object.entries(e.repl)) {
          const t = b.tex.find(x => x.pid === pid), loc = t.sd || t.inl, node = info.nodes.find(n => n.name === loc.node);
          const rep = await fsp.readFile(path.join(dir, "replacements", r.bin)); if (rep.length !== loc.size) throw new Error("replacement size mismatch");
          rep.copy(data, node.off + loc.off);
        }
        let binfo = info, bdata = data;
        if (hasModels) {
          const models = []; for (const [pid, m] of Object.entries(e.models)) models.push({ pid, obj: await fsp.readFile(path.join(dir, "models", m.file), "utf8") });
          const r = MESH.applyModels(module.exports._internal, info, data, models); binfo = { ...info, nodes: r.nodes }; bdata = r.data;
        }
        if (hasMats) {
          const r = MESH.applyMaterials(module.exports._internal, binfo, bdata, Object.entries(e.mats).map(([material, m]) => ({ material, colors: m.colors, floats: m.floats })));
          binfo = { ...binfo, nodes: r.nodes }; bdata = r.data;
        }
        const nb = buildBundle(binfo, bdata);
        if (nb.length > b.size) throw new Error(`The changes to ${name} don't fit in the game file (${nb.length} > ${b.size} bytes). Use a less detailed picture or model.`);
        nb.writeBigInt64BE(BigInt(b.size), readHeader(nb).end - 20);   // header size field = original length (padding follows the data)
        if (readHeader(nb).size !== b.size || readHeader(nb).uv !== info.h.uv) throw new Error("Bundle header check failed.");
        out = Buffer.concat([nb, Buffer.alloc(b.size - nb.length)]);
      }
      await fh.write(out, 0, out.length, b.off); await fh.sync();
      const back = Buffer.alloc(b.size); await fh.read(back, 0, b.size, b.off);
      if (!back.equals(out)) throw new Error("Writing to the game file didn't verify. Use Uninstall all to put the originals back.");
      e.curSha = sha(out);
      if (!Object.keys(e.repl).length && !Object.keys(e.models || {}).length && !Object.keys(e.mats || {}).length) { fs.rmSync(path.join(dir, "originals", e.file), { force: true }); delete reg.bundles[name]; }
    } finally { await fh.close(); }
  }
  uninstall(which) { // which: [{bundle, pid}] or "all"
    return this.run("uninstall", 1, async j => {
      await this.loadCatalog(); const reg = this.loadReg(), dir = this.stateDir(), touched = new Set();
      for (const [name, e] of Object.entries(reg.bundles)) {
        for (const pid of Object.keys(e.repl)) if (which === "all" || which.some(w => w.bundle === name && String(w.pid) === pid && w.kind !== "model")) {
          for (const f of [e.repl[pid].bin, e.repl[pid].png]) fs.rmSync(path.join(dir, "replacements", f), { force: true });
          delete e.repl[pid]; touched.add(name);
        }
        for (const mn of Object.keys(e.mats || {})) if (which === "all" || which.some(w => w.bundle === name && w.kind === "material" && w.material === mn)) { delete e.mats[mn]; touched.add(name); }
        for (const pid of Object.keys(e.models || {})) if (which === "all" || which.some(w => w.bundle === name && String(w.pid) === pid && w.kind === "model")) {
          fs.rmSync(path.join(dir, "models", e.models[pid].file), { force: true }); delete e.models[pid]; touched.add(name);
        }
      }
      j.total = touched.size + 1; j.msg = "Restoring the original game content…";
      for (const name of touched) { await this.writeBundle(reg, name); j.done++; }
      this.saveReg(reg); j.done++; return { restored: touched.size };
    });
  }
  installed() { const reg = this.loadReg(), out = []; for (const [bundle, e] of Object.entries(reg.bundles)) for (const [pid, r] of Object.entries(e.repl)) out.push({ bundle, pid, name: r.name, pack: r.pack }); return out; }
  installedMaterials() { const reg = this.loadReg(), out = []; for (const [bundle, e] of Object.entries(reg.bundles)) for (const [material, m] of Object.entries(e.mats || {})) out.push({ bundle, material, pack: m.pack, kind: "material" }); return out; }
  installedModels() { const reg = this.loadReg(), out = []; for (const [bundle, e] of Object.entries(reg.bundles)) for (const [pid, m] of Object.entries(e.models || {})) out.push({ bundle, pid, name: m.name, pack: m.pack, vertices: m.vertices, kind: "model" }); return out; }
  findMesh(bundleName, pid) {
    const b = this.catalog?.bundles.find(x => x.name === bundleName); if (!b) throw new Error("Unknown bundle " + bundleName);
    const m = (b.mesh || []).find(x => x.pid === String(pid)); if (!m) throw new Error("Unknown model part in " + bundleName);
    return { b, m };
  }
  // OBJ of a model part as the game has it (originals only)
  async exportModel(bundleName, pid) {
    await this.loadCatalog(); const { b, m } = this.findMesh(bundleName, pid); if (m.problem) throw new Error(m.problem);
    const buf = await this.originalBundle(b), read = async (p, l) => buf.subarray(p, p + l), info = await bundleInfo(read, buf.subarray(0, 128));
    return MESH.exportOBJ(module.exports._internal, info, await readData(read, info, 0, info.usize), pid);
  }
  applyModels(items) { return this.apply([], items); }
  // .h3 pack: gzip JSON with the PNGs and OBJs of installed replacements
  async exportPack(meta, sel) {
    const reg = this.loadReg(), dir = this.stateDir(), textures = [];
    for (const it of this.installed()) if (!sel || sel.some(s => s.bundle === it.bundle && String(s.pid) === it.pid && s.kind !== "model")) {
      const { t } = this.find(it.bundle, it.pid); const r = reg.bundles[it.bundle].repl[it.pid];
      textures.push({ bundle: it.bundle, texture: t.name, pid: it.pid, width: t.w, height: t.h, png: (await fsp.readFile(path.join(dir, "replacements", r.png))).toString("base64") });
    }
    const models = [];
    for (const it of this.installedModels()) if (!sel || sel.some(x => x.bundle === it.bundle && String(x.pid) === it.pid && x.kind === "model")) {
      const r = reg.bundles[it.bundle].models[it.pid];
      models.push({ bundle: it.bundle, part: it.name, pid: it.pid, obj: await fsp.readFile(path.join(dir, "models", r.file), "utf8") });
    }
    const materials = this.installedMaterials().filter(it => !sel || sel.some(x => x.bundle === it.bundle && x.kind === "material" && x.material === it.material))
      .map(it => { const m = reg.bundles[it.bundle].mats[it.material]; return { bundle: it.bundle, material: it.material, colors: m.colors, floats: m.floats }; });
    if (!textures.length && !models.length && !materials.length) throw new Error("No installed mods to put in a pack.");
    return zlib.gzipSync(Buffer.from(JSON.stringify({ format: "h3vr2-mod", version: materials.length ? 3 : models.length ? 2 : 1, game: "footlong.base", name: meta.name || "My mod pack", author: meta.author || "", description: meta.description || "", textures, models, materials })));
  }
  readPack(buf) {
    let j; try { j = JSON.parse(zlib.gunzipSync(buf).toString("utf8")); } catch (e) { throw new Error("That isn't an .h3 mod file."); }
    if (j.format !== "h3vr2-mod") throw new Error("That isn't an .h3 mod file.");
    if (j.game && j.game !== "footlong.base") throw new Error("This pack is for content the editor doesn't change.");
    const items = [], missing = [];
    for (const t of j.textures || []) {
      const b = this.catalog?.bundles.find(x => x.name === t.bundle); const tx = b && (b.tex.find(x => x.name === t.texture && x.pid === String(t.pid)) || b.tex.find(x => x.name === t.texture));
      if (!tx) { missing.push(t.texture); continue; }
      items.push({ bundle: b.name, pid: tx.pid, texture: tx.name, png: Buffer.from(t.png, "base64"), pack: j.name });
    }
    const models = [];
    for (const m of j.models || []) {
      const b = this.catalog?.bundles.find(x => x.name === m.bundle); const mm = b && ((b.mesh || []).find(x => x.name === m.part && x.pid === String(m.pid)) || (b.mesh || []).find(x => x.name === m.part));
      if (!mm || typeof m.obj !== "string") { missing.push(m.part); continue; }
      models.push({ bundle: b.name, pid: mm.pid, part: mm.name, obj: m.obj, pack: j.name });
    }
    const materials = [];
    for (const m of j.materials || []) {
      const b = this.catalog?.bundles.find(x => x.name === m.bundle);
      const okVals = o => o && typeof o === "object" && Object.entries(o).every(([k, v]) => /^_\w+$/.test(k) && (Array.isArray(v) ? v.length >= 3 && v.length <= 4 && v.every(Number.isFinite) : Number.isFinite(v)));
      if (!b || typeof m.material !== "string" || !okVals(m.colors || {}) || !okVals(m.floats || {})) { missing.push(m.material || "material"); continue; }
      materials.push({ bundle: b.name, material: m.material, colors: m.colors || {}, floats: m.floats || {}, pack: j.name });
    }
    return { name: j.name, author: j.author, description: j.description, items, models, materials, missing };
  }
}
function flipRows(buf, w, h) { const row = w * 4, out = Buffer.allocUnsafe(buf.length); for (let y = 0; y < h; y++) buf.copy(out, (h - 1 - y) * row, y * row, y * row + row); return out; }

module.exports = { TexEngine, FMT, ASTC, _internal: { lz4dec, lzmaUnity, lzmaUnityDec, bundleInfo, readData, buildBundle, parseSerialized, readTree, readHeader, R, mipSizes } };
