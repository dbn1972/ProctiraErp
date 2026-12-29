#!/usr/bin/env python3
"""Replace every secret value found in ../secrets/*.env (and shared.json values) in a file, in place."""
import json, pathlib, sys
sec = pathlib.Path(__file__).resolve().parent.parent / "secrets"
vals = set()
for f in sec.glob("*.env"):
    for line in f.read_text().splitlines():
        if "=" in line:
            v = line.split("=", 1)[1]
            if len(v) >= 12 and not v.startswith("/") and not v.startswith("http"):
                vals.add(v)
try:
    vals.update(v for v in json.loads((sec / "shared.json").read_text()).values() if len(v) >= 12)
except Exception:
    pass
for v in list(vals):
    if "://" in v and "@" in v:
        vals.add(v.split("://", 1)[1].split("@", 1)[0].split(":", 1)[-1])
for p in sys.argv[1:]:
    t = pathlib.Path(p).read_text(errors="replace")
    for v in sorted(vals, key=len, reverse=True):
        if v and len(v) >= 12:
            t = t.replace(v, "<redacted>")
    pathlib.Path(p).write_text(t)
