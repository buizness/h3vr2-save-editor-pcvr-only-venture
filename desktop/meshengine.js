"use strict";
// H3VR2 Save Editor — model engine: read a Unity Mesh, export it as OBJ, and rebuild it from an OBJ.
// Works on static meshes (no skinning, no blend shapes, no mesh compression).

/* ---------------- type-tree writer (mirror of texengine's readTree) ---------------- */
class W {
  constructor(le) { this.le = le; this.parts = []; this.len = 0; }
  push(b) { this.parts.push(b); this.len += b.length; }
  u8(v) { const b = Buffer.alloc(1); b.writeUInt8(v & 0xff); this.push(b); }
  i8(v) { const b = Buffer.alloc(1); b.writeInt8(v); this.push(b); }
  u16(v) { const b = Buffer.alloc(2); this.le ? b.writeUInt16LE(v) : b.writeUInt16BE(v); this.push(b); }
  i16(v) { const b = Buffer.alloc(2); this.le ? b.writeInt16LE(v) : b.writeInt16BE(v); this.push(b); }
  u32(v) { const b = Buffer.alloc(4); this.le ? b.writeUInt32LE(v >>> 0) : b.writeUInt32BE(v >>> 0); this.push(b); }
  i32(v) { const b = Buffer.alloc(4); this.le ? b.writeInt32LE(v) : b.writeInt32BE(v); this.push(b); }
  i64(v) { const b = Buffer.alloc(8); this.le ? b.writeBigInt64LE(BigInt(v)) : b.writeBigInt64BE(BigInt(v)); this.push(b); }
  u64(v) { const b = Buffer.alloc(8); this.le ? b.writeBigUInt64LE(BigInt(v)) : b.writeBigUInt64BE(BigInt(v)); this.push(b); }
  f32(v) { const b = Buffer.alloc(4); this.le ? b.writeFloatLE(v) : b.writeFloatBE(v); this.push(b); }
  f64(v) { const b = Buffer.alloc(8); this.le ? b.writeDoubleLE(v) : b.writeDoubleBE(v); this.push(b); }
  align(n = 4) { const p = Math.ceil(this.len / n) * n - this.len; if (p) this.push(Buffer.alloc(p)); }
  out() { return Buffer.concat(this.parts, this.len); }
}
// bytes value: {at,len} into src, or a Buffer
const bytesOf = (v, src) => Buffer.isBuffer(v) ? v : src.subarray(v.at, v.at + v.len);
function writeTree(nodes, obj, src, le) {
  const w = new W(le);
  const kids = idx => { const lv = nodes[idx].level, res = []; for (let j = idx + 1; j < nodes.length && nodes[j].level > lv; j++) if (nodes[j].level === lv + 1) res.push(j); return res; };
  function put(idx, v) {
    const n = nodes[idx], ch = kids(idx);
    if (n.type === "string") { const b = Buffer.from(v, "utf8"); w.i32(b.length); w.push(b); w.align(4); return; }
    if (n.type === "TypelessData") { const b = bytesOf(v, src); w.i32(b.length); w.push(b); if (n.meta & 0x4000) w.align(4); return; }
    if (ch.length === 1 && nodes[ch[0]].type === "Array") return put(ch[0], v);
    if (n.type === "Array") {
      const dataN = ch[1], dt = nodes[dataN];
      if (["char", "UInt8", "SInt8", "bool"].includes(dt.type) && dt.size === 1) { const b = bytesOf(v, src); w.i32(b.length); w.push(b); }
      else { w.i32(v.length); for (const e of v) put(dataN, e); }
      if (n.meta & 0x4000) w.align(4);
      return;
    }
    if (ch.length) { for (const c of ch) put(c, v[nodes[c].name]); if (n.meta & 0x4000) w.align(4); return; }
    switch (n.type) {
      case "bool": case "UInt8": case "char": w.u8(v); break; case "SInt8": w.i8(v); break;
      case "SInt16": case "short": w.i16(v); break; case "UInt16": case "unsigned short": w.u16(v); break;
      case "SInt32": case "int": w.i32(v); break; case "UInt32": case "unsigned int": case "Type*": w.u32(v); break;
      case "SInt64": case "long long": w.i64(v); break; case "UInt64": case "unsigned long long": case "FileSize": w.u64(v); break;
      case "float": w.f32(v); break; case "double": w.f64(v); break;
      default: if (n.size === 4) w.u32(v); else if (n.size === 8) w.u64(v); else if (n.size === 2) w.u16(v); else if (n.size === 1) w.u8(v); else throw new Error("unknown field " + n.type);
    }
    if (n.meta & 0x4000) w.align(4);
  }
  for (const c of kids(0)) put(c, obj[nodes[c].name]);
  return w.out();
}

