# -*- coding: utf-8 -*-
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "tools"))
import pcb_dfm as D

p = Path(os.path.join(os.path.dirname(__file__), "../_samples/ProPrj_ESP-HDMI-Bridge_2026-12-15.epro2"))
docs = D.parse_docs(D.read_epru_text(p))
pcb = [d for d in docs if D.doc_type(d) == "PCB"][0]
rows = pcb["rows"]
layers = {}
for h, b in rows:
    if (h or {}).get("type") == "LAYER" and isinstance(b, dict):
        layers[b.get("layerId")] = (b.get("layerType"), b.get("name") or "")
print("layers:")
for k in sorted(layers, key=lambda x: (x is None, x)):
    print("  ", k, layers[k])

print("\nPOLY on layer 11:")
for h, b in rows:
    if (h or {}).get("type") == "POLY" and b.get("layerId") == 11:
        print("  polyType", b.get("polyType"), "pts", len(b.get("path") or []), "path0", json.dumps(b.get("path")[:9], ensure_ascii=False))

print("\nsample PAD from a FOOTPRINT doc:")
for d in docs:
    if D.doc_type(d) != "FOOTPRINT":
        continue
    for h, b in d["rows"]:
        if h.get("type") == "PAD":
            print("  ", json.dumps(b, ensure_ascii=False)[:400])
            break
    break

print("\nPOURED sample:")
for h, b in rows:
    if (h or {}).get("type") == "POURED":
        print("  ", json.dumps(b, ensure_ascii=False)[:300])
        break