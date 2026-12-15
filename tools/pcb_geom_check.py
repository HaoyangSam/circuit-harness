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
CLEARANCE_MM = 0.15   # 间距提醒线：低于它记黄灯（真板上常见 0.15 合规布线）
TOUCH_MM = 0.02       # 低于它视为铜皮贴上了，真短路


def rot(x: float, y: float, deg: float) -> tuple[float, float]:
    if not deg:
        return x, y
    a = math.radians(deg)
    c, s = math.cos(a), math.sin(a)
    return x * c - y * s, x * s + y * c


def pad_abs(comp: dict[str, Any], pad: dict[str, Any], net: str = "") -> dict[str, Any]:
    lx = float(pad.get("centerX") or 0.0)
    ly = float(pad.get("centerY") or 0.0)
    rx, ry = rot(lx, ly, float(comp.get("angle") or 0.0))
    default = pad.get("defaultPad") or {}
    return {
        "ref": str(comp.get("ref") or "?"),
        "num": str(pad.get("num") or ""),
        "cx": float(comp.get("x") or 0.0) + rx,
        "cy": float(comp.get("y") or 0.0) + ry,
        "w": float(default.get("width") or 0.0),
        "h": float(default.get("height") or 0.0),
        "angle": float(comp.get("angle") or 0.0) + float(pad.get("padAngle") or 0.0),
        # 自家写回的文件把网络写进焊盘；真实立创文件的焊盘没有 netName，
        # 网络在 PAD_NET 记录里，由 load() 按 (器件id, 焊盘号) 绑回来。
        "net": str(pad.get("netName") or net),
        "layer": int(pad.get("layerId") or 1),
    }


def point_in_pad(px: float, py: float, pad: dict[str, Any], grow: float = 0.0) -> bool:
    dx, dy = px - pad["cx"], py - pad["cy"]
    lx, ly = rot(dx, dy, -pad["angle"])
    return abs(lx) <= pad["w"] / 2 + grow and abs(ly) <= pad["h"] / 2 + grow


def pour_poly(path: Any) -> list[tuple[float, float]]:
    """铺铜外形：自家文件是 ["R", x, y, w, h, rot, r]，真文件是多段线 token 流。"""
    import pcb_dfm as _dfm  # 复用同一套路径解析，避免两份实现漂移

    if isinstance(path, str):
        try:
            path = json.loads(path)
        except json.JSONDecodeError:
            return []
    if not isinstance(path, list) or not path:
        return []
    first = path[0]
    if isinstance(first, dict):
        return _dfm.path_points(first.get("path") or [])
    if isinstance(first, list) and len(first) >= 7 and first[0] == "R":
        x0, y0, w, h = (float(first[1]), float(first[2]), float(first[3]), float(first[4]))
        return [(x0, y0), (x0 + w, y0), (x0 + w, y0 + h), (x0, y0 + h)]
    return _dfm.path_points(path)