/* ---------------- serialized-file rewrite: replace objects, shift the rest ---------------- */
// objs from parseSerialized must carry entryAt (position of the table entry's byteStart field)
function rewriteSerialized(ser, sf, replacements /* Map pathId(string) -> Buffer */) {
  const dataOffset = Number(ser.readBigInt64BE(32));
  const order = [...sf.objects].sort((a, b) => a.start - b.start);
  const ALIGN = order.every(o => (o.start - dataOffset) % 16 === 0) ? 16 : 8;
  const out = [ser.subarray(0, dataOffset)]; let pos = dataOffset, prevEnd = dataOffset;
  const fixes = [];
  for (const ob of order) {
    const body = replacements.get(String(ob.pathId)) || ser.subarray(ob.start, ob.start + ob.size);
    const rel = pos - dataOffset, pad = Math.ceil(rel / ALIGN) * ALIGN - rel;   // keep the file's object alignment
    if (pad) out.push(Buffer.alloc(pad)); pos += pad;
    fixes.push([ob, pos - dataOffset, body.length]);
    out.push(body); pos += body.length; prevEnd = ob.start + ob.size;
  }
  const tail = ser.subarray(prevEnd); if (tail.length) { out.push(tail); pos += tail.length; }
  const nb = Buffer.concat(out, pos);
  for (const [ob, start, size] of fixes) {
    if (sf.le) { nb.writeBigInt64LE(BigInt(start), ob.entryAt); nb.writeUInt32LE(size, ob.entryAt + 8); }
    else { nb.writeBigInt64BE(BigInt(start), ob.entryAt); nb.writeUInt32BE(size, ob.entryAt + 8); }
  }
  nb.writeBigInt64BE(BigInt(nb.length), 24);
  return nb;
}

/* ---------------- vertex formats ---------------- */
const FSIZE = [4, 2, 1, 1, 2, 2, 1, 1, 2, 2, 4, 4];
const h32 = new Float32Array(1), hu = new Uint32Array(h32.buffer);
function toHalf(f) { h32[0] = f; const x = hu[0], s = (x >>> 16) & 0x8000; const e = ((x >>> 23) & 0xff) - 127 + 15, m = (x >>> 13) & 0x3ff; if (e <= 0) return s; if (e >= 31) return s | 0x7c00; return s | (e << 10) | m; }
function fromHalf(h) { const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff; if (e === 0) return s * m * 2 ** -24; if (e === 31) return m ? NaN : s * Infinity; return s * (1 + m / 1024) * 2 ** (e - 15); }
function rdComp(b, o, fmt) {
  switch (fmt) {
    case 0: return b.readFloatLE(o); case 1: return fromHalf(b.readUInt16LE(o));
    case 2: return b[o] / 255; case 3: return Math.max(-1, b.readInt8(o) / 127);
    case 4: return b.readUInt16LE(o) / 65535; case 5: return Math.max(-1, b.readInt16LE(o) / 32767);
    case 6: return b[o]; case 7: return b.readInt8(o); case 8: return b.readUInt16LE(o); case 9: return b.readInt16LE(o);
    case 10: return b.readUInt32LE(o); case 11: return b.readInt32LE(o);
  } throw new Error("vertex format " + fmt);
}
function wrComp(b, o, fmt, v) {
  const cl = (x, a, z) => Math.min(z, Math.max(a, x));
  switch (fmt) {
    case 0: return b.writeFloatLE(v, o); case 1: return b.writeUInt16LE(toHalf(v), o);
    case 2: return b.writeUInt8(Math.round(cl(v, 0, 1) * 255), o); case 3: return b.writeInt8(Math.round(cl(v, -1, 1) * 127), o);
    case 4: return b.writeUInt16LE(Math.round(cl(v, 0, 1) * 65535), o); case 5: return b.writeInt16LE(Math.round(cl(v, -1, 1) * 32767), o);
    case 6: return b.writeUInt8(cl(Math.round(v), 0, 255), o); case 7: return b.writeInt8(cl(Math.round(v), -128, 127), o);
    case 8: return b.writeUInt16LE(cl(Math.round(v), 0, 65535), o); case 9: return b.writeInt16LE(cl(Math.round(v), -32768, 32767), o);
    case 10: return b.writeUInt32LE(Math.max(0, Math.round(v)), o); case 11: return b.writeInt32LE(Math.round(v), o);
  } throw new Error("vertex format " + fmt);
}
// channel -> {stream, offset, format, dim}; streams -> {stride, start}
function layout(vd, vc) {
  const ch = vd.m_Channels.map(c => ({ stream: c.stream, offset: c.offset, format: c.format, dim: c.dimension & 0xf }));
  const ns = ch.reduce((m, c) => c.dim ? Math.max(m, c.stream + 1) : m, 0), streams = []; let pos = 0;
  for (let s = 0; s < ns; s++) {
    const stride = ch.filter(c => c.dim && c.stream === s).reduce((a, c) => a + FSIZE[c.format] * c.dim, 0);
    streams.push({ stride, start: pos }); pos += stride * vc; pos = Math.ceil(pos / 16) * 16;
  }
  const total = streams.length ? streams[ns - 1].start + streams[ns - 1].stride * vc : 0;
  return { ch, streams, total };
}

