"""Inline the item catalog into web/template.html and write the finished editor page."""
import json, pathlib, sys
root = pathlib.Path(__file__).resolve().parent.parent
cat = json.loads((root / "web/catalog/20261203O.json").read_text(encoding="utf-8"))
page = (root / "web/template.html").read_text(encoding="utf-8").replace(
    "/*CATALOG*/null", json.dumps(cat, separators=(",", ":"), ensure_ascii=False).replace("</", "<\\/"))
for out in sys.argv[1:] or ["dist/H3VR2 Save Editor.html"]:
    p = root / out; p.parent.mkdir(parents=True, exist_ok=True); p.write_text(page, encoding="utf-8"); print("wrote", p)
