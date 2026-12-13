// H3VR2 Save Editor: a desktop window around the editor page. The page does the editing;
// server.js reads and writes the save folders (AppData included) on its behalf.
"use strict";
const { app, BrowserWindow, Menu, shell, dialog, nativeImage } = require("electron");
const fs = require("fs");
const path = require("path");
const { start } = require("./server");

if (!app.requestSingleInstanceLock()) { app.quit(); return; }
let win = null;
app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

function makeTex() {
  try {
    const { TexEngine } = require("./texengine");
    return new TexEngine({ localAppData: process.env.LOCALAPPDATA || path.join(app.getPath("home"), "AppData", "Local"), nativeImage, astcencDir: path.join(__dirname, "astcenc"), log: m => console.log("[tex]", m) });
  } catch (e) { console.log("texture engine unavailable:", e.message); return null; }
}
app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  let srv;
  try {
    srv = await start({
      page: fs.readFileSync(path.join(__dirname, "page.html"), "utf8"),
      localAppData: process.env.LOCALAPPDATA || path.join(app.getPath("home"), "AppData", "Local"),
      documents: app.getPath("documents"),
      tex: makeTex(),
    });
  } catch (e) {
    dialog.showErrorBox("H3VR2 Save Editor", "Couldn't start: " + e.message);
    app.quit(); return;
  }
  const origin = new URL(srv.url).origin;
  win = new BrowserWindow({
    width: 1320, height: 860, minWidth: 820, minHeight: 520,
    title: "H3VR2 Save Editor", backgroundColor: "#121110", show: false,
    icon: path.join(__dirname, "icon.png"),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
  });
  win.once("ready-to-show", () => win.show());
  // Stay on the editor page; open web links (like the credits) in the normal browser.
  win.webContents.on("will-navigate", (e, url) => { if (new URL(url).origin !== origin) { e.preventDefault(); if (url.startsWith("https://")) shell.openExternal(url); } });
  win.webContents.setWindowOpenHandler(({ url }) => { if (url.startsWith("https://")) shell.openExternal(url); return { action: "deny" }; });
  win.on("page-title-updated", (e, t) => { e.preventDefault(); win.setTitle(t.startsWith("*") ? "H3VR2 Save Editor — unsaved changes" : "H3VR2 Save Editor"); });
  // Ask before closing with unsaved edits.
  win.webContents.on("will-prevent-unload", (e) => {
    const n = dialog.showMessageBoxSync(win, { type: "question", buttons: ["Close without saving", "Keep editing"], defaultId: 1, cancelId: 1,
      title: "Unsaved changes", message: "You have edits that aren't saved yet.", detail: "Close the editor and lose them?" });
    if (n === 0) e.preventDefault();
  });
  win.on("closed", () => { win = null; });
  await win.loadURL(srv.url);
});
app.on("window-all-closed", () => app.quit());