/* ---------------- read a Mesh ---------------- */
function meshProblem(v) {
  if (v.m_MeshCompression) return "This part uses compressed model data.";
  if ((v.m_BindPose || []).length || (v.m_BoneNameHashes && (v.m_BoneNameHashes.len || v.m_BoneNameHashes.length))) return "This part is skinned (bends with bones), which isn't supported.";
  const sh = v.m_Shapes; if (sh && sh.vertices && sh.vertices.length) return "This part has blend shapes, which isn't supported.";
  const ch = v.m_VertexData.m_Channels; if (ch.length > 12 && ((ch[12]?.dimension & 0xf) || (ch[13]?.dimension & 0xf))) return "This part is skinned, which isn't supported.";
  if ((v.m_SubMeshes || []).some(s => s.topology !== 0)) return "This part isn't made of triangles.";
  return null;
}
// vbytes: the vertex data (from .resS or inline). Returns plain arrays.
function decodeMesh(v, vbytes, ibytes) {
  const vd = v.m_VertexData, vc = vd.m_VertexCount, L = layout(vd, vc);
  const get = (ci, k) => { const c = L.ch[ci]; if (!c || !c.dim) return null; const s = L.streams[c.stream], out = new Float32Array(vc * k);
    for (let i = 0; i < vc; i++) { const o = s.start + i * s.stride + c.offset; for (let d = 0; d < Math.min(k, c.dim); d++) out[i * k + d] = rdComp(vbytes, o + d * FSIZE[c.format], c.format); } return out; };
  const pos = get(0, 3), nrm = get(1, 3), uv = get(4, 2);
  const i32 = v.m_IndexFormat === 1, subs = [];
  for (const s of v.m_SubMeshes) {
    const n = s.indexCount, tri = new Uint32Array(n);
    for (let k = 0; k < n; k++) tri[k] = (i32 ? ibytes.readUInt32LE(s.firstByte + k * 4) : ibytes.readUInt16LE(s.firstByte + k * 2)) + (s.baseVertex || 0);
    subs.push(tri);
  }
  return { vc, pos, nrm, uv, subs };
}

