# -*- coding: utf-8 -*-
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "tools"))
import pcb_dfm as D

p = Path(os.path.join(os.path.dirname(__file__), "../_samples/ProPrj_小智Moon带氛围灯的圆屏Ai聊天机器人_2026-12-15.epro2"))
b = D.build_board(p)
print("board", round(b.width * D.MIL_MM, 1), "x", round(b.height * D.MIL_MM, 1), "mm")
for ref in ("C47", "C49", "LED13", "USB1", "U1"):
    comp = next((c for c in b.components if c.ref == ref), None)
    if not comp:
        print(ref, "not found")
        continue
    print(f"\n{ref} at ({comp.x * D.MIL_MM:.1f}, {comp.y * D.MIL_MM:.1f})mm angle {comp.angle} pads {len(comp.pads)}")
    for pad in comp.pads[:6]:
        x, y, w, h = pad.box
        print(f"   pad {pad.number}: x={x * D.MIL_MM:.2f} y={y * D.MIL_MM:.2f} w={w * D.MIL_MM:.2f} h={h * D.MIL_MM:.2f} mm")

print("\nvias near C47/C49:")
for v in b.vias:
    for ref in ("C47", "C49", "LED13", "USB1"):
        comp = next((c for c in b.components if c.ref == ref), None)
        if not comp:
            continue
        for pad in comp.pads:
            x0, y0, w, h = pad.box
            if x0 <= v.x <= x0 + w and y0 <= v.y <= y0 + h:
                print(f"   via {ref}.{pad.number} net={v.net} dia={v.diameter * D.MIL_MM:.2f} hole={v.hole * D.MIL_MM:.2f} pad={w * D.MIL_MM:.2f}x{h * D.MIL_MM:.2f}")