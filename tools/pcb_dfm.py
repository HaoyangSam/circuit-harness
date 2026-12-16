#!/usr/bin/env python3
"""PCB DFM linter for LCEDA .epro2 / .epru files.

This is the first, deliberately small block of the manufacturability gate:
it reads the PCB document, reconstructs pad geometry from FOOTPRINT docs,
and reports only issues that can be proven from the file itself.

It does NOT move tracks or parts yet. It answers one question:
"would sending this board to the fab be a bad idea?"

Exit code: 0 = no blocker, 1 = at least one blocker, 2 = cannot read file.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
import zipfile
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

MIL_MM = 0.0254
RULE_FILE = Path(__file__).with_name("dfm_rules.json")


# ---------------------------------------------------------------------------
# file / document parsing
# ---------------------------------------------------------------------------

def read_epru_text(path: Path) -> str:
    if path.suffix.lower() == ".epru":
        return path.read_text(encoding="utf-8-sig")
    if path.suffix.lower() == ".epro2":
        with zipfile.ZipFile(path) as z:
            names = [n for n in z.namelist() if n.lower().endswith(".epru")]
            if not names:
                raise ValueError(f"{path.name} 里没有 .epru")
            # 真实工程只有一个；有多个时取最大的那个
            names.sort(key=lambda n: z.getinfo(n).file_size, reverse=True)
            return z.read(names[0]).decode("utf-8-sig")
    raise ValueError(f"不支持的扩展名：{path.suffix}")


def parse_docs(text: str) -> list[dict[str, Any]]:
    """Parse the line-oriented DOCHEAD||payload| format.

    Real files can contain empty payloads (``...}|||``); we split on the
    first ``||`` and parse each side independently, which is enough for the
    records we consume here.
    """
    docs: list[dict[str, Any]] = []
    cur: dict[str, Any] | None = None
    for raw in text.splitlines():
        if "||" not in raw:
            continue
        head_s, payload_s = raw.split("||", 1)
        try:
            head = json.loads(head_s)
            payload = json.loads(payload_s.rstrip("|")) if payload_s.strip("|").strip() else None
        except Exception:
            continue
        if head.get("type") == "DOCHEAD":
            cur = {"meta": payload or {}, "rows": []}
            docs.append(cur)
        elif cur is not None:
            cur["rows"].append((head, payload))
    return docs


def doc_type(doc: dict[str, Any]) -> str:
    return str((doc.get("meta") or {}).get("docType") or "")


# ---------------------------------------------------------------------------
# geometry helpers (all internal numbers are mil, output converted to mm)
# ---------------------------------------------------------------------------

def rot(x: float, y: float, deg: float) -> tuple[float, float]:
    a = math.radians(deg or 0)
    return x * math.cos(a) - y * math.sin(a), x * math.sin(a) + y * math.cos(a)


def arc_samples(p0, p1, sweep_deg, steps=8):
    """按起终点 + 圆心角采样圆弧（包围盒用，8 段足够）。"""
    if p0 is None:
        return [p1]
    dx, dy = p1[0] - p0[0], p1[1] - p0[1]
    chord = math.hypot(dx, dy)
    if chord < 1e-9 or abs(sweep_deg) < 1e-6:
        return [p1]
    a = math.radians(sweep_deg)
    s = math.sin(a / 2.0)
    if abs(s) < 1e-9:
        return [p1]
    r = chord / (2 * s)
    # 圆心在弦的中垂线上
    mx, my = (p0[0] + p1[0]) / 2.0, (p0[1] + p1[1]) / 2.0
    h = math.sqrt(max(r * r - (chord / 2) ** 2, 0.0))
    nx, ny = -dy / chord, dx / chord
    sign = 1.0 if sweep_deg > 0 else -1.0
    cx, cy = mx + nx * h * sign, my + ny * h * sign
    a0 = math.atan2(p0[1] - cy, p0[0] - cx)
    pts = []
    for k in range(1, steps + 1):
        t = a0 + a * k / steps
        pts.append((cx + r * math.cos(t), cy + r * math.sin(t)))
    pts[-1] = p1
    return pts


def path_points(path: Any) -> list[tuple[float, float]]:
    """把立创的路径 token 语言展开成点列。

    真实工程里至少四种写法：
      ["R", x, y, w, h, rot, radius]                 矩形（我们自己写回用这种）
      [x0, y0, "L", x1, y1, x2, y2, ...]             折线，多个点连写
      [x0, y0, "ARC", sweep, x1, y1, "L", ...]       圆弧
      ["CIRCLE", cx, cy, r]                          整圆（定位孔/圆屏板）
    之前只按“数字两两配对”读，遇到 "ARC"/"L" 会错位，甚至 float('L') 直接崩掉。
    """
    if not isinstance(path, list) or not path:
        return []
    out: list[tuple[float, float]] = []
    last: tuple[float, float] | None = None
    mode: str | None = None
    i = 0
    n = len(path)

    def num(idx: int) -> float:
        v = path[idx]
        if isinstance(v, (int, float)):
            return float(v)
        return float(str(v))

    while i < n:
        tok = path[i]
        if isinstance(tok, str):
            mode = tok.upper()
            i += 1
            if mode == "R" and i + 3 < n:
                x, y, w, h = num(i), num(i + 1), num(i + 2), num(i + 3)
                out.extend([(x, y), (x + w, y), (x + w, y + h), (x, y + h)])
                i += 4
                mode = "L"
            elif mode == "CIRCLE" and i + 2 < n:
                cx, cy, r = num(i), num(i + 1), num(i + 2)
                for k in range(12):
                    t = 2 * math.pi * k / 12
                    out.append((cx + r * math.cos(t), cy + r * math.sin(t)))
                i += 3
                mode = "L"
            continue
        if mode in (None, "L") and i + 1 < n:
            pt = (num(i), num(i + 1))
            out.append(pt)
            last = pt
            mode = "L"
            i += 2
        elif mode == "ARC" and i + 2 < n:
            sweep, x, y = num(i), num(i + 1), num(i + 2)
            pt = (x, y)
            out.extend(arc_samples(last, pt, sweep))
            last = pt
            i += 3
        else:
            i += 1
    return out


def poly_from_path(path: Any) -> list[tuple[float, float]]:
    """POUR / POURED 的 path 字段 → 点列（mil）。

    兼容：外层多套一层（自家写回 `[[x0,y0,"L",...]]`）、平铺 token 流、
    矩形 `["R", x, y, w, h, rot, r]`（立创把 x,y 当左上角，y 往下画）。
    """
    if isinstance(path, str):
        try:
            path = json.loads(path)
        except json.JSONDecodeError:
            return []
    if not isinstance(path, list) or not path:
        return []
    first = path[0]
    if isinstance(first, dict):
        return path_points(first.get("path") or [])
    if isinstance(first, str):
        return path_points(path)
    if isinstance(first, list):
        if len(first) >= 5 and first[0] == "R":
            x, y, w, h = float(first[1]), float(first[2]), float(first[3]), float(first[4])
            return [(x, y), (x + w, y), (x + w, y - h), (x, y - h)]
        pts = path_points(first)
        if pts:
            return pts
        return [(float(p[0]), float(p[1])) for p in path if isinstance(p, list) and len(p) >= 2]
    return path_points(path)


def seg_rect_dist(box: tuple[float, float, float, float], a: tuple[float, float], b: tuple[float, float]) -> float:
    """线段到轴对齐矩形 (x,y,w,h) 的距离（相交为 0）。"""
    x, y, w, h = box
    c = [(x, y), (x + w, y), (x + w, y + h), (x, y + h)]
    for i in range(4):
        if seg_dist(a, b, c[i], c[(i + 1) % 4]) <= 1e-9:
            return 0.0
    if x <= a[0] <= x + w and y <= a[1] <= y + h:
        return 0.0
    return min(
        min(point_seg_dist(p, a, b) for p in c),
        min(point_seg_dist(a, c[i], c[(i + 1) % 4]) for i in range(4)),
    )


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


def poly_hits_rect(poly: list[tuple[float, float]], box: tuple[float, float, float, float]) -> bool:
    """多边形和矩形有没有重叠（顶点在矩形里 / 矩形角在多边形里 / 边相交）。"""
    if len(poly) < 3:
        return False
    x, y, w, h = box
    for px, py in poly:
        if x <= px <= x + w and y <= py <= y + h:
            return True
    c = [(x, y), (x + w, y), (x + w, y + h), (x, y + h)]
    if any(point_in_poly(cx, cy, poly) for cx, cy in c):
        return True
    for i in range(len(poly)):
        a, b = poly[i], poly[(i + 1) % len(poly)]
        for k in range(4):
            if seg_dist(a, b, c[k], c[(k + 1) % 4]) <= 1e-9:
                return True
    return False


def rect_hit(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> bool:
    # boxes are x, y, w, h
    return not (
        a[0] + a[2] <= b[0]
        or b[0] + b[2] <= a[0]
        or a[1] + a[3] <= b[1]
        or b[1] + b[3] <= a[1]
    )


def rect_gap(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> float:
    ax0, ay0, aw, ah = a
    bx0, by0, bw, bh = b
    dx = max(0.0, ax0 - (bx0 + bw), bx0 - (ax0 + aw))
    dy = max(0.0, ay0 - (by0 + bh), by0 - (ay0 + ah))
    return max(dx, dy)


def point_seg_dist(p: tuple[float, float], a: tuple[float, float], b: tuple[float, float]) -> float:
    px, py = p
    ax, ay = a
    bx, by = b
    dx, dy = bx - ax, by - ay
    if dx == 0 and dy == 0:
        return math.hypot(px - ax, py - ay)
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def seg_dist(a: tuple[float, float], b: tuple[float, float], c: tuple[float, float], d: tuple[float, float]) -> float:
    # endpoint-to-segment is enough for our clearance warning; exact
    # intersection is handled by returning 0 when orientations cross.
    def orient(p, q, r):
        return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])

    o1, o2 = orient(a, b, c), orient(a, b, d)
    o3, o4 = orient(c, d, a), orient(c, d, b)
    if o1 * o2 < 0 and o3 * o4 < 0:
        return 0.0
    return min(
        point_seg_dist(a, c, d),
        point_seg_dist(b, c, d),
        point_seg_dist(c, a, b),
        point_seg_dist(d, a, b),
    )


# ---------------------------------------------------------------------------
# board model
# ---------------------------------------------------------------------------

@dataclass
class Pad:
    ref: str
    number: str
    box: tuple[float, float, float, float]  # x, y, w, h in mil
    layer: int
    net: str = ""  # 来自 PAD_NET 记录（真实工程）：["PAD_NET", compId, padNum, netId] + padNet


@dataclass
class Component:
    ref: str
    uid: str
    x: float
    y: float
    angle: float
    layer: int
    pads: list[Pad] = field(default_factory=list)
    fp_uuid: str = ""
    search_text: str = ""

    @property
    def box(self) -> tuple[float, float, float, float]:
        if not self.pads:
            return (self.x, self.y, 0.0, 0.0)
        x0 = min(p.box[0] for p in self.pads)
        y0 = min(p.box[1] for p in self.pads)
        x1 = max(p.box[0] + p.box[2] for p in self.pads)
        y1 = max(p.box[1] + p.box[3] for p in self.pads)
        return (x0, y0, x1 - x0, y1 - y0)


@dataclass
class Track:
    net: str
    layer: int
    a: tuple[float, float]
    b: tuple[float, float]
    width: float


@dataclass
class Via:
    net: str
    x: float
    y: float
    diameter: float
    hole: float


@dataclass
class Pour:
    net: str
    layer: int
    # POURED 里真正灌出来的铜块（mil）：天线净空这类检查必须看实际填充，
    # 不能看 POUR 外形（外形是整个矩形，挖空了也看不出来）
    fills: list[list[tuple[float, float]]] = field(default_factory=list)


@dataclass
class Silk:
    ref: str
    text: str
    box: tuple[float, float, float, float]
    angle: float


@dataclass
class Board:
    path: Path
    width: float
    height: float
    corner_radius: float
    pads: list[Pad]
    components: list[Component]
    tracks: list[Track]
    vias: list[Via]
    pours: list[Pour]
    poured_count: int
    silks: list[Silk]
    mounting_count: int
    layers: dict[int, str]
    layer_content: set[int] = field(default_factory=set)
    # 只有板框写成 ["R", x, y, w, h, rot, r] 时才知道圆角半径；
    # 真实立创工程的板框是多段线，圆角是算在路径里的，别假装知道。
    corner_known: bool = False

    @property
    def board_area_mm2(self) -> float:
        return (self.width * MIL_MM) * (self.height * MIL_MM)


def build_board(path: Path) -> Board:
    docs = parse_docs(read_epru_text(path))
    pcb = next((d for d in docs if doc_type(d) == "PCB"), None)
    if not pcb:
        raise ValueError("没有 PCB 文档（这份工程只有原理图/空板壳）")

    rows = pcb["rows"]
    by_type: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for h, b in rows:
        if isinstance(b, dict):
            by_type[str(h.get("type"))].append(b)

    # 焊盘网络：真实工程把绑定关系放在 PAD_NET 记录里，
    # 行头 id 是 ["PAD_NET", 器件id, 焊盘号, 网络id]，payload 直接给 padNet 名字。
    pad_nets: dict[tuple[str, str], str] = {}
    for h, b in rows:
        if str(h.get("type")) != "PAD_NET" or not isinstance(b, dict):
            continue
        try:
            key = json.loads(str(h.get("id") or "[]"))
        except json.JSONDecodeError:
            continue
        if isinstance(key, list) and len(key) >= 3:
            pad_nets[(str(key[1]), str(key[2]))] = str(b.get("padNet") or "")

    # FOOTPRINT docs: pads and silk polygons
    footprints: dict[str, dict[str, Any]] = {}
    for d in docs:
        if doc_type(d) != "FOOTPRINT":
            continue
        uid = str((d.get("meta") or {}).get("uuid") or "")
        pads, polys = [], []
        origin = (0.0, 0.0)
        for h, b in d["rows"]:
            if not isinstance(b, dict):
                continue
            if h.get("type") == "PAD":
                pads.append(b)
            elif h.get("type") == "POLY":
                polys.append(b)
            elif h.get("type") == "CANVAS":
                # 封装里的焊盘坐标是相对“画布原点”的，而器件位置对的是画布原点，
                # 不是焊盘坐标原点。忽略它会整体错半个焊盘间距（0402 就是 0.5mm），
                # 走线看起来全都没接到焊盘上。单位是 mil（与 PAD 一致）。
                origin = (float(b.get("originX") or 0), float(b.get("originY") or 0))
        footprints[uid] = {"pads": pads, "polys": polys, "meta": d.get("meta") or {},
                           "origin": origin}

    attrs = by_type["ATTR"]
    by_parent: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for a in attrs:
        by_parent[str(a.get("parentId") or "")].append(a)

    layers: dict[int, str] = {}
    for layer in by_type["LAYER"]:
        # 真实工程的 LAYER 记录把 id 放在行头、payload 里只有 layerType/layerName，
        # 所以不能按 payload["layerId"] 建表，按出现顺序编号即可（只用来数铜层）
        try:
            layers[len(layers) + 1] = str(layer.get("layerType") or "")
        except Exception:
            pass

    comps: list[Component] = []
    # COMPONENT 的 id 在记录头里，payload 里没有；不能只用 by_type 的 payload。
    for h, c in rows:
        if h.get("type") != "COMPONENT" or not isinstance(c, dict):
            continue
        uid = str(h.get("id") or "")
        my_attrs = by_parent.get(uid, [])
        ref = next((str(a.get("value")) for a in my_attrs if a.get("key") == "Designator"), "?")
        fp_uuid = next((str(a.get("value")) for a in my_attrs if a.get("key") == "Footprint"), "")
        fp = footprints.get(fp_uuid, {"pads": [], "polys": [], "meta": {}})
        cx, cy, angle = float(c.get("x") or 0), float(c.get("y") or 0), float(c.get("angle") or 0)
        layer = int(c.get("layerId") or 1)
        comp = Component(
            ref=ref,
            uid=uid,
            x=cx,
            y=cy,
            angle=angle,
            layer=layer,
            fp_uuid=fp_uuid,
            search_text=json.dumps(c, ensure_ascii=False) + " " + json.dumps(my_attrs, ensure_ascii=False) + " " + json.dumps(fp.get("meta") or {}, ensure_ascii=False),
        )
        for p in fp.get("pads", []):
            default = p.get("defaultPad") or {}
            w, h = float(default.get("width") or 0), float(default.get("height") or 0)
            if w <= 0 or h <= 0:
                continue
            ox, oy = fp.get("origin") or (0.0, 0.0)
            rx, ry = rot(float(p.get("centerX") or 0) - ox,
                         float(p.get("centerY") or 0) - oy, angle)
            # axis-aligned bbox; 90/270 deg swap the extents
            if abs(angle) % 180 == 90:
                w, h = h, w
            box = (cx + rx - w / 2, cy + ry - h / 2, w, h)
            num = str(p.get("num") or "")
            comp.pads.append(Pad(
                ref=ref,
                number=num,
                box=box,
                layer=int(p.get("layerId") or layer),
                net=pad_nets.get((uid, num), ""),
            ))
        comps.append(comp)

    pads = [p for c in comps for p in c.pads]

    tracks = [
        Track(
            net=str(t.get("netName") or ""),
            layer=int(t.get("layerId") or 1),
            a=(float(t.get("startX") or 0), float(t.get("startY") or 0)),
            b=(float(t.get("endX") or 0), float(t.get("endY") or 0)),
            width=float(t.get("width") or 0),
        )
        for t in by_type["LINE"]
    ]
    vias = [
        Via(
            net=str(v.get("netName") or ""),
            x=float(v.get("centerX") or 0),
            y=float(v.get("centerY") or 0),
            diameter=float(v.get("viaDiameter") or 0),
            hole=float(v.get("holeDiameter") or 0),
        )
        for v in by_type["VIA"]
    ]
    # POURED.pourFill 才是真正灌出来的铜块，单位是 10mil（×10 变回 mil），按铺铜 id 挂回去
    pour_fills: dict[str, list[list[tuple[float, float]]]] = {}
    for h, b in rows:
        if h.get("type") != "POURED" or not isinstance(b, dict):
            continue
        try:
            key = str(json.loads(str(h.get("id") or "[]"))[1])
        except Exception:
            key = str(h.get("id"))
        for f in (b.get("pourFill") or []):
            pts = poly_from_path((f or {}).get("path"))
            if len(pts) >= 3:
                pour_fills.setdefault(key, []).append([(x * 10.0, y * 10.0) for x, y in pts])
    pours = [
        Pour(
            net=str(p.get("netName") or ""),
            layer=int(p.get("layerId") or 0),
            fills=pour_fills.get(str(p.get("id")), []),
        )
        for p in by_type["POUR"]
    ]

    # board outline
    # 自家写回的文件带 polyType=BOARD_OUTLINE；真实立创工程多半只是“板框层(11)上的
    # 普通多段线”，而且可能有好几段（挖孔、拼板）。这里取并集包围盒，
    # 只要能把板子量出来就行。
    polys = by_type["POLY"]
    outlines = [p for p in polys if str(p.get("polyType") or "").upper() == "BOARD_OUTLINE"]
    if not outlines:
        outlines = [p for p in polys if p.get("layerId") == 11]
    if not outlines:
        raise ValueError("找不到板框（既没有 BOARD_OUTLINE，也没有板框层 11 上的多段线）")
    pts_all: list[tuple[float, float]] = []
    radius = 0.0
    rect_outline = True
    for outline in outlines:
        op = outline.get("path") or []
        if isinstance(op, list) and len(op) >= 7 and op[0] == "R":
            x0, y0, w, h = (float(op[1]), float(op[2]), float(op[3]), float(op[4]))
            pts_all.extend([(x0, y0), (x0 + w, y0), (x0 + w, y0 + h), (x0, y0 + h)])
            radius = max(radius, float(op[5] or 0), float(op[6] or 0))
        else:
            rect_outline = False
            pts_all.extend(path_points(op))
    if not pts_all:
        raise ValueError("板框多段线没有可读坐标")
    xs, ys = [p[0] for p in pts_all], [p[1] for p in pts_all]
    width, height = max(xs) - min(xs), max(ys) - min(ys)

    # visible designators only; hidden refs do not print, so they cannot clip
    silks: list[Silk] = []
    for a in attrs:
        if a.get("key") != "Designator" or not a.get("valueVisible"):
            continue
        if a.get("x") is None or a.get("y") is None:
            continue
        text = str(a.get("value") or "")
        fs = float(a.get("fontSize") or 45)
        # Conservative Lceda-style metrics: ~0.62 glyph advance, 1.15 cap height.
        tw, th = len(text) * fs * 0.62, fs * 1.15
        x, y = float(a.get("x")), float(a.get("y"))
        angle = float(a.get("angle") or 0) % 180
        # ATTR 的 x/y 是 LEFT_BOTTOM：文字从锚点往上长（本文件 y 取反，所以是
        # 从 y 往更小处延伸）。之前写成 y - th，把整块文字算到了锚点下方，
        # 于是每个位号都被判成压在自己的焊盘上，收尾阶段就把它们全隐藏了。
        if abs(angle - 90) < 1:
            box = (x - th, y, th, tw)
        else:
            box = (x, y, tw, th)
        silks.append(Silk(ref=text, text=text, box=box, angle=angle))

    # Mounting holes can be HOLE records or a component named M2/M3/screw.
    mounting_count = len(by_type["HOLE"])
    for c in comps:
        if re.search(r"\bMH\d+\b|MountingHole|M[23]\s*(螺丝|螺柱|screw|standoff)|螺丝|螺柱", c.search_text, re.I):
            mounting_count += 1

    # Which layers actually carry content? Count PCB records plus the
    # footprint-local polygons/pads, otherwise a footprint-only top silk
    # looks "empty" just because the designator is hidden.
    layer_content: set[int] = set()
    layer_content |= {t.layer for t in tracks}
    layer_content |= {p.layer for p in pours}
    layer_content |= {p.layer for p in pads}
    for fp in footprints.values():
        for p in fp.get("pads", []):
            try:
                layer_content.add(int(p.get("layerId") or 0))
            except Exception:
                pass
        for poly in fp.get("polys", []):
            try:
                layer_content.add(int(poly.get("layerId") or 0))
            except Exception:
                pass
    for a in attrs:
        if a.get("valueVisible") and a.get("layerId") is not None:
            try:
                layer_content.add(int(a.get("layerId")))
            except Exception:
                pass

    return Board(
        path=path,
        width=width,
        height=height,
        corner_radius=radius,
        pads=pads,
        components=comps,
        tracks=tracks,
        vias=vias,
        pours=pours,
        poured_count=len(by_type["POURED"]),
        silks=silks,
        mounting_count=mounting_count,
        layers=layers,
        layer_content=layer_content,
        corner_known=rect_outline and bool(pts_all),
    )


# ---------------------------------------------------------------------------
# rules
# ---------------------------------------------------------------------------

def is_gnd(net: str) -> bool:
    n = (net or "").strip().upper()
    return n in {"GND", "AGND", "DGND", "PGND", "VSS", "VSSA", "GNDA"} or n.startswith("GND_") or n.endswith("_GND")


def is_power(net: str) -> bool:
    n = (net or "").strip().upper()
    return bool(re.match(r"^(\+?3V3|\+?5V|VCC|VDD|VBAT|VBUS|VIN|VSYS|VOUT|AVDD|DVDD|PVDD)\b", n))


def is_osc(net: str) -> bool:
    n = (net or "").upper()
    return bool(re.search(r"(^|_)(OSC|XTAL|CRYSTAL)", n)) or "OSC" in n or "XTAL" in n


def build_finding(meta: dict[str, Any], message: str, refs: list[str] | None = None, details: Any = None, severity: str | None = None) -> dict[str, Any]:
    return {
        "rule": meta["id"],
        "severity": severity or meta.get("severity", "warning"),
        "title": meta.get("title", meta["id"]),
        "message": message,
        "refs": sorted(set(refs or [])),
        "details": details,
        "fixable": bool(meta.get("fixable", False)),
        "fix": meta.get("fix", ""),
    }


def run_rules(board: Board, rule_meta: dict[str, dict[str, Any]],
              keepouts: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    findings: list[dict[str, Any]] = []
    all_nets = {p.net for p in board.tracks} | {p.net for p in board.pours}
    gnd_nets = {n for n in all_nets if is_gnd(n)}
    gnd_pours = [p for p in board.pours if is_gnd(p.net)]
    gnd_tracks = [t for t in board.tracks if is_gnd(t.net)]

    # GND-001: no GND pour at all
    if gnd_nets and not gnd_pours:
        findings.append(build_finding(
            rule_meta["DFM-GND-001"],
            f"有 {len(gnd_nets)} 个地网络，但没有任何 GND 铺铜；地只靠走线连接。",
            details={"gndNets": sorted(gnd_nets), "gndTrackSegments": len(gnd_tracks)},
        ))
    if gnd_pours and board.poured_count == 0:
        findings.append(build_finding(
            rule_meta["DFM-GND-001"],
            "有 POUR 记录，但没有 POURED 填充记录；铺铜可能没有真正灌铜。",
            details={"pourCount": len(gnd_pours)},
        ))

    # GND-002: all ground traces are thin and there is no pour
    if gnd_nets and not gnd_pours and gnd_tracks:
        widths = [t.width for t in gnd_tracks if t.width > 0]
        if widths and max(widths) < 12.0:
            findings.append(build_finding(
                rule_meta["DFM-GND-002"],
                f"{len(gnd_tracks)} 段 GND 走线全部细于 12mil（最宽 {max(widths):.2f}mil，约 {max(widths) * MIL_MM:.2f}mm）。",
                details={"segments": len(gnd_tracks), "maxWidthMil": round(max(widths), 2)},
            ))

    # VIA-001: via center inside a pad.
    # 13 块真实量产板里有 6 块把 0.45~0.61mm 的过孔打在 0402 焊盘、连接器地焊盘上，
    # 一样能批量生产（代价是要塞孔 / 加大钢网开窗）。所以“盘中孔”本身不能当红灯，
    # 否则通用工具会否掉市面上很大一部分板子。
    # 这里只报 warning，并把情况分清楚：
    #   thermal    —— 大焊盘/地焊盘里的散热孔
    #   filled     —— 过孔几乎盖满焊盘（等同过孔穿焊盘）
    #   via_in_pad —— 典型盘中孔（焊盘留了边，会吸锡）
    #   drilled    —— 连钻孔都比焊盘最小边还宽，只剩过孔自己的环在连
    #   cross_net  —— 过孔网络和焊盘网络不一致；真短路，但也可能是焊盘网络读错，
    #                 所以要求人工确认而不是直接拦死（PAD_NET 绑定尚未在立创实机上验过）
    VIA_MARGIN_MM = 0.1
    via_hits = []
    for v in board.vias:
        for p in board.pads:
            if p.box[0] <= v.x <= p.box[0] + p.box[2] and p.box[1] <= v.y <= p.box[1] + p.box[3]:
                pw, ph = p.box[2] * MIL_MM, p.box[3] * MIL_MM
                area = pw * ph
                dia = v.diameter * MIL_MM
                drill = v.hole * MIL_MM
                thermal_like = (
                    (is_gnd(v.net) and min(pw, ph) >= 0.5 and area >= 0.8)
                    or (area >= 1.5 and min(pw, ph) >= 0.8)
                )
                covered = dia > 0 and min(pw, ph) - dia < VIA_MARGIN_MM
                drilled = drill > 0 and drill >= min(pw, ph)
                cross = bool(p.net and v.net and p.net != v.net)
                if cross:
                    kind = "cross_net"
                elif thermal_like:
                    kind = "thermal"
                elif drilled:
                    kind = "drilled"
                elif covered:
                    kind = "filled"
                else:
                    kind = "via_in_pad"
                via_hits.append({
                    "via": [round(v.x, 2), round(v.y, 2)],
                    "ref": p.ref,
                    "pad": p.number,
                    "net": v.net,
                    "padNet": p.net,
                    "padMm": [round(pw, 2), round(ph, 2)],
                    "viaMm": round(dia, 2),
                    "drillMm": round(drill, 2),
                    "kind": kind,
                })
                break
    if via_hits:
        kinds = Counter(x["kind"] for x in via_hits)
        parts = [f"{label} {kinds.get(key, 0)}" for key, label in (
            ("thermal", "散热孔"),
            ("filled", "盖满焊盘"),
            ("via_in_pad", "盘中孔"),
            ("drilled", "钻穿焊盘"),
            ("cross_net", "网络不一致"),
        ) if kinds.get(key)]
        findings.append(build_finding(
            rule_meta["DFM-VIA-001"],
            (
                f"{len(via_hits)} 个过孔落在焊盘内（{' / '.join(parts)}）；"
                "量产板常见，但要按塞孔或加大钢网开窗处理，否则回流焊会吸锡、虚焊。"
                "其中“网络不一致”若属实就是短路，必须人工确认。"
            ),
            refs=sorted({x["ref"] for x in via_hits}),
            details=via_hits[:20],
            severity="warning",
        ))

    # SILK-001: visible designator intersects any pad
    silk_hits = []
    for s in board.silks:
        hit_pads = [p for p in board.pads if rect_hit(s.box, p.box)]
        if hit_pads:
            silk_hits.append({
                "ref": s.ref,
                "pads": [{"ref": p.ref, "pad": p.number} for p in hit_pads[:8]],
            })
    if silk_hits:
        findings.append(build_finding(
            rule_meta["DFM-SILK-001"],
            f"{len(silk_hits)}/{len(board.silks)} 个可见位号与焊盘相交；板厂会削掉焊盘上的字。",
            refs=[x["ref"] for x in silk_hits],
            details=silk_hits,
        ))

    # SILK-002: designator vs designator
    silk_pairs = []
    for i in range(len(board.silks)):
        for j in range(i + 1, len(board.silks)):
            if rect_hit(board.silks[i].box, board.silks[j].box):
                silk_pairs.append([board.silks[i].ref, board.silks[j].ref])
    if silk_pairs:
        findings.append(build_finding(
            rule_meta["DFM-SILK-002"],
            f"{len(silk_pairs)} 对位号互相重叠。",
            refs=[x for pair in silk_pairs for x in pair],
            details=silk_pairs[:30],
        ))

    # CONN-001: connector pad gap
    connectors = [c for c in board.components if re.match(r"^(J|PJ|CN)\d+", c.ref, re.I) and len(c.pads) >= 2]
    conn_pairs = []
    for i in range(len(connectors)):
        for j in range(i + 1, len(connectors)):
            a, b = connectors[i], connectors[j]
            gap = min(rect_gap(pa.box, pb.box) for pa in a.pads for pb in b.pads)
            if gap < 1.0 / MIL_MM:  # 1.0 mm
                conn_pairs.append({"a": a.ref, "b": b.ref, "gapMm": round(gap * MIL_MM, 2)})
    if conn_pairs:
        conn_pairs.sort(key=lambda x: x["gapMm"])
        findings.append(build_finding(
            rule_meta["DFM-CONN-001"],
            f"{len(conn_pairs)} 对连接器焊盘净距小于 1.0mm。",
            refs=[x for p in conn_pairs for x in (p["a"], p["b"])],
            details=conn_pairs,
        ))

    # OSC-001: total length of oscillator nets
    # 判据分两档：8MHz 这类晶振，单条网络 10~20mm 只是“不理想”，能起振；
    # 真正会打废的是“晶振被甩到 MCU 两三厘米外”。所以 >20mm 才算红灯，
    # 10~20mm 记黄灯（提示可以更近，但不拦出板）。
    osc_nets = sorted({t.net for t in board.tracks if is_osc(t.net)})
    osc_lengths = []
    for net in osc_nets:
        total = sum(math.hypot(t.b[0] - t.a[0], t.b[1] - t.a[1]) for t in board.tracks if t.net == net) * MIL_MM
        osc_lengths.append({"net": net, "lengthMm": round(total, 2)})
    too_long = [x for x in osc_lengths if x["lengthMm"] > 20.0]
    if too_long:
        findings.append(build_finding(
            rule_meta["DFM-OSC-001"],
            f"{len(too_long)} 个晶振网络走线超过 20mm（最长 {max(x['lengthMm'] for x in too_long):.2f}mm）。",
            details=too_long,
        ))

    # OSC-002: long oscillator nets too close to each other.
    # Short parallel escape traces at 0.1mm are common and usually acceptable;
    # the dangerous combination is "long + close", which couples into the
    # oscillator and can stop oscillation.
    long_osc_nets = {x["net"] for x in osc_lengths if x["lengthMm"] > 10.0}
    osc_tracks = [t for t in board.tracks if is_osc(t.net)]
    osc_pairs = []
    for i in range(len(osc_tracks)):
        for j in range(i + 1, len(osc_tracks)):
            a, b = osc_tracks[i], osc_tracks[j]
            if a.net == b.net or a.layer != b.layer:
                continue
            if a.net not in long_osc_nets and b.net not in long_osc_nets:
                continue
            d = seg_dist(a.a, a.b, b.a, b.b)
            gap = (d - (a.width + b.width) / 2) * MIL_MM
            if gap < 0.2:
                osc_pairs.append({"a": a.net, "b": b.net, "gapMm": round(gap, 3)})
    if osc_pairs:
        osc_pairs.sort(key=lambda x: x["gapMm"])
        findings.append(build_finding(
            rule_meta["DFM-OSC-002"],
            f"{len(osc_pairs)} 对长晶振走线间距小于 0.2mm（最小 {osc_pairs[0]['gapMm']:.3f}mm）。",
            details=osc_pairs[:30],
        ))

    # EDGE-001: corner radius
    # 真实工程的板框是多段线，圆角画在路径里，读不到“半径”这个数；读不到就不判，
    # 免得把每块真实板都说成尖角。只有自家写回（["R", ...]）才真的知道。
    if board.corner_known and board.corner_radius * MIL_MM < 0.5 - 1e-6:
        findings.append(build_finding(
            rule_meta["DFM-EDGE-001"],
            f"板框圆角半径 {board.corner_radius * MIL_MM:.2f}mm，小于 0.5mm；四角是尖角。",
            details={"cornerRadiusMm": round(board.corner_radius * MIL_MM, 2)},
        ))

    # MH-001: mounting holes
    if board.mounting_count == 0:
        findings.append(build_finding(
            rule_meta["DFM-MH-001"],
            "没有检测到安装孔/螺丝柱；外壳或测试台无法固定。",
            details={"mountingCount": 0},
        ))
    elif board.mounting_count < 4:
        findings.append(build_finding(
            rule_meta["DFM-MH-001"],
            f"只检测到 {board.mounting_count} 个安装孔/螺丝柱，四角固定通常需要 4 个。",
            details={"mountingCount": board.mounting_count},
        ))

    # TRACK-001: sharp/right corners at same-net same-layer nodes
    def count_corners() -> tuple[int, int]:
        nodes: dict[tuple[float, float], list[int]] = {}
        def key(x: float, y: float) -> tuple[float, float]:
            for k in nodes:
                if abs(k[0] - x) < 0.02 and abs(k[1] - y) < 0.02:
                    return k
            nodes[(x, y)] = []
            return (x, y)
        for idx, t in enumerate(board.tracks):
            key(*t.a); key(*t.b)
        for idx, t in enumerate(board.tracks):
            for p in (t.a, t.b):
                nodes[key(*p)].append(idx)
        sharp = right = 0
        for node, ids in nodes.items():
            # 只统计“干净的拐角”：正好两段在此相接。三分支（T 型/十字）是分流点，
            # 任意两段之间都能凑出 90°，那不是拐角，统计进去只会统计出一堆假问题。
            if len(ids) != 2:
                continue
            for ii in range(len(ids)):
                for jj in range(ii + 1, len(ids)):
                    i, j = ids[ii], ids[jj]
                    if i == j:
                        continue
                    a, b = board.tracks[i], board.tracks[j]
                    if a.net != b.net or a.layer != b.layer:
                        continue
                    def vec(t: Track):
                        for p, q in ((t.a, t.b), (t.b, t.a)):
                            if abs(p[0] - node[0]) < 0.05 and abs(p[1] - node[1]) < 0.05:
                                return q[0] - p[0], q[1] - p[1]
                        return None
                    va, vb = vec(a), vec(b)
                    if not va or not vb:
                        continue
                    na, nb = math.hypot(*va), math.hypot(*vb)
                    # 短于 1mm 的腿切不出有意义的斜边，这种小折角不算问题（坐标是 mil）
                    if na < 39.37 or nb < 39.37:
                        continue
                    ang = math.degrees(math.acos(max(-1.0, min(1.0, (va[0] * vb[0] + va[1] * vb[1]) / (na * nb)))))
                    if ang < 80:
                        sharp += 1
                    elif ang < 100:
                        right += 1
        return sharp, right

    sharp, right = count_corners()
    if sharp or right:
        findings.append(build_finding(
            rule_meta["DFM-TRACK-001"],
            f"按同网络同层、双段相接的拐角统计：锐角 {sharp} 处、直角 {right} 处。",
            details={"sharp": sharp, "right": right},
        ))

    # PWR-001: power net width
    # 只看“跑得远”的那部分：进入 0.5mm 间距 QFP 焊盘时，0.32mm 的线必须缩到
    # 0.24mm 才塞得进焊盘之间的空隙，人手画也一样。这类缩颈一般只有一两毫米（进 0.5mm 间距焊盘时必经），
    # 拿去当“电源线太细”的红灯只会逼人把线挤出短路。所以统计时忽略 <1.5mm 的短段，
    # 但仍然把整体最细值一起报出来，方便核对。
    NECK_MM = 3.0
    power_nets = sorted({t.net for t in board.tracks if is_power(t.net)})
    thin_power = []
    for net in power_nets:
        segs = [t for t in board.tracks if t.net == net and t.width > 0]
        widths = [t.width for t in segs]
        bulk = [
            t.width for t in segs
            if math.hypot(t.b[0] - t.a[0], t.b[1] - t.a[1]) * MIL_MM >= NECK_MM
        ]
        if not widths:
            continue
        if bulk and min(bulk) < 12:
            thin_power.append({
                "net": net,
                "minWidthMil": round(min(bulk), 2),
                "overallMinMil": round(min(widths), 2),
                "segments": len(widths),
            })
    if thin_power:
        findings.append(build_finding(
            rule_meta["DFM-PWR-001"],
            f"{len(thin_power)} 个电源网络的主干走线细于 12mil（≥{NECK_MM}mm 的线段）。",
            details=thin_power,
        ))

    # LAYER-001: named but empty manufacturing layers.
    # Only judge layers that must carry data for the actual assembly:
    #  - top silk always (designators / outlines);
    #  - bottom silk only when there is at least one bottom-side part;
    # Mechanical / hole / drill-drawing / pin-solder / pin-floating are
    # viewer or CAM-derived layers; an empty record set there is normal and
    # must not make a good board look broken.
    has_bottom = any(c.layer == 2 for c in board.components)
    expected = {3: "TOP_SILK"}
    if has_bottom:
        expected[4] = "BOT_SILK"
    missing = [name for lid, name in expected.items() if lid not in board.layer_content]
    if missing:
        findings.append(build_finding(
            rule_meta["DFM-LAYER-001"],
            f"{len(missing)} 个必用层没有实际图元：{', '.join(missing)}。",
            details={"missing": missing},
        ))

    # DENSITY-001: parts occupy a small fraction of the board
    if board.components and board.board_area_mm2 > 100:
        xs = [c.x for c in board.components]
        ys = [c.y for c in board.components]
        span = (max(xs) - min(xs)) * MIL_MM, (max(ys) - min(ys)) * MIL_MM
        ratio = (span[0] * span[1]) / board.board_area_mm2
        if ratio < 0.45:
            findings.append(build_finding(
                rule_meta["DFM-DENSITY-001"],
                f"器件原点只占板面积的 {ratio * 100:.0f}%（约 {span[0]:.1f}×{span[1]:.1f}mm）；空白偏大，走线容易绕远。",
                details={"spanMm": [round(span[0], 1), round(span[1], 1)], "ratio": round(ratio, 3)},
            ))

    # ANT-001: 天线净空区（board-ir.json 的 keepouts，单位 mm、y 向下）
    # 换算到 epro2 坐标：x_mil = x/0.0254，y 取负，矩形取 (x, −(y+h), w, h)。
    if keepouts:
        MIL = MIL_MM
        ant_findings = []
        for k in keepouts:
            try:
                box = (
                    float(k["x"]) / MIL,
                    -(float(k["y"]) + float(k["height"])) / MIL,
                    float(k["width"]) / MIL,
                    float(k["height"]) / MIL,
                )
            except Exception:
                continue
            if box[2] <= 0 or box[3] <= 0:
                continue
            owner = str(k.get("owner") or "")
            kind = str(k.get("kind") or "keepout")
            pads_hit: list[str] = []
            tracks_hit: list[str] = []
            vias_hit: list[str] = []
            pours_hit: list[str] = []
            # 焊盘：模组自己的焊盘紧贴禁布区边界，不算
            for c in board.components:
                if c.ref == owner:
                    continue
                for p in c.pads:
                    if rect_hit(box, p.box):
                        pads_hit.append("%s.%s" % (c.ref, p.number))
            # 走线：铜体按半宽算（宽 0.12mm 的线贴边也算侵入）
            for t in board.tracks:
                if seg_rect_dist(box, t.a, t.b) < t.width / 2.0 - 1e-6:
                    tracks_hit.append(t.net or "?")
            for v in board.vias:
                dx = max(box[0] - v.x, 0.0, v.x - (box[0] + box[2]))
                dy = max(box[1] - v.y, 0.0, v.y - (box[1] + box[3]))
                if math.hypot(dx, dy) < v.diameter / 2.0 - 1e-6:
                    vias_hit.append(v.net or "?")
            # 铺铜：必须看 POURED 的真实填充（POUR 外框是整个矩形，挖空了也看不出来）
            for p in board.pours:
                if any(poly_hits_rect(poly, box) for poly in p.fills):
                    pours_hit.append("%s/L%d" % (p.net or "?", p.layer))
            if pads_hit or tracks_hit or vias_hit or pours_hit:
                bits = []
                if pads_hit:
                    bits.append("焊盘 %d（%s）" % (len(pads_hit), ", ".join(sorted(set(pads_hit))[:6])))
                if tracks_hit:
                    bits.append("走线 %d 段（%s）" % (len(tracks_hit), ", ".join(sorted(set(tracks_hit))[:6])))
                if vias_hit:
                    bits.append("过孔 %d 个（%s）" % (len(vias_hit), ", ".join(sorted(set(vias_hit))[:6])))
                if pours_hit:
                    bits.append("铺铜填充 %d 块（%s）" % (len(pours_hit), ", ".join(pours_hit[:4])))
                ant_findings.append({
                    "owner": owner,
                    "kind": kind,
                    "rectMm": [round(box[0] * MIL, 2), round(-(box[1] + box[3]) * MIL, 2),
                               round(box[2] * MIL, 2), round(box[3] * MIL, 2)],
                    "pads": pads_hit,
                    "tracks": tracks_hit,
                    "vias": vias_hit,
                    "pours": pours_hit,
                    "message": "%s 的%s净空区（%.1f×%.1fmm）里有：%s" % (
                        owner or "?", kind, box[2] * MIL, box[3] * MIL, "；".join(bits)),
                })
        if ant_findings:
            refs = [a["owner"] for a in ant_findings if a["owner"]]
            for a in ant_findings:
                refs += [x.split(".")[0] for x in a["pads"]]
            findings.append(build_finding(
                rule_meta["DFM-ANT-001"],
                "；".join(a["message"] for a in ant_findings),
                refs=refs,
                details=[{k: v for k, v in a.items() if k != "message"} for a in ant_findings],
            ))

    return findings


# ---------------------------------------------------------------------------
# output
# ---------------------------------------------------------------------------

def main() -> int:
    ap = argparse.ArgumentParser(description="PCB DFM lint for .epro2/.epru")
    ap.add_argument("file", help="path to .epro2 or .epru")
    ap.add_argument("--json", metavar="PATH", help="write JSON report")
    ap.add_argument("--fail-on-warning", action="store_true", help="exit 1 if there are warnings too")
    ap.add_argument(
        "--audit", action="store_true",
        help="审计外部工程：红灯降级为待确认项，只统计不拦出板（自家出板不要用这个开关）",
    )
    ap.add_argument(
        "--keepouts", metavar="BOARD_IR_JSON",
        help="board-ir.json（或直接是 keepouts 数组）：天线净空等禁布区，DFM-ANT-001 用它查",
    )
    args = ap.parse_args()

    path = Path(args.file)
    try:
        board = build_board(path)
    except Exception as e:
        print(f"DFM 读取失败：{e}", file=sys.stderr)
        return 2

    keepouts = None
    if args.keepouts:
        try:
            data = json.loads(Path(args.keepouts).read_text(encoding="utf-8"))
            keepouts = data.get("keepouts") if isinstance(data, dict) else data
        except Exception as e:
            print(f"禁布区文件读取失败：{e}", file=sys.stderr)
            return 2

    meta_list = json.loads(RULE_FILE.read_text(encoding="utf-8"))["rules"]
    rule_meta = {r["id"]: r for r in meta_list}
    findings = run_rules(board, rule_meta, keepouts)

    blockers = [f for f in findings if f["severity"] == "blocker"]
    warnings = [f for f in findings if f["severity"] == "warning"]
    infos = [f for f in findings if f["severity"] == "info"]
    if args.audit and blockers:
        for f in blockers:
            f["severity"] = "warning"
        warnings = [f for f in findings if f["severity"] == "warning"]
        blockers = []
    implemented = [r["id"] for r in meta_list if r.get("status") == "implemented"]
    planned = [r["id"] for r in meta_list if r.get("status") == "planned"]

    report = {
        "tool": "circuit-harness/pcb-dfm",
        "version": "0.1",
        "file": str(path),
        "ok": not blockers,
        "board": {
            "widthMm": round(board.width * MIL_MM, 2),
            "heightMm": round(board.height * MIL_MM, 2),
            "cornerRadiusMm": round(board.corner_radius * MIL_MM, 2),
            "components": len(board.components),
            "pads": len(board.pads),
            "tracks": len(board.tracks),
            "vias": len(board.vias),
            "pours": len(board.pours),
            "pouredRecords": board.poured_count,
            "mountingCount": board.mounting_count,
        },
        "summary": {
            "blockers": len(blockers),
            "warnings": len(warnings),
            "infos": len(infos),
            "passedRules": len(implemented) - len({f["rule"] for f in findings if f["rule"] in implemented}),
            "implementedRules": implemented,
            "plannedRules": planned,
        },
        "findings": findings,
    }

    if args.json:
        out = Path(args.json)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    b = report["board"]
    print(f"PCB DFM：{path.name}")
    print(f"板子：{b['widthMm']}×{b['heightMm']}mm，{b['components']} 器件 / {b['pads']} 焊盘 / {b['tracks']} 走线 / {b['vias']} 过孔 / {b['pours']} 铺铜")
    print(f"结果：红灯 {len(blockers)} 项，黄灯 {len(warnings)} 项，提示 {len(infos)} 项；已实现规则 {len(implemented)} 条，待实现 {len(planned)} 条")
    print("")
    for f in findings:
        tag = {"blocker": "红灯", "warning": "黄灯"}.get(f["severity"], "提示")
        print(f"[{tag}] {f['rule']} {f['title']}")
        print(f"  {f['message']}")
        if f["refs"]:
            print(f"  涉及：{', '.join(f['refs'][:20])}{' …' if len(f['refs']) > 20 else ''}")
        if f["fix"]:
            print(f"  建议：{f['fix']}")
    if not findings:
        print("没有发现已实现规则的问题。")
    print("")
    print("结论：" + ("红灯，不允许出板。" if blockers else "可以进入下一道检查（仍要看未实现规则和原理图检查）。"))
    if warnings and not blockers:
        print("注意：黄灯不阻断，但必须写进报告并由人确认。")
    if infos:
        print("提示项是可选的完善建议，量产板经常不做，不影响出板。")

    if args.fail_on_warning and warnings and not blockers:
        return 1
    return 1 if blockers else 0


if __name__ == "__main__":
    raise SystemExit(main())