/* ---------------- OBJ in/out (Unity is left-handed: x is mirrored, winding flipped) ---------------- */
function toOBJ(name, m) {
  const L = [`# H3VR2 Save Editor model export: ${name}`, `# ${m.vc} vertices, ${m.subs.length} material slot(s). Keep the slot groups when you edit.`, `o ${name}`];
  const f = x => (Math.abs(x) < 1e-9 ? 0 : x).toFixed(6);
  for (let i = 0; i < m.vc; i++) L.push(`v ${f(-m.pos[i * 3])} ${f(m.pos[i * 3 + 1])} ${f(m.pos[i * 3 + 2])}`);
  if (m.uv) for (let i = 0; i < m.vc; i++) L.push(`vt ${f(m.uv[i * 2])} ${f(m.uv[i * 2 + 1])}`);
  if (m.nrm) for (let i = 0; i < m.vc; i++) L.push(`vn ${f(-m.nrm[i * 3])} ${f(m.nrm[i * 3 + 1])} ${f(m.nrm[i * 3 + 2])}`);
  const ref = i => { const k = i + 1; return m.uv && m.nrm ? `${k}/${k}/${k}` : m.uv ? `${k}/${k}` : m.nrm ? `${k}//${k}` : `${k}`; };
  m.subs.forEach((tri, s) => {
    L.push(`g slot${s}`, `usemtl slot${s}`);
    for (let t = 0; t + 2 < tri.length; t += 3) L.push(`f ${ref(tri[t])} ${ref(tri[t + 2])} ${ref(tri[t + 1])}`);
  });
  return L.join("\n") + "\n";
}
function parseOBJ(text) {
  const P = [], T = [], N = [], groups = []; let cur = null;
  const group = name => { cur = groups.find(g => g.name === name); if (!cur) groups.push(cur = { name, faces: [] }); };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim(); if (!line || line[0] === "#") continue;
    const p = line.split(/\s+/), k = p[0];
    if (k === "v") P.push([+p[1], +p[2], +p[3]]);
    else if (k === "vt") T.push([+p[1], +(p[2] ?? 0)]);
    else if (k === "vn") N.push([+p[1], +p[2], +p[3]]);
    else if (k === "usemtl") group(p.slice(1).join(" ") || "default");
    else if (k === "f") {
      if (!cur) group("default");
      const vs = p.slice(1).map(s => { const [a, b, c] = s.split("/"); const ix = (x, arr) => x ? (+x < 0 ? arr.length + +x : +x - 1) : -1; return [ix(a, P), ix(b, T), ix(c, N)]; });
      for (let i = 1; i + 1 < vs.length; i++) cur.faces.push([vs[0], vs[i], vs[i + 1]]);
    }
  }
  if (!P.length) throw new Error("That OBJ file has no vertices.");
  groups.forEach(g => { if (g.faces.some(f => f.some(c => c[0] < 0 || c[0] >= P.length))) throw new Error("That OBJ file has a broken face."); });
  return { P, T, N, groups: groups.filter(g => g.faces.length) };
}
// OBJ -> unity-space mesh arrays split into `slots` submeshes
function objToMesh(obj, slots) {
  const map = new Map(), pos = [], uv = [], nrm = [], hasN = obj.N.length > 0, hasT = obj.T.length > 0;
  const subs = Array.from({ length: slots }, () => []);
  // groups named slotN go to that slot; otherwise in order; extra groups merge into the last slot
  const named = obj.groups.every(g => /^slot\d+$/.test(g.name));
  obj.groups.forEach((g, gi) => {
    let s = named ? +g.name.slice(4) : gi; if (s >= slots) s = slots - 1;
    for (const f of g.faces) {
      const ids = f.map(([a, b, c]) => {
        const key = a + "/" + b + "/" + c; let id = map.get(key);
        if (id === undefined) {
          id = pos.length / 3; map.set(key, id);
          const p = obj.P[a]; pos.push(-p[0], p[1], p[2]);
          const t = b >= 0 && obj.T[b] || [0, 0]; uv.push(t[0], t[1]);
          const n = c >= 0 && obj.N[c] || [0, 0, 0]; nrm.push(-n[0], n[1], n[2]);
        }
        return id;
      });
      subs[s].push(ids[0], ids[2], ids[1]);       // flip winding for left-handed space
    }
  });
  const vc = pos.length / 3; if (vc > 1000000) throw new Error("That model is too big (over a million vertices).");
  const P = new Float32Array(pos), U = new Float32Array(uv), Nn = new Float32Array(nrm);
  const all = subs.flat();
  if (!hasN || Nn.every(x => x === 0)) {                      // smooth normals
    Nn.fill(0);
    for (let t = 0; t < all.length; t += 3) { const [a, b, c] = [all[t], all[t + 1], all[t + 2]];
      const e1 = [P[b*3]-P[a*3], P[b*3+1]-P[a*3+1], P[b*3+2]-P[a*3+2]], e2 = [P[c*3]-P[a*3], P[c*3+1]-P[a*3+1], P[c*3+2]-P[a*3+2]];
      const n = [e1[1]*e2[2]-e1[2]*e2[1], e1[2]*e2[0]-e1[0]*e2[2], e1[0]*e2[1]-e1[1]*e2[0]];
      for (const v of [a, b, c]) for (let d = 0; d < 3; d++) Nn[v*3+d] -= n[d];   // left-handed: clockwise front faces
    }
  }
  for (let i = 0; i < vc; i++) { const l = Math.hypot(Nn[i*3], Nn[i*3+1], Nn[i*3+2]); if (l < 1e-12) { Nn[i*3] = 0; Nn[i*3+1] = 1; Nn[i*3+2] = 0; } else for (let d = 0; d < 3; d++) Nn[i*3+d] /= l; }
  // tangents from UVs
  const tan = new Float32Array(vc * 3), bit = new Float32Array(vc * 3), TG = new Float32Array(vc * 4);
  if (hasT) for (let t = 0; t < all.length; t += 3) {
    const [a, b, c] = [all[t], all[t + 1], all[t + 2]];
    const e1 = [0,1,2].map(d => P[b*3+d]-P[a*3+d]), e2 = [0,1,2].map(d => P[c*3+d]-P[a*3+d]);
    const du1 = U[b*2]-U[a*2], dv1 = U[b*2+1]-U[a*2+1], du2 = U[c*2]-U[a*2], dv2 = U[c*2+1]-U[a*2+1];
    const r = du1*dv2 - du2*dv1; if (!r) continue; const f = 1 / r;
    for (const v of [a, b, c]) for (let d = 0; d < 3; d++) { tan[v*3+d] += f*(dv2*e1[d]-dv1*e2[d]); bit[v*3+d] += f*(du1*e2[d]-du2*e1[d]); }
  }
  for (let i = 0; i < vc; i++) {
    const n = [Nn[i*3], Nn[i*3+1], Nn[i*3+2]]; let t = [tan[i*3], tan[i*3+1], tan[i*3+2]];
    const dt = t[0]*n[0]+t[1]*n[1]+t[2]*n[2]; t = t.map((x, d) => x - n[d]*dt); let l = Math.hypot(...t);
    if (l < 1e-8) { t = Math.abs(n[0]) < 0.9 ? [1,0,0] : [0,1,0]; const d2 = t[0]*n[0]+t[1]*n[1]+t[2]*n[2]; t = t.map((x, d) => x - n[d]*d2); l = Math.hypot(...t); }
    t = t.map(x => x / l);
    const cr = [n[1]*t[2]-n[2]*t[1], n[2]*t[0]-n[0]*t[2], n[0]*t[1]-n[1]*t[0]];
    const w = cr[0]*bit[i*3]+cr[1]*bit[i*3+1]+cr[2]*bit[i*3+2] < 0 ? -1 : 1;
    TG.set([t[0], t[1], t[2], w], i * 4);
  }
  return { vc, pos: P, nrm: Nn, uv: U, tan: TG, subs: subs.map(s => Uint32Array.from(s)) };
}

