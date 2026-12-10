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

function start({ page, localAppData, documents }) {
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
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const send = (code, body, type = "text/plain; charset=utf-8") => { res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" }); res.end(body); };
    try {
      if (req.headers.host !== addr) return send(403, "forbidden");
      if (url.pathname === "/") {
        const boot = JSON.stringify({ token, saves: findSaves(localAppData), backup, sep: path.sep }).replace(/</g, "\\u003c");
        return send(200, page.replace("/*H3EXE*/null", boot), "text/html; charset=utf-8");
      }
      if (!url.pathname.startsWith("/api/")) return send(404, "not found");
      if (req.headers["x-token"] !== token) return send(403, "forbidden");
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
