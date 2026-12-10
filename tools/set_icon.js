// Usage: node tools/set_icon.js <exe> <icon.ico> <version e.g. 2.2.0>  (needs resedit from desktop/node_modules)
const ResEdit = require(require.resolve("resedit", { paths: [__dirname + "/../desktop"] })), fs = require("fs");
const [exePath, icoPath, ver = "2.2.0"] = process.argv.slice(2), v = ver.split(".").map(Number);
const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
const res = ResEdit.NtExecutableResource.from(exe);
const ico = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));
const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, groups[0]?.id ?? 1, groups[0]?.lang ?? 1033, ico.icons.map(i => i.data));
const vi = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0] || ResEdit.Resource.VersionInfo.createEmpty();
vi.setFileVersion(v[0], v[1], v[2], 0, 1033); vi.setProductVersion(v[0], v[1], v[2], 0, 1033);
vi.setStringValues({ lang: 1033, codepage: 1200 }, { ProductName: "H3VR2 Save Editor", FileDescription: "H3VR2 Save Editor",
  OriginalFilename: "H3VR2 Save Editor.exe", LegalCopyright: "MIT License", ProductVersion: ver, FileVersion: ver });
vi.outputToResourceEntries(res.entries); res.outputResource(exe);
fs.writeFileSync(exePath, Buffer.from(exe.generate())); console.log("icon and version set on", exePath);
