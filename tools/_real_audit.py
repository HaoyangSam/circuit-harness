# -*- coding: utf-8 -*-
"""把 _samples 里的真实工程过一遍，输出“真实板长什么样”的对照表。

只看客观量：层数、尺寸、器件/焊盘/走线/过孔数量、最小线宽、最小间距、
最小过孔/孔径、铺铜、丝印位号数量。用来校准 DFM 阈值，而不是给每个工程打分。
"""
import glob
import json
import math
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "tools"))
import pcb_dfm as D

MIL = D.MIL_MM


def stats(path):
    b = D.build_board(Path(path))
    widths = sorted({round(t.width, 1) for t in b.tracks})
    min_w = min(widths) if widths else 0
    drills = sorted({round(v.hole, 1) for v in b.vias}) if b.vias else []
    dias = sorted({round(v.diameter, 1) for v in b.vias}) if b.vias else []
    longest = 0.0
    return {
        "name": os.path.basename(path).replace("ProPrj_", "").split("_2026")[0],
        "sizeMm": (round(b.width * MIL, 1), round(b.height * MIL, 1)),
        "layers": len(b.layers),
        "parts": len(b.components),
        "pads": len(b.pads),
        "tracks": len(b.tracks),
        "vias": len(b.vias),
        "pours": len(b.pours),
        "poured": b.poured_count,
        "mounting": b.mounting_count,
        "minTrackMil": min_w,
        "viaDrillMil": drills[:3],
        "viaDiaMil": dias[:3],
        "silk": len(b.silks),
        "cornerR": round(b.corner_radius * MIL, 2),
        "powerNets": len({t.net for t in b.tracks if D.is_power(t.net)}),
    }


def main():
    out = []
    for p in sorted(glob.glob("../_samples/*.epro2")):
        full = os.path.join(os.path.dirname(__file__), p)
        try:
            s = stats(full)
        except Exception as e:
            s = {"name": os.path.basename(p), "error": str(e)[:80]}
        out.append(s)
        print(json.dumps(s, ensure_ascii=False))
    Path(os.path.join(os.path.dirname(__file__), "out", "_real")).mkdir(parents=True, exist_ok=True)


if __name__ == "__main__":
    main()