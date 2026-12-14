#!/usr/bin/env python3
"""Structural geometry gate for an exported LCEDA `.epro2` PCB.

DFM rules answer "is this manufacturable"; this gate answers the more basic
question "is this electrically the board we routed". It exists because a
write-back can look complete while being fatally disconnected:

* a track that stops between two pads instead of on one (phantom open),
* two different nets whose copper overlaps (phantom short),
* a pour outline with no fill (everything looks there, nothing is connected).

All checks run on the written file, not on the intermediate model, so a
translation bug cannot hide.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
import pcb_dfm as dfm  # noqa: E402

MIL_MM = 0.0254
CLEARANCE_MM = 0.15


def rot(x: float, y: float, deg: float) -> tuple[float, float]:
    if not deg:
        return x, y
    a = math.radians(deg)
    c, s = math.cos(a), math.sin(a)
    return x * c - y * s, x * s + y * c


def pad_abs(comp: dict[str, Any], pad: dict[str, Any]) -> dict[str, Any]:
    lx = float(pad.get("centerX") or 0.0)
    ly = float(pad.get("centerY") or 0.0)
    rx, ry = rot(lx, ly, float(comp.get("angle") or 0.0))
    default = pad.get("defaultPad") or {}
    return {
        "num": str(pad.get("num") or ""),
        "cx": float(comp.get("x") or 0.0) + rx,
        "cy": float(comp.get("y") or 0.0) + ry,
        "w": float(default.get("width") or 0.0),
        "h": float(default.get("height") or 0.0),
        "angle": float(comp.get("angle") or 0.0) + float(pad.get("padAngle") or 0.0),
        "net": str(pad.get("netName") or ""),
        "layer": int(pad.get("layerId") or 1),
    }


def point_in_pad(px: float, py: float, pad: dict[str, Any], grow: float = 0.0) -> bool:
    dx, dy = px - pad["cx"], py - pad["cy"]
    lx, ly = rot(dx, dy, -pad["angle"])
    return abs(lx) <= pad["w"] / 2 + grow and abs(ly) <= pad["h"] / 2 + grow


def point_seg(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    vx, vy = bx - ax, by - ay
    wx, wy = px - ax, py - ay
    seg = vx * vx + vy * vy
    t = 0.0 if seg == 0 else max(0.0, min(1.0, (wx * vx + wy * vy) / seg))
    return math.hypot(px - (ax + t * vx), py - (ay + t * vy))


def seg_seg(ax: float, ay: float, bx: float, by: float,
            cx: float, cy: float, dx: float, dy: float) -> float:
    def cross(ox, oy, px, py, qx, qy):
        return (px - ox) * (qy - oy) - (py - oy) * (qx - ox)

    d1 = cross(ax, ay, bx, by, cx, cy)
    d2 = cross(ax, ay, bx, by, dx, dy)
    d3 = cross(cx, cy, dx, dy, ax, ay)
    d4 = cross(cx, cy, dx, dy, bx, by)
    if ((d1 > 0) != (d2 > 0)) and ((d3 > 0) != (d4 > 0)):
        return 0.0
    return min(
        point_seg(ax, ay, cx, cy, dx, dy),
        point_seg(bx, by, cx, cy, dx, dy),
        point_seg(cx, cy, ax, ay, bx, by),
        point_seg(dx, dy, ax, ay, bx, by),
    )


def load(path: Path) -> dict[str, Any]:
    docs = dfm.parse_docs(dfm.read_epru_text(path))
    pcb = next((d for d in docs if dfm.doc_type(d) == "PCB"), None)
    if pcb is None:
        raise ValueError("没有 PCB 文档")

    fps: dict[str, list[dict[str, Any]]] = {}
    for d in docs:
        if dfm.doc_type(d) != "FOOTPRINT":
            continue
        uid = str((d.get("meta") or {}).get("uuid") or "")
        fps[uid] = [b for h, b in d["rows"] if h.get("type") == "PAD" and isinstance(b, dict)]

    attrs: dict[str, list[dict[str, Any]]] = {}
    for h, b in pcb["rows"]:
        if h.get("type") == "ATTR" and isinstance(b, dict):
            attrs.setdefault(str(b.get("parentId") or ""), []).append(b)

    comps: list[dict[str, Any]] = []
    for h, b in pcb["rows"]:
        if h.get("type") != "COMPONENT" or not isinstance(b, dict):
            continue
        uid = str(h.get("id") or "")
        my = attrs.get(uid, [])
        ref = next((str(a.get("value")) for a in my if a.get("key") == "Designator"), "?")
        fp_uuid = next((str(a.get("value")) for a in my if a.get("key") == "Footprint"), "")
        comp = {
            "ref": ref, "uid": uid, "fp_uuid": fp_uuid,
            "x": float(b.get("x") or 0.0), "y": float(b.get("y") or 0.0),
            "angle": float(b.get("angle") or 0.0), "layer": int(b.get("layerId") or 1),
        }
        comp["pads"] = [pad_abs(comp, p) for p in fps.get(fp_uuid, [])]
        comps.append(comp)

    tracks = [
        {
            "net": str(b.get("netName") or ""), "layer": int(b.get("layerId") or 1),
            "a": (float(b.get("startX") or 0.0), float(b.get("startY") or 0.0)),
            "b": (float(b.get("endX") or 0.0), float(b.get("endY") or 0.0)),
            "w": float(b.get("width") or 0.0),
        }
        for h, b in pcb["rows"]
        if h.get("type") == "LINE" and isinstance(b, dict) and b.get("netName")
    ]
    vias = [
        {
            "net": str(b.get("netName") or ""),
            "x": float(b.get("centerX") or 0.0), "y": float(b.get("centerY") or 0.0),
            "d": float(b.get("viaDiameter") or 0.0),
        }
        for h, b in pcb["rows"]
        if h.get("type") == "VIA" and isinstance(b, dict)
    ]
    pours, poured = [], {}
    for h, b in pcb["rows"]:
        if h.get("type") == "POUR" and isinstance(b, dict):
            pours.append({"id": str(h.get("id")), "net": str(b.get("netName") or ""), "layer": int(b.get("layerId") or 1)})
        elif h.get("type") == "POURED":
            try:
                key = str(json.loads(str(h.get("id")))[1])
            except Exception:
                key = str(h.get("id"))
            poured[key] = len(((b or {}).get("pourFill") or []))
    pad_nets = {
        tuple(json.loads(str(h.get("id")))[1:3])
        for h, _ in pcb["rows"]
        if h.get("type") == "PAD_NET"
    }
    return {"components": comps, "tracks": tracks, "vias": vias,
            "pours": pours, "poured": poured, "pad_nets": pad_nets}


def check(path: Path) -> dict[str, Any]:
    b = load(path)
    pads = [p for c in b["components"] for p in c["pads"]]
    tracks, vias = b["tracks"], b["vias"]
    blockers: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []

    # 1) every track end must land on copper of its own net
    dangling = []
    for t in tracks:
        for end in (t["a"], t["b"]):
            hit_pad = [p for p in pads if point_in_pad(end[0], end[1], p)]
            same_pad = [p for p in hit_pad if p["net"] == t["net"]]
            hit_via = [v for v in vias if math.hypot(end[0] - v["x"], end[1] - v["y"]) <= v["d"] / 2]
            same_via = [v for v in hit_via if v["net"] == t["net"]]
            touch = any(
                point_seg(end[0], end[1], u["a"][0], u["a"][1], u["b"][0], u["b"][1]) <= max(u["w"], t["w"]) / 2
                for u in tracks
                if u is not t and u["layer"] == t["layer"]
            )
            if same_pad or same_via or touch:
                continue
            if hit_pad or hit_via:
                dangling.append({"net": t["net"], "at": end, "reason": "焊盘/过孔网络不一致"})
            else:
                dangling.append({"net": t["net"], "at": end, "reason": "端点悬空"})
    if dangling:
        blockers.append({
            "rule": "GEO-OPEN-001", "title": "走线端点未落在同网络焊盘上",
            "count": len(dangling), "items": dangling[:12],
        })

    # 2) different nets on the same layer must keep clearance
    shorted = []
    grid: dict[tuple[int, int, int], list[dict[str, Any]]] = {}
    cell = max(20.0, CLEARANCE_MM / MIL_MM * 2)
    for t in tracks:
        x0, x1 = sorted((t["a"][0], t["b"][0]))
        y0, y1 = sorted((t["a"][1], t["b"][1]))
        for gx in range(int(x0 // cell), int(x1 // cell) + 1):
            for gy in range(int(y0 // cell), int(y1 // cell) + 1):
                grid.setdefault((t["layer"], gx, gy), []).append(t)
    seen = set()
    for bucket in grid.values():
        for i, a in enumerate(bucket):
            for c in bucket[i + 1:]:
                if a["net"] == c["net"] or not a["net"] or not c["net"]:
                    continue
                key = tuple(sorted((id(a), id(c))))
                if key in seen:
                    continue
                seen.add(key)
                gap = seg_seg(a["a"][0], a["a"][1], a["b"][0], a["b"][1],
                              c["a"][0], c["a"][1], c["b"][0], c["b"][1])
                clear = (a["w"] + c["w"]) / 2 + CLEARANCE_MM / MIL_MM
                if gap < clear:
                    shorted.append({
                        "a": a["net"], "b": c["net"], "layer": a["layer"],
                        "at": [(round(a["a"][0], 1), round(a["a"][1], 1)), (round(c["b"][0], 1), round(c["b"][1], 1))],
                        "gapMm": round(gap * MIL_MM, 3),
                    })
    if shorted:
        blockers.append({
            "rule": "GEO-SHORT-001", "title": "不同网络铜箔间距不足",
            "count": len(shorted), "items": shorted[:10],
        })

    # 3) every pour needs real fill
    empty = [p for p in b["pours"] if not b["poured"].get(p["id"])]
    if empty:
        blockers.append({
            "rule": "GEO-POUR-001", "title": "铺铜没有填充多边形",
            "count": len(empty), "items": empty,
        })

    # 4) pad net binding must be present for every netted pad
    missing = []
    for c in b["components"]:
        for p in c["pads"]:
            if p["net"] and (c["fp_uuid"], p["num"]) not in b["pad_nets"]:
                missing.append({"ref": c["ref"], "pad": p["num"], "net": p["net"]})
    if missing:
        warnings.append({
            "rule": "GEO-NET-001", "title": "焊盘缺少 PAD_NET 绑定",
            "count": len(missing), "items": missing[:10],
        })

    return {
        "ok": not blockers,
        "path": str(path),
        "stats": {
            "components": len(b["components"]),
            "pads": len(pads),
            "tracks": len(tracks),
            "vias": len(vias),
            "pours": len(b["pours"]),
        },
        "blockers": blockers,
        "warnings": warnings,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="LCEDA .epro2 structural geometry gate")
    ap.add_argument("board")
    ap.add_argument("--json", dest="json_path", default="")
    args = ap.parse_args()
    result = check(Path(args.board))
    if args.json_path:
        Path(args.json_path).parent.mkdir(parents=True, exist_ok=True)
        Path(args.json_path).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"板文件：{result['path']}")
    st = result["stats"]
    print(f"器件 {st['components']} / 焊盘 {st['pads']} / 走线 {st['tracks']} / 过孔 {st['vias']} / 铺铜 {st['pours']}")
    for blk in result["blockers"]:
        print(f"[红灯] {blk['rule']} {blk['title']}（{blk['count']} 处）")
        print(f"       例：{json.dumps(blk['items'][:3], ensure_ascii=False)}")
    for w in result["warnings"]:
        print(f"[黄灯] {w['rule']} {w['title']}（{w['count']} 处）")
    print("结论：" + ("几何连通性通过" if result["ok"] else "存在断路/短路/空铺铜，不允许出板"))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())