/* ---------------- write a Mesh ---------------- */
// returns { objBytes, vbytes } ; vbytes go to .resS when the original mesh was streamed
function buildMesh(v, nodes, src, le, m) {
  const vd = v.m_VertexData, L = layout(vd, m.vc), vb = Buffer.alloc(L.total);
  const fill = (ci, fn) => { const c = L.ch[ci]; if (!c || !c.dim) return; const s = L.streams[c.stream];
    for (let i = 0; i < m.vc; i++) { const o = s.start + i * s.stride + c.offset; for (let d = 0; d < c.dim; d++) wrComp(vb, o + d * FSIZE[c.format], c.format, fn(i, d)); } };
  fill(0, (i, d) => d < 3 ? m.pos[i * 3 + d] : 1);
  fill(1, (i, d) => d < 3 ? m.nrm[i * 3 + d] : 0);
  fill(2, (i, d) => m.tan[i * 4 + d]);
  fill(3, () => 1);                                            // vertex colour: white
  fill(4, (i, d) => d < 2 ? m.uv[i * 2 + d] : 0);
  for (let ci = 5; ci < 12; ci++) fill(ci, (i, d) => d < 2 ? m.uv[i * 2 + d] : 0);   // extra UV sets (e.g. lightmap) reuse UV0
  // bounds
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < m.vc; i++) for (let d = 0; d < 3; d++) { mn[d] = Math.min(mn[d], m.pos[i*3+d]); mx[d] = Math.max(mx[d], m.pos[i*3+d]); }
  const aabb = (lo, hi) => ({ m_Center: { x: (lo[0]+hi[0])/2, y: (lo[1]+hi[1])/2, z: (lo[2]+hi[2])/2 }, m_Extent: { x: (hi[0]-lo[0])/2, y: (hi[1]-lo[1])/2, z: (hi[2]-lo[2])/2 } });
  // indices
  const i32 = m.vc > 65535, isz = i32 ? 4 : 2, total = m.subs.reduce((a, s) => a + s.length, 0);
  const ib = Buffer.alloc(total * isz); let at = 0;
  const subs = m.subs.map((tri, k) => {
    const old = v.m_SubMeshes[k]; const first = at; let lo = Infinity, hi = -1; const bl = [Infinity,Infinity,Infinity], bh = [-Infinity,-Infinity,-Infinity];
    for (const x of tri) { i32 ? ib.writeUInt32LE(x, at) : ib.writeUInt16LE(x, at); at += isz; lo = Math.min(lo, x); hi = Math.max(hi, x); for (let d = 0; d < 3; d++) { bl[d] = Math.min(bl[d], m.pos[x*3+d]); bh[d] = Math.max(bh[d], m.pos[x*3+d]); } }
    if (!tri.length) { lo = 0; hi = -1; bl.fill(0); bh.fill(0); }
    return { ...old, firstByte: first, indexCount: tri.length, topology: 0, baseVertex: 0, firstVertex: lo, vertexCount: hi - lo + 1, localAABB: aabb(bl, bh) };
  });
  const nv = { ...v, m_SubMeshes: subs, m_IndexFormat: i32 ? 1 : 0, m_IndexBuffer: ib, m_LocalAABB: aabb(mn, mx),
    m_VertexData: { ...vd, m_VertexCount: m.vc } };
  const streamed = v.m_StreamData && v.m_StreamData.size > 0;
  if (streamed) nv.m_VertexData.m_DataSize = Buffer.alloc(0); else nv.m_VertexData.m_DataSize = vb;
  if ("m_MeshMetrics[0]" in v) { nv["m_MeshMetrics[0]"] = 1; nv["m_MeshMetrics[1]"] = 1; }
  return { nv, vbytes: streamed ? vb : null };
}

