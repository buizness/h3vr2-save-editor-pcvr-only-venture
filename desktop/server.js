// Local file service for the editor page: lets the page read and write only the folders the
// user opens in it (plus the backup folder). Listens on 127.0.0.1 with a random token.
"use strict";
const http = require("http");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");

function findSaves(localAppData) {
  const users = path.join(localAppData, "Venture", "data", "users");
  let ids = [];
  try { ids = fs.readdirSync(users, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort(); } catch (e) { return []; }
  return ids.map(id => path.join(users, id, "com.rustltd.h3vr2", "external-data", "files", "SaveData"))
    .filter(p => { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } });
}

function start({ page, localAppData, documents, tex = null }) {
  const token = crypto.randomBytes(24).toString("hex");
  const backup = path.join(documents, "My Games"); // the page keeps backups in H3VR2_SaveBackups inside it
  fs.mkdirSync(path.join(backup, "H3VR2_SaveBackups"), { recursive: true });
  const roots = [];
  const same = (a, b) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  const allow = p => { p = path.resolve(p); if (!roots.some(r => same(r, p))) roots.push(p); };
  allow(backup);
  const inside = p => {
    p = path.resolve(p);
    for (const r of roots) {
      if (same(p, r)) return p;
      const pre = r.endsWith(path.sep) ? r : r + path.sep;
      if (process.platform === "win32" ? p.toLowerCase().startsWith(pre.toLowerCase()) : p.startsWith(pre)) return p;
    }
    throw Object.assign(new Error("that path is outside the folders opened in the editor"), { code: 400 });
  };

  let addr = "";
  const packs = new Map();
  const needTex = () => { if (!tex) throw Object.assign(new Error("Texture mods need the desktop app."), { code: 400 }); return tex; };
  const bodyOf = async req => { const chunks = []; let n = 0; for await (const c of req) { n += c.length; if (n > 256 * 1024 * 1024) throw Object.assign(new Error("too large"), { code: 400 }); chunks.push(c); } return Buffer.concat(chunks); };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const send = (code, body, type = "text/plain; charset=utf-8") => { res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" }); res.end(body); };
    const json = v => send(200, JSON.stringify(v), "application/json");
    try {
      if (req.headers.host !== addr) return send(403, "forbidden");
      if (url.pathname === "/") {
        const boot = JSON.stringify({ token, saves: findSaves(localAppData), backup, sep: path.sep, tex: !!tex }).replace(/</g, "\\u003c");
        return send(200, page.replace("/*H3EXE*/null", boot), "text/html; charset=utf-8");
      }
      if (!url.pathname.startsWith("/api/")) return send(404, "not found");
      const imgGet = req.method === "GET" && /^\/api\/tex\/(preview|png|icon)$/.test(url.pathname);   // <img> can't send headers
      if (req.headers["x-token"] !== token && !(imgGet && url.searchParams.get("t") === token)) return send(403, "forbidden");
      const ep = url.pathname.slice(5), arg = url.searchParams.get("path") || "";
      const post = () => { if (req.method !== "POST") throw Object.assign(new Error("POST only"), { code: 400 }); };
      switch (ep) {
        case "ping": return send(200, "");
        case "open": {
          const p = path.resolve(arg.trim().replace(/^["']|["']$/g, ""));
          let st; try { st = await fsp.stat(p); } catch (e) { throw Object.assign(new Error(`${p} doesn't exist`), { code: 400 }); }
          if (!st.isDirectory()) throw Object.assign(new Error(`${p} is a file, not a folder`), { code: 400 });
          allow(p);
          return send(200, JSON.stringify({ path: p, name: path.basename(p) }), "application/json");
        }
        case "stat": { const st = await fsp.stat(inside(arg)); return send(200, JSON.stringify({ kind: st.isDirectory() ? "directory" : "file", size: st.size }), "application/json"); }
        case "list": {
          const ents = await fsp.readdir(inside(arg), { withFileTypes: true });
          const out = ents.filter(e => e.isDirectory() || e.isFile()).map(e => ({ name: e.name, kind: e.isDirectory() ? "directory" : "file" }));
          return send(200, JSON.stringify(out), "application/json");
        }
        case "read": return send(200, await fsp.readFile(inside(arg)), "application/octet-stream");
        case "write": {
          post(); const p = inside(arg);
          const chunks = []; let n = 0;
          for await (const c of req) { n += c.length; if (n > 512 * 1024 * 1024) throw Object.assign(new Error("too large"), { code: 400 }); chunks.push(c); }
          const tmp = p + ".h3vr2-writing"; // write beside it, then swap in, so a failed write never leaves half a file
          await fsp.writeFile(tmp, Buffer.concat(chunks));
          try { await fsp.rename(tmp, p); } catch (e) { await fsp.rm(tmp, { force: true }); throw e; }
          return send(200, "");
        }
        case "mkdir": await fsp.mkdir(inside(arg), { recursive: true }); return send(200, "");
        case "tex/status": return json(tex ? tex.status() : { found: false, unavailable: true });
        case "tex/scan": post(); return json(needTex().scan());
        case "tex/job": return json(needTex().jobInfo());
        case "tex/bundles": { const c = await needTex().loadCatalog(); if (!c) return json(null);
          const inst = new Map(); for (const i of tex.installed()) inst.set(i.bundle, (inst.get(i.bundle) || 0) + 1);
          const minst = new Map(); for (const i of tex.installedModels()) minst.set(i.bundle, (minst.get(i.bundle) || 0) + 1);
          return json(c.bundles.map(b => ({ name: b.name, count: b.tex.length, modified: inst.get(b.name) || 0, models: (b.mesh || []).length, modelsModified: minst.get(b.name) || 0 })).filter(b => b.count || b.models)); }
        case "tex/list": { await needTex().loadCatalog(); const b = tex.catalog?.bundles.find(x => x.name === url.searchParams.get("bundle")); if (!b) throw new Error("unknown bundle");
          const inst = new Map(tex.installed().filter(i => i.bundle === b.name).map(i => [i.pid, i]));
          return json(b.tex.map(t => ({ pid: t.pid, name: t.name, w: t.w, h: t.h, fmt: t.fmt, mips: t.mips, replaceable: tex.replaceable(t), modified: !!inst.get(t.pid), pack: inst.get(t.pid)?.pack || null }))); }
        case "tex/preview": { const q = url.searchParams; const png = await needTex().preview(q.get("bundle"), q.get("pid"), Math.min(1024, Number(q.get("w")) || 256), q.get("mod") === "1"); return send(200, png, "image/png"); }
        case "tex/png": { const q = url.searchParams; await needTex().loadCatalog(); const { t } = tex.find(q.get("bundle"), q.get("pid")); const png = await tex.preview(q.get("bundle"), q.get("pid"), t.w, false);
          res.writeHead(200, { "Content-Type": "image/png", "Content-Disposition": `attachment; filename="${t.name.replace(/[^\w.-]/g, "_")}.png"`, "Cache-Control": "no-store" }); return res.end(png); }
        case "tex/installed": return json(needTex().installed());
        case "tex/find": { post(); await needTex().loadCatalog(); if (!tex.catalog) throw new Error("Scan the game first.");
          const want = new Set(JSON.parse((await bodyOf(req)).toString("utf8")).names.map(n => String(n).toLowerCase())), out = [];
          for (const b of tex.catalog.bundles) for (const t of b.tex) if (want.has(String(t.name).toLowerCase()))
            out.push({ name: t.name, bundle: b.name, pid: t.pid, w: t.w, h: t.h, fmt: t.fmt, replaceable: tex.replaceable(t) });
          return json(out); }
        case "tex/apply": { post(); const body = JSON.parse((await bodyOf(req)).toString("utf8"));
          return json(needTex().apply(body.items.map(i => ({ bundle: i.bundle, pid: String(i.pid), png: Buffer.from(i.png, "base64"), pack: i.pack || null })))); }
        case "tex/uninstall": { post(); const body = JSON.parse((await bodyOf(req)).toString("utf8")); return json(needTex().uninstall(body.all ? "all" : body.items)); }
        case "tex/export": { post(); const body = JSON.parse((await bodyOf(req)).toString("utf8")); const buf = await needTex().exportPack(body, body.items || null);
          res.writeHead(200, { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" }); return res.end(buf); }
        case "tex/readpack": { post(); await needTex().loadCatalog(); if (!tex.catalog) throw new Error("Scan the game first.");
          const pk = tex.readPack(await bodyOf(req)); const id = crypto.randomBytes(8).toString("hex"); packs.set(id, pk);
          return json({ id, name: pk.name, author: pk.author, description: pk.description, items: pk.items.map(i => ({ bundle: i.bundle, pid: i.pid, texture: i.texture })), models: pk.models.map(m => ({ bundle: m.bundle, pid: m.pid, part: m.part })), materials: pk.materials.map(m => ({ bundle: m.bundle, material: m.material })), missing: pk.missing }); }
        case "tex/applypack": { post(); const body = JSON.parse((await bodyOf(req)).toString("utf8")); const pk = packs.get(body.id); if (!pk) throw new Error("Open the pack again.");
          packs.delete(body.id); return json(needTex().apply(pk.items, pk.models, pk.materials)); }
        case "tex/models": { await needTex().loadCatalog(); if (!tex.catalog) return json(null);
          const inst = new Map(tex.installedModels().map(i => [i.bundle + "|" + i.pid, i])), q = (url.searchParams.get("q") || "").toLowerCase(), only = url.searchParams.get("bundle"), out = [];
          for (const b of tex.catalog.bundles) if (!only || b.name === only) for (const m of b.mesh || []) {
            const i = inst.get(b.name + "|" + m.pid);
            if (q && !(b.name || "").toLowerCase().includes(q) && !m.name.toLowerCase().includes(q) && !i) continue;
            out.push({ bundle: b.name, pid: m.pid, name: m.name, vc: m.vc, slots: m.slots, problem: m.problem, modified: !!i, vertices: i?.vertices, pack: i?.pack || null });
            if (out.length >= 600) break;
          }
          return json(out); }
        case "tex/modelobj": { const q = url.searchParams; const txt = await needTex().exportModel(q.get("bundle"), q.get("pid")); return send(200, txt, "text/plain; charset=utf-8"); }
        case "tex/modelapply": { post(); const body = JSON.parse((await bodyOf(req)).toString("utf8"));
          return json(needTex().applyModels(body.items.map(i => ({ bundle: i.bundle, pid: String(i.pid), obj: String(i.obj), pack: i.pack || null })))); }
        case "tex/icon": { const png = await needTex().itemIcon(url.searchParams.get("id") || "", Math.min(1024, Number(url.searchParams.get("w")) || 512));
          return png ? send(200, png, "image/png", { "Cache-Control": "max-age=86400" }) : send(404, "no picture"); }
        case "tex/installedmodels": return json(needTex().installedModels());
        case "remove": {
          post(); const p = inside(arg); const st = await fsp.stat(p);
          if (st.isDirectory()) throw Object.assign(new Error("only files can be removed"), { code: 400 });
          await fsp.unlink(p); return send(200, "");
        }
        default: return send(404, "not found");
      }
    } catch (e) {
      send(e.code === "ENOENT" ? 404 : 400, e.message || String(e));
    }
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => { addr = `127.0.0.1:${server.address().port}`; resolve({ url: `http://${addr}/`, server, backup }); });
  });
}

module.exports = { start, findSaves };