def point_in_poly(px: float, py: float, poly: list[tuple[float, float]]) -> bool:
    if len(poly) < 3:
        return False
    inside = False
    j = len(poly) - 1
    for i in range(len(poly)):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if (yi > py) != (yj > py):
            x_cross = (xj - xi) * (py - yi) / ((yj - yi) or 1e-9) + xi
            if px < x_cross:
                inside = not inside
        j = i
    return inside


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

    # PAD_NET：["PAD_NET", 器件id, 焊盘号, 网络id] + payload.padNet
    pad_net_of: dict[tuple[str, str], str] = {}
    for h, b in pcb["rows"]:
        if h.get("type") != "PAD_NET" or not isinstance(b, dict):
            continue
        try:
            key = json.loads(str(h.get("id") or "[]"))
        except json.JSONDecodeError:
            continue
        if isinstance(key, list) and len(key) >= 3:
            pad_net_of[(str(key[1]), str(key[2]))] = str(b.get("padNet") or "")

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
            "pads": [],
        }
        comp["pads"] = [
            pad_abs(comp, p, pad_net_of.get((uid, str(p.get("num") or "")), ""))
            for p in fps.get(fp_uuid, [])
        ]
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
            pours.append({
                "id": str(h.get("id")),
                "net": str(b.get("netName") or ""),
                "layer": int(b.get("layerId") or 1),
                "poly": pour_poly(b.get("path")),
            })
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
    tracks, vias, pours = b["tracks"], b["vias"], b["pours"]
    blockers: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []

    # 1) 每条走线的两个端点都必须落在铜上（焊盘/过孔/同层别的走线）。
    # 真实立创工程里 LINE.netName 和 PAD_NET.padNet 常常不同名（走线还留着 $1N 自动名），
    # 所以“名字一致”不能当断路判据：端点什么都没碰到才是断路（红灯）；
    # 碰到铜但名字不同，多半是命名差异，也可能是真短路，记黄灯让人确认。
    dangling, net_conflict = [], []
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
            # 走线可以直接结束在铺铜里（GND 最常见），这不算悬空
            in_pour = any(
                p["poly"] and p["layer"] == t["layer"] and point_in_poly(end[0], end[1], p["poly"])
                for p in pours
            )
            if same_pad or same_via or touch or in_pour:
                continue
            if hit_pad or hit_via:
                refs = [p["ref"] + "." + p["num"] for p in hit_pad] + ["via"]
                net_conflict.append({
                    "net": t["net"],
                    "at": [round(end[0], 1), round(end[1], 1)],
                    "copper": refs[:3],
                    "padNet": (hit_pad[0]["net"] if hit_pad else hit_via[0]["net"]),
                })
            else:
                dangling.append({"net": t["net"], "at": [round(end[0], 1), round(end[1], 1)], "reason": "端点悬空"})
    if dangling:
        blockers.append({
            "rule": "GEO-OPEN-001", "title": "走线端点悬空（没碰到任何焊盘/过孔/走线）",
            "count": len(dangling), "items": dangling[:12],
        })
    if net_conflict:
        warnings.append({
            "rule": "GEO-NETWARN-001", "title": "走线端点在铜上，但网络名和焊盘不一致",
            "count": len(net_conflict), "items": net_conflict[:12],
        })

    # 2) 不同网络的铜皮不能挨在一起。
    # 真板按 0.15mm 间距布线是合规的（立创下线 0.127mm），只有“贴上了”才算短路；
    # 0.02~0.15mm 之间记黄灯（板厂蚀刻波动时可能连锡）。
    shorted, tight = [], []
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
                edge = (gap - (a["w"] + c["w"]) / 2) * MIL_MM
                if edge > CLEARANCE_MM:
                    continue
                item = {
                    "a": a["net"], "b": c["net"], "layer": a["layer"],
                    "at": [(round(a["a"][0], 1), round(a["a"][1], 1)), (round(c["b"][0], 1), round(c["b"][1], 1))],
                    "edgeGapMm": round(edge, 3),
                }
                if edge <= TOUCH_MM:
                    shorted.append(item)
                else:
                    tight.append(item)
    if shorted:
        blockers.append({
            "rule": "GEO-SHORT-001", "title": "不同网络铜皮贴上/重叠（真短路）",
            "count": len(shorted), "items": shorted[:10],
        })
    if tight:
        warnings.append({
            "rule": "GEO-CLEAR-001", "title": "不同网络铜皮间距小于 0.15mm（没贴上，但偏紧）",
            "count": len(tight), "items": tight[:10],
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
            if p["net"] and (c["uid"], p["num"]) not in b["pad_nets"]:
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
    ap.add_argument(
        "--audit", action="store_true",
        help="审计外部工程：红灯降级为待确认项，只统计不拦出板（自家出板不要用这个开关）",
    )
    args = ap.parse_args()
    result = check(Path(args.board))
    if args.audit:
        result["audit"] = True
        result["auditFindings"] = result["blockers"] + result["warnings"]
        result["blockers"] = []
        result["ok"] = True
    if args.json_path:
        Path(args.json_path).parent.mkdir(parents=True, exist_ok=True)
        Path(args.json_path).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"板文件：{result['path']}")
    st = result["stats"]
    print(f"器件 {st['components']} / 焊盘 {st['pads']} / 走线 {st['tracks']} / 过孔 {st['vias']} / 铺铜 {st['pours']}")
    if result.get("audit"):
        for f in result["auditFindings"]:
            print(f"[待确认] {f['rule']} {f['title']}（{f['count']} 处）")
            print(f"       例：{json.dumps(f['items'][:3], ensure_ascii=False)}")
        print("结论：审计模式，只列疑点不拦出板；真实工程有大量命名/残段差异，需人工判断")
        return 0
    for blk in result["blockers"]:
        print(f"[红灯] {blk['rule']} {blk['title']}（{blk['count']} 处）")
        print(f"       例：{json.dumps(blk['items'][:3], ensure_ascii=False)}")
    for w in result["warnings"]:
        print(f"[黄灯] {w['rule']} {w['title']}（{w['count']} 处）")
    print("结论：" + ("几何连通性通过" if result["ok"] else "存在断路/短路/空铺铜，不允许出板"))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())