module.exports = { writeTree, rewriteSerialized, layout, meshProblem, decodeMesh, toOBJ, parseOBJ, objToMesh, buildMesh, toHalf, fromHalf };

/* ---------------- bundle-level helpers ---------------- */
function serNode(info) { return info.nodes.find(n => !n.name.endsWith(".resS") && !n.name.endsWith(".resource")) || info.nodes[0]; }
function meshObject(T, ser, sf, pid) {
  const ob = sf.objects.find(o => String(o.pathId) === String(pid) && o.type.classID === 43);
  if (!ob || !ob.type.nodes) throw new Error("That model part wasn't found.");
  return { ob, v: T.readTree(ob.type.nodes, new T.R(ser, sf.le, ob.start)) };
}
function vertexBytes(info, data, v, ser) {
  const sd = v.m_StreamData;
  if (sd && sd.size > 0) { const node = info.nodes.find(n => n.name === String(sd.path).split("/").pop()); if (!node) throw new Error("model data not found"); return data.subarray(node.off + Number(sd.offset), node.off + Number(sd.offset) + sd.size); }
  const ds = v.m_VertexData.m_DataSize; return ser.subarray(ds.at, ds.at + ds.len);
}
// export one mesh of an unpacked bundle as OBJ text
function exportOBJ(T, info, data, pid) {
  const sn = serNode(info), ser = data.subarray(sn.off, sn.off + sn.size), sf = T.parseSerialized(ser), { v } = meshObject(T, ser, sf, pid);
  const p = meshProblem(v); if (p) throw new Error(p);
  const ib = v.m_IndexBuffer;
  return toOBJ(v.m_Name, decodeMesh(v, vertexBytes(info, data, v, ser), ser.subarray(ib.at, ib.at + ib.len)));
}
// replace meshes: models = [{pid, obj (text)}]; returns {nodes, data} for buildBundle
function applyModels(T, info, data, models) {
  const sn = serNode(info), ser = Buffer.from(data.subarray(sn.off, sn.off + sn.size)), sf = T.parseSerialized(ser);
  const reps = new Map(), extra = {}, report = [];
  const nodeLen = n => n.size + (extra[n.name] ? extra[n.name].reduce((a, b) => a + b.length, 0) : 0);
  for (const md of models) {
    const { ob, v } = meshObject(T, ser, sf, md.pid);
    const p = meshProblem(v); if (p) throw new Error(`${v.m_Name}: ${p}`);
    const m = objToMesh(parseOBJ(md.obj), v.m_SubMeshes.length);
    const { nv, vbytes } = buildMesh(v, ob.type.nodes, ser, sf.le, m);
    if (vbytes) {
      const name = String(v.m_StreamData.path).split("/").pop(), node = info.nodes.find(n => n.name === name);
      const list = extra[name] ||= []; let end = nodeLen(node); const pad = Math.ceil(end / 16) * 16 - end;
      if (pad) { list.push(Buffer.alloc(pad)); end += pad; }
      list.push(vbytes); nv.m_StreamData = { ...v.m_StreamData, offset: end, size: vbytes.length };
    }
    reps.set(String(ob.pathId), writeTree(ob.type.nodes, nv, ser, sf.le));
    report.push({ name: v.m_Name, vertices: m.vc, triangles: m.subs.reduce((a, s) => a + s.length / 3, 0) });
  }
  const nser = rewriteSerialized(ser, sf, reps);
  const parts = [], nodes = []; let off = 0;
  for (const n of [...info.nodes].sort((a, b) => a.off - b.off)) {
    const body = n === sn ? [nser] : [data.subarray(n.off, n.off + n.size), ...(extra[n.name] || [])];
    const size = body.reduce((a, b) => a + b.length, 0);
    nodes.push({ ...n, off, size }); parts.push(...body); off += size;
  }
  return { nodes: info.nodes.map(n => nodes.find(x => x.name === n.name)), data: Buffer.concat(parts, off), report };
}
module.exports.exportOBJ = exportOBJ; module.exports.applyModels = applyModels; module.exports.serNode = serNode;

