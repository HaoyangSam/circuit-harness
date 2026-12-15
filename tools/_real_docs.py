# -*- coding: utf-8 -*-
"""看一份真实工程里都有哪些记录类型、轮廓是怎么存的。"""
import json
import os
import sys
from collections import Counter
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "tools"))
import pcb_dfm as D


def dump(path, limit=2):
    docs = D.parse_docs(D.read_epru_text(Path(path)))
    pcb = [d for d in docs if D.doc_type(d) == "PCB"]
    print("=" * 72)
    print(os.path.basename(path)[:60], "docs:", len(docs), "pcb docs:", len(pcb))
    for i, d in enumerate(pcb[:2]):
        rows = d.get("rows", [])
        c = Counter((h or {}).get("type", "?") for h, p in rows)
        print(f"  doc{i} rows {len(rows)}", dict(sorted(c.items(), key=lambda kv: -kv[1])[:14]))
        for want in ("POLY", "PAD", "ATTR"):
            hits = [(h, p) for h, p in rows if (h or {}).get("type") == want][:limit]
            for h, p in hits:
                print(f"    {want} head={json.dumps(h, ensure_ascii=False)[:120]}")
                print(f"       payload={json.dumps(p, ensure_ascii=False)[:220]}")


for f in sys.argv[1:] or [
    "../_samples/ProPrj_泰山派1F街机【复刻简单】_2026-12-15.epro2",
    "../_samples/ProPrj_ESP-HDMI-Bridge_2026-12-15.epro2",
]:
    dump(os.path.join(os.path.dirname(__file__), f))
