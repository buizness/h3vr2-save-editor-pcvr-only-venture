# H3VR2 Save Editor (PCVR · Venture edition)

A Windows save editor for the single-player game **H3VR2**, with an H3VR2-style facility theme,
a built-in item wiki and a storage grid like the game's.

> Not affiliated with or endorsed by RUST LTD. Single-player saves only. No game art is included:
> item pictures load live from the [H3VR2 Wiki](https://wiki.h3vr2.com) when you're online.

Based on the MIT-licensed [h3vr2-save-editor by boybopper11](https://github.com/boybopper11/h3vr2-save-editor):
the save rules, safety checks and item catalog come from that project, ported to JavaScript.

## Download

| What | Link |
|---|---|
| **The app** (Windows exe) | [Releases](../../releases): get **H3VR2-Save-Editor-single.zip** |
| **Source code** (zip of everything in this repository) | [Download source code](https://github.com/buizness/h3vr2-save-editor-pcvr-only-venture/archive/refs/heads/main.zip) |
| Fork it | Click **Fork** at the top right of this page to make your own copy |

Extract **H3VR2-Save-Editor-single.zip** and run
`H3VR2 Save Editor.exe`. The first launch unpacks the app to `%LOCALAPPDATA%\H3VR2SaveEditor`
(a few seconds); later launches open right away. Windows may warn that the app isn't signed:
click **More info → Run anyway**.

## What it edits

| Tab | What you can change |
|---|---|
| Economy | Money, meat, metal, mustard (warns above your base's capacity) |
| Progress | XP and level |
| Spawner | VendO unlocks, as a searchable folder tree |
| Base & Levels | Base upgrades, level unlocks, merchants, loadouts, Canned Meat |
| Meatmas | The hub's Meatmas tree: see what's on it, hang squornaments, lights and toppers where you click, or deck it out in one go |
| Storage | The game's storage grid; place any storable item where you click, paying with money, VendO resources, or free |
| Textures | Desktop app only: browse the game's textures, replace any with your own picture, share them as `.h3` packs; originals are backed up and Uninstall puts them back |
| Worn gear / Cosmetics | Head, face, chest, belt, backpack, ears; gloves and outfit |
| Store stock | Item and price of every shop box |
| Scans | WienRpedia scans, with Mark all scanned |
| Wiki | All 751 items by category, with wiki pictures, details and quick actions |
| All files | Every raw value in the save |

## Safety

- Every save first copies the whole profile to `Documents\My Games\H3VR2_SaveBackups`;
  **Restore backup…** puts one back.
- Saving is refused during a facility run, for a save that has never done a run, and if the game
  changed the files after you opened them. Written files are read back and checked.
- Only the files you edit are rewritten, and numbers keep the exact text the game wrote.
- **Experimental:** only capsules are confirmed to load when added to storage. Guns, magazines,
  gear and bags are added empty (no magazine, no contents). Test one item before adding many.

## Texture mods (`.h3` packs)

The Textures tab reads H3VR2's content file in Venture (`footlong.base.hdog`), lists every texture, and swaps in your own
pictures. A swapped texture keeps its original format (ASTC), size and mip levels; the edited bundle is re-packed with LZMA,
padded and written back in its original spot, so nothing else in the file moves. Originals are backed up to
`%LOCALAPPDATA%\H3VR2SaveEditor\textures` and **Uninstall** restores them byte-for-byte. The paid preorder content
(`footlong.preorder_meta.hdog`) is never read or changed, and packs can't add or unlock items.

## Model mods

The Models tab lists every part of every gun (each moving part is its own model, e.g. `AK74Fore_MuzzleBrake`) and swaps in
your own 3D model from an OBJ file. **Save original** exports a part as OBJ for Blender; **Replace** (or dropping
`PartName.obj` files) installs your version, with a 3D before/after preview. The new part can have any number of points; it keeps
the original's position, materials and movement. Only static parts are supported (not skinned or blend-shape meshes).

How it works: the Mesh object is re-serialized from its type tree with the new vertex/index data and bounds, the bundle's
serialized file is rebuilt (later objects shifted, object table updated), the new vertex stream is appended to the `.resS`,
and the bundle is re-packed and written back into its original slot like texture mods. Unity is left-handed, so OBJ X is
mirrored and triangle winding flipped on the way in and out.

An `.h3` pack is gzip-compressed JSON: `{"format":"h3vr2-mod","version":2,"game":"footlong.base","name","author","description",
"textures":[{"bundle","texture","pid","width","height","png"}],"models":[{"bundle","part","pid","obj"}]}` with the PNGs
base64-encoded and the models as OBJ text. Version 3 packs add `"materials":[{"bundle","material","colors":{"_Prop":[r,g,b,a]},"floats":{"_Prop":n}}]`,
which change a material's colour and number settings in place. Version 1 and 2 packs still open.

Texture encoding uses ARM's astcenc (Apache-2.0); previews use texture2ddecoder-wasm (MIT); LZMA uses LZMA-JS (MIT).

## Builds

| File | What it is |
|---|---|
| `H3VR2 Save Editor.exe` (single file, ~160 MB) | The desktop app (Electron) packed in a launcher |
| `H3VR2 Save Editor Lite.exe` (~6 MB) | Same editor in an Edge/Chrome app window |
| `H3VR2 Save Editor.html` | Browser version for Edge/Chrome. Browsers can't open AppData, so copy your Profile folder to Documents first |

## Building from source

Needs Python 3, Go 1.22+, Node 20+ and `zip` (Linux, macOS or WSL work). Run `./build.sh`; everything
lands in `dist/`.

- `web/template.html` – the editor (UI, save model, Wiki and storage grid), one self-contained page
- `web/catalog/` – item catalog from the original project
- `desktop/` – Electron app: `main.js` (window), `server.js` (local file service limited to folders you open)
- `launcher/` – single-file launcher that unpacks and starts the desktop app
- `lite/` – small Go exe with the same file service, using an Edge/Chrome app window
- `tools/` – page build and exe icon/version scripts

## License

MIT – see [LICENSE](LICENSE) (original copyright notice kept). Electron and Chromium licenses ship
with the desktop app.