/* ---------------- material colour/float patches ---------------- */
// mats = [{material: name, colors: {_Prop: [r,g,b,a]}, floats: {_Prop: n}}]; returns {nodes, data, report}
function applyMaterials(T, info, data, mats) {
  const sn = serNode(info), ser = Buffer.from(data.subarray(sn.off, sn.off + sn.size)), sf = T.parseSerialized(ser);
  const reps = new Map(), report = [];
  for (const mt of mats) {
    const obs = sf.objects.filter(o => o.type.classID === 21 && o.type.nodes);
    let hit = 0;
    for (const ob of obs) {
      const v = T.readTree(ob.type.nodes, new T.R(ser, sf.le, ob.start)); if (v.m_Name !== mt.material) continue;
      const sp = v.m_SavedProperties; let changed = 0;
      for (const [k, c] of Object.entries(mt.colors || {})) { const e = sp.m_Colors.find(p => p.first === k); if (e) { e.second = { r: +c[0], g: +c[1], b: +c[2], a: +(c[3] ?? 1) }; changed++; } }
      for (const [k, f] of Object.entries(mt.floats || {})) { const e = sp.m_Floats.find(p => p.first === k); if (e) { e.second = +f; changed++; } }
      if (!changed) throw new Error(`material ${mt.material} has none of those settings`);
      reps.set(String(ob.pathId), writeTree(ob.type.nodes, v, ser, sf.le)); hit++; report.push({ material: mt.material, changed });
    }
    if (!hit) throw new Error(`material ${mt.material} wasn't found`);
  }
  const nser = rewriteSerialized(ser, sf, reps), parts = [], nodes = []; let off = 0;
  for (const n of [...info.nodes].sort((a, b) => a.off - b.off)) {
    const body = n === sn ? nser : data.subarray(n.off, n.off + n.size);
    nodes.push({ ...n, off, size: body.length }); parts.push(body); off += body.length;
  }
  return { nodes: info.nodes.map(n => nodes.find(x => x.name === n.name)), data: Buffer.concat(parts, off), report };
}
module.exports.applyMaterials = applyMaterials;
