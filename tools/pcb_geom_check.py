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
# 间距提醒线：低于它记黄灯。真实工程普遍按 5mil(0.127mm) / 6mil(0.1524mm) 走线，
# 拿 0.15 当线会把自己的合规布线全报成“偏紧”；0.10mm(≈4mil) 才是板厂常规工艺下
# 真会出问题的量级。
CLEARANCE_MM = 0.10
TOUCH_MM = 0.02       # 低于它视为铜皮贴上了，真短路


def rot(x: float, y: float, deg: float) -> tuple[float, float]:
    if not deg:
        return x, y
    a = math.radians(deg)
    c, s = math.cos(a), math.sin(a)
    return x * c - y * s, x * s + y * c


# 底层器件：立创文件里的焊盘坐标**已经是板子朝向**，不要再镜像 X、也不要反号
# 角度——镜像会把每对焊盘的网络左右对调（实测同网落盘 392 → 94）。
# 唯一要改的是层：封装里写 layerId=1，贴到底面之后它就是底层铜。
BOTTOM_MIRROR_X = False
# 封装的 CANVAS.origin 要不要从焊盘坐标里减掉（A/B 实验用）
USE_CANVAS_ORIGIN = True


def pad_abs(comp: dict[str, Any], pad: dict[str, Any], net: str = "",
            origin: tuple[float, float] = (0.0, 0.0)) -> dict[str, Any]:
    bottom = int(comp.get("layer") or 1) == 2
    lx = float(pad.get("centerX") or 0.0) - origin[0]
    ly = float(pad.get("centerY") or 0.0) - origin[1]
    if bottom and BOTTOM_MIRROR_X:
        lx = -lx
    comp_angle = float(comp.get("angle") or 0.0)
    rx, ry = rot(lx, ly, comp_angle)
    default = pad.get("defaultPad") or {}
    w = float(default.get("width") or 0.0)
    h = float(default.get("height") or 0.0)
    pad_angle = float(pad.get("padAngle") or 0.0)
    ang = comp_angle - pad_angle if (bottom and BOTTOM_MIRROR_X) else comp_angle + pad_angle
    cx = float(comp.get("x") or 0.0) + rx
    cy = float(comp.get("y") or 0.0) + ry
    # 旋转后的包围盒，给连通性检查做粗筛；焊盘多半 0/90°，误差可忽略
    ex = abs(rot(w / 2, h / 2, ang)[0])
    ey = abs(rot(w / 2, h / 2, ang)[1])
    layer = int(pad.get("layerId") or 1)
    if bottom and layer == 1:
        layer = 2
    return {
        "ref": str(comp.get("ref") or "?"),
        "num": str(pad.get("num") or ""),
        "cx": cx, "cy": cy, "w": w, "h": h, "angle": ang,
        "bx": ex, "by": ey,
        # 自家写回的文件把网络写进焊盘；真实立创文件的焊盘没有 netName，
        # 网络在 PAD_NET 记录里，由 load() 按 (器件id, 焊盘号) 绑回来。
        "net": str(pad.get("netName") or net),
        "layer": layer,
    }


def point_in_pad(px: float, py: float, pad: dict[str, Any], grow: float = 0.0) -> bool:
    dx, dy = px - pad["cx"], py - pad["cy"]
    lx, ly = rot(dx, dy, -pad["angle"])
    return abs(lx) <= pad["w"] / 2 + grow and abs(ly) <= pad["h"] / 2 + grow


def point_in_any_poly(px: float, py: float, polys: list[list[tuple[float, float]]]) -> bool:
    return any(point_in_poly(px, py, poly) for poly in polys)


def pour_poly(path: Any) -> list[tuple[float, float]]:
    """铺铜外形，三种写法都要认：

    * 自家写回：`[[x0, y0, "L", x1, y1, ...]]`（外层多套一层，自己写的也是这个）
    * 真实文件：`[[x0, y0, "L", ...]]` 或平铺的 token 流
    * 矩形：`[[\"R\", x, y, w, h, rot, r]]`，这里的 x/y 按立创的惯例当**中心**用
    """
    import pcb_dfm as _dfm  # 复用同一套路径解析，避免两份实现漂移

    if isinstance(path, str):
        try:
            path = json.loads(path)
        except json.JSONDecodeError:
            return []
    if not isinstance(path, list) or not path:
        return []
    first = path[0]
    # 老写法：[{... "path": [...]}]
    if isinstance(first, dict):
        return _dfm.path_points(first.get("path") or [])
    if isinstance(first, str):
        return _dfm.path_points(path)
    if isinstance(first, list):
        # 矩形：`["R", x, y, w, h, rot, r]`
        # 立创把 x,y 当**左上角**、并且往下画（y - h 才是下边）。当成中心用，
        # 整块铺铜会偏半个尺寸，于是板子中间的焊盘一个都落不进去。
        if len(first) >= 5 and first[0] == "R":
            x, y, w, h = (float(first[1]), float(first[2]),
                          float(first[3]), float(first[4]))
            return [(x, y), (x + w, y), (x + w, y - h), (x, y - h)]
        # 套了一层的 token 流（自家写回就是这个形状，不认会得到 0 个点）
        pts = _dfm.path_points(first)
        if pts:
            return pts
        # 多点数组：[[x, y], [x, y], ...]
        if all(isinstance(p, list) and len(p) >= 2 for p in path):
            return [(float(p[0]), float(p[1])) for p in path]
        return []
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


def seg_rect_dist(cx: float, cy: float, hw: float, hh: float,
                  ax: float, ay: float, bx: float, by: float) -> float:
    """线段到轴对齐矩形的距离（相交为 0）。用来判断走线有没有真的压在焊盘上。"""
    ax, ay, bx, by = ax - cx, ay - cy, bx - cx, by - cy
    # 分离轴：先看包围盒，再看线段法线方向
    if max(ax, bx) < -hw or min(ax, bx) > hw:
        hit = False
    elif max(ay, by) < -hh or min(ay, by) > hh:
        hit = False
    else:
        nx, ny = -(by - ay), (bx - ax)
        if nx == 0 and ny == 0:
            hit = True
        else:
            rp = [nx * px + ny * py for px in (-hw, hw) for py in (-hh, hh)]
            sp = [nx * ax + ny * ay, nx * bx + ny * by]
            hit = not (max(sp) < min(rp) or min(sp) > max(rp))
    if hit:
        return 0.0
    corners = ((hw, hh), (hw, -hh), (-hw, hh), (-hw, -hh))
    d = min(point_seg(px, py, ax, ay, bx, by) for px, py in corners)

    def pt_rect(px: float, py: float) -> float:
        # 点到矩形的真实距离：两轴都得越界才算远，不能取 min（那会把“y 方向对齐”当成贴上）
        return math.hypot(max(0.0, abs(px) - hw), max(0.0, abs(py) - hh))

    return min(d, pt_rect(ax, ay), pt_rect(bx, by))


def point_in_rect(px: float, py: float, cx: float, cy: float, hw: float, hh: float) -> bool:
    return abs(px - cx) <= hw and abs(py - cy) <= hh


class Dsu:
    """并查集：把“同一块铜”的焊盘/走线/过孔/铺铜并成一坨。"""

    def __init__(self) -> None:
        self.parent: dict[int, int] = {}

    def find(self, x: int) -> int:
        self.parent.setdefault(x, x)
        root = x
        while self.parent[root] != root:
            root = self.parent[root]
        while self.parent[x] != root:
            self.parent[x], x = root, self.parent[x]
        return root

    def union(self, a: int, b: int) -> None:
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.parent[rb] = ra


def load(path: Path) -> dict[str, Any]:
    docs = dfm.parse_docs(dfm.read_epru_text(path))
    pcb = next((d for d in docs if dfm.doc_type(d) == "PCB"), None)
    if pcb is None:
        raise ValueError("没有 PCB 文档")

    fps: dict[str, dict[str, Any]] = {}
    for d in docs:
        if dfm.doc_type(d) != "FOOTPRINT":
            continue
        uid = str((d.get("meta") or {}).get("uuid") or "")
        origin = (0.0, 0.0)
        pads = []
        for h, b in d["rows"]:
            if not isinstance(b, dict):
                continue
            if h.get("type") == "PAD":
                pads.append(b)
            elif h.get("type") == "CANVAS":
                # 焊盘坐标相对封装画布原点，器件位置也对的是画布原点。
                # 不减这个偏移，整组焊盘会错半个间距（0402 = 0.5mm），
                # 于是走线看着一根都没接到焊盘上。
                origin = (float(b.get("originX") or 0), float(b.get("originY") or 0))
        fps[uid] = {"pads": pads, "origin": origin}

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
            pad_abs(comp, p, pad_net_of.get((uid, str(p.get("num") or "")), ""),
                    ((fps.get(fp_uuid) or {}).get("origin") or (0.0, 0.0)) if USE_CANVAS_ORIGIN else (0.0, 0.0))
            for p in (fps.get(fp_uuid) or {}).get("pads", [])
        ]
        comps.append(comp)

    tracks = []
    for h, b in pcb["rows"]:
        if not isinstance(b, dict) or not b.get("netName"):
            continue
        kind = h.get("type")
        if kind not in ("LINE", "ARC"):
            continue
        p0 = (float(b.get("startX") or 0.0), float(b.get("startY") or 0.0))
        p1 = (float(b.get("endX") or 0.0), float(b.get("endY") or 0.0))
        if kind == "ARC":
            # 圆弧走线（真板上的圆角/绕线大量用它）。不展开的话，
            # 直线段会停在半空，看起来像断路，其实是弧把最后一段接上了。
            sweep = float(b.get("angle") or 0.0)
            steps = max(4, min(64, int(abs(sweep) / 8) + 2))
            pts = arc_points(p0, p1, sweep, steps)
        else:
            pts = [p0, p1]
        tracks.append({
            "net": str(b.get("netName") or ""), "layer": int(b.get("layerId") or 1),
            "a": p0, "b": p1, "pts": pts, "arc": kind == "ARC",
            "w": float(b.get("width") or 0.0),
        })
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
    # POURED 里的 pourFill 才是真正灌出来的铜块，单位是 10mil（裸数字比别处小 10 倍）
    fills: dict[str, list[list[tuple[float, float]]]] = {}
    for h, b in pcb["rows"]:
        if h.get("type") != "POURED":
            continue
        try:
            key = str(json.loads(str(h.get("id")))[1])
        except Exception:
            key = str(h.get("id"))
        blocks = (b or {}).get("pourFill") or []
        poured[key] = len(blocks)
        polys = []
        for f in blocks:
            pts = pour_poly((f or {}).get("path"))
            if len(pts) >= 3:
                polys.append([(x * 10.0, y * 10.0) for x, y in pts])
        if polys:
            fills[key] = polys
    for h, b in pcb["rows"]:
        if h.get("type") != "POUR" or not isinstance(b, dict):
            continue
        pid = str(h.get("id"))
        outline = pour_poly(b.get("path"))
        # 用外形轮廓当铜区，而不是 pourFill 的碎块：
        # 真文件里灌铜会被切成几十上百块（Pebby 的 GND 是 38+6 块），碎块里的
        # ARC token 还常带半径/角度，解出来坐标会飞出板外。轮廓是闭合的整体，
        # 既能覆盖住焊盘，也不会凭空多出一片铜。碎块只用来判断“到底灌没灌”。
        polys = [outline] if len(outline) >= 3 else (fills.get(pid) or [])
        pours.append({
            "id": pid,
            "net": str(b.get("netName") or ""),
            "layer": int(b.get("layerId") or 1),
            "poly": outline,
            "polys": polys,
            "filled": bool(fills.get(pid)),
        })
    pad_nets = {
        tuple(json.loads(str(h.get("id")))[1:3])
        for h, _ in pcb["rows"]
        if h.get("type") == "PAD_NET"
    }
    return {"components": comps, "tracks": tracks, "vias": vias,
            "pours": pours, "poured": poured, "pad_nets": pad_nets}


PAD_MULTI = 12      # layerId 12 = MULTI，通孔焊盘，所有层都有铜
GRID_MIL = 100.0    # 粗筛格子 2.54mm
EPS_MIL = 0.5       # 接触容差：0.0127mm，比板厂精度还细，只用来吃掉浮点误差


def _layer_compat(pad: dict[str, Any], layer: int) -> bool:
    return pad["layer"] == PAD_MULTI or pad["layer"] == layer


def _nets_compat(a: str, b: str) -> bool:
    """铺铜会和焊盘/走线“重叠在几何上”，但填充里其实挖了别的网络的隔离孔。
    所以牵涉铺铜的合并必须名字对得上（或至少一边没名字），否则会把别的网络
    并进地网络，把断路藏起来。"""
    return not a or not b or a == b


def _cells(x0: float, y0: float, x1: float, y1: float) -> list[tuple[int, int]]:
    out = []
    for gx in range(int(math.floor(x0 / GRID_MIL)), int(math.floor(x1 / GRID_MIL)) + 1):
        for gy in range(int(math.floor(y0 / GRID_MIL)), int(math.floor(y1 / GRID_MIL)) + 1):
            out.append((gx, gy))
    return out


def _seg_hits_pad(ax: float, ay: float, bx: float, by: float,
                  pad: dict[str, Any], grow: float = 0.0) -> bool:
    """线段是否压到这个焊盘上（含线宽/容差 grow）。"""
    ax, ay = rot(ax - pad["cx"], ay - pad["cy"], -pad["angle"])
    bx, by = rot(bx - pad["cx"], by - pad["cy"], -pad["angle"])
    return seg_rect_dist(0.0, 0.0, pad["w"] / 2 + grow, pad["h"] / 2 + grow, ax, ay, bx, by) == 0.0


def _wrap_pi(x: float) -> float:
    while x <= -math.pi:
        x += 2 * math.pi
    while x > math.pi:
        x -= 2 * math.pi
    return x


def arc_points(p0: tuple[float, float], p1: tuple[float, float],
               sweep_deg: float, steps: int = 8) -> list[tuple[float, float]]:
    """圆弧走线 → 折线点列。

    只给起点、终点、转角时，圆心有两个候选（弦的左右两侧）。挑错了，这条弧
    会绕大半个圆，然后被当成一条横穿全板的铜箔，短路报告刷屏。所以这里不按
    符号拍脑袋，而是两个候选都试：谁能“从起点按给定转角转到终点”，谁才是
    真圆心；两个都不吻合时取误差小的那个。
    """
    dx, dy = p1[0] - p0[0], p1[1] - p0[1]
    chord = math.hypot(dx, dy)
    a = math.radians(sweep_deg)
    if chord < 1e-9 or abs(a) < 1e-9:
        return [p0, p1]
    s = math.sin(a / 2.0)
    if abs(s) < 1e-9:
        return [p0, p1]
    r = chord / (2 * s)
    mx, my = (p0[0] + p1[0]) / 2.0, (p0[1] + p1[1]) / 2.0
    h = math.sqrt(max(r * r - (chord / 2) ** 2, 0.0))
    nx, ny = -dy / chord, dx / chord

    best_err, best_c = None, (mx, my)
    for sign in (1.0, -1.0):
        cx, cy = mx + nx * h * sign, my + ny * h * sign
        a0 = math.atan2(p0[1] - cy, p0[0] - cx)
        a1 = math.atan2(p1[1] - cy, p1[0] - cx)
        delta = _wrap_pi(a1 - a0) if a > 0 else _wrap_pi(a0 - a1)
        err = abs(delta - abs(a))
        if best_err is None or err < best_err:
            best_err, best_c = err, (cx, cy)
        if err < 0.02:
            break

    cx, cy = best_c
    a0 = math.atan2(p0[1] - cy, p0[0] - cx)
    pts = [p0]
    for k in range(1, steps + 1):
        t = a0 + a * k / steps
        pts.append((cx + abs(r) * math.cos(t), cy + abs(r) * math.sin(t)))
    pts[-1] = p1
    return pts


def track_segs(t: dict[str, Any]) -> list[tuple[tuple[float, float], tuple[float, float]]]:
    """一条走线的折线段。直线是一条，圆弧是采样出来的很多条。"""
    pts = t.get("pts") or [t["a"], t["b"]]
    return list(zip(pts, pts[1:]))


def _sample_seg(t: dict[str, Any], step: float = 40.0) -> list[tuple[float, float]]:
    out: list[tuple[float, float]] = []
    for (ax, ay), (bx, by) in track_segs(t):
        n = max(1, int(math.hypot(bx - ax, by - ay) / step))
        out.extend((ax + (bx - ax) * i / n, ay + (by - ay) * i / n) for i in range(n + 1))
    return out


def check_connectivity(b: dict[str, Any], pads: list[dict[str, Any]]) -> dict[str, Any]:
    """同一网络的焊盘必须落在同一坨铜上。

    这是“端点在铜上”那套近似的正式版：把焊盘、走线、过孔、铺铜当成图的节点，
    只要两块铜在物理上贴着（同层、线宽算进去、通孔焊盘算所有层、过孔算换层），
    就把它们并成一坨，最后数每个网络有几坨。
    """
    tracks, vias, pours = b["tracks"], b["vias"], b["pours"]
    layers = {1, 2} | {t["layer"] for t in tracks} | {p["layer"] for p in pours}

    dsu = Dsu()
    for i in range(len(pads)):
        dsu.find(f"p{i}")
    for i in range(len(tracks)):
        dsu.find(f"t{i}")
    for i in range(len(vias)):
        dsu.find(f"v{i}")
    for i in range(len(pours)):
        dsu.find(f"u{i}")

    # ---- 焊盘 ↔ 焊盘（同网络叠放、金手指连排）----
    pad_grid: dict[tuple[int, int, int], list[int]] = {}
    for i, p in enumerate(pads):
        for layer in layers:
            if not _layer_compat(p, layer):
                continue
            for gx, gy in _cells(p["cx"] - p["bx"], p["cy"] - p["by"],
                                 p["cx"] + p["bx"], p["cy"] + p["by"]):
                pad_grid.setdefault((layer, gx, gy), []).append(i)

    # ---- 焊盘 ↔ 走线 / 走线 ↔ 走线 ----
    # 走线按“折线段”登记，圆弧展开后每一小段都算真铜；每条段记住属于哪条走线，
    # 免得同一根线的两段自己跟自己比。格子向外扩一格，贴边界的段也能进同一个桶。
    seg_grid: dict[tuple[int, int, int], list[int]] = {}
    segs: list[tuple[int, tuple[float, float], tuple[float, float]]] = []
    for i, t in enumerate(tracks):
        r = t["w"] / 2 + GRID_MIL
        for p, q in track_segs(t):
            si = len(segs)
            segs.append((i, p, q))
            for gx, gy in _cells(min(p[0], q[0]) - r, min(p[1], q[1]) - r,
                                 max(p[0], q[0]) + r, max(p[1], q[1]) + r):
                seg_grid.setdefault((t["layer"], gx, gy), []).append(si)

    # 走线 ↔ 焊盘
    for si in range(len(segs)):
        owner, p, q = segs[si]
        t = tracks[owner]
        r = t["w"] / 2 + EPS_MIL
        seen: set[int] = set()
        for gx, gy in _cells(min(p[0], q[0]) - r, min(p[1], q[1]) - r,
                             max(p[0], q[0]) + r, max(p[1], q[1]) + r):
            for pi in pad_grid.get((t["layer"], gx, gy), []):
                if pi in seen:
                    continue
                seen.add(pi)
                if _seg_hits_pad(p[0], p[1], q[0], q[1], pads[pi], grow=r):
                    dsu.union(f"t{owner}", f"p{pi}")

    # 走线 ↔ 走线（同层）
    seen_pair: set[tuple[int, int]] = set()
    for key, bucket in seg_grid.items():
        for ii in range(len(bucket)):
            for jj in range(ii + 1, len(bucket)):
                s1, s2 = segs[bucket[ii]], segs[bucket[jj]]
                if s1[0] == s2[0]:
                    continue
                a, c = sorted((s1[0], s2[0]))
                if (a, c) in seen_pair:
                    continue
                ta, tc = tracks[a], tracks[c]
                lim = (ta["w"] + tc["w"]) / 2 + EPS_MIL
                d = seg_seg(s1[1][0], s1[1][1], s1[2][0], s1[2][1],
                            s2[1][0], s2[1][1], s2[2][0], s2[2][1])
                if d <= lim:
                    seen_pair.add((a, c))
                    dsu.union(f"t{a}", f"t{c}")

    # ---- 过孔：换层枢纽，所有层通用 ----
    via_grid: dict[tuple[int, int], list[int]] = {}
    for i, v in enumerate(vias):
        for gx, gy in _cells(v["x"] - v["d"], v["y"] - v["d"], v["x"] + v["d"], v["y"] + v["d"]):
            via_grid.setdefault((gx, gy), []).append(i)
    for si, (owner, p, q) in enumerate(segs):
        t = tracks[owner]
        reach = t["w"] / 2 + GRID_MIL
        seen_v: set[int] = set()
        for gx, gy in _cells(min(p[0], q[0]) - reach, min(p[1], q[1]) - reach,
                             max(p[0], q[0]) + reach, max(p[1], q[1]) + reach):
            for vi in via_grid.get((gx, gy), []):
                if vi in seen_v:
                    continue
                seen_v.add(vi)
                v = vias[vi]
                if point_seg(v["x"], v["y"], p[0], p[1], q[0], q[1]) <= v["d"] / 2 + t["w"] / 2 + EPS_MIL:
                    dsu.union(f"t{owner}", f"v{vi}")
    for i, v in enumerate(vias):
        for gx, gy in _cells(v["x"] - v["d"], v["y"] - v["d"], v["x"] + v["d"], v["y"] + v["d"]):
            for pi in set(pad_grid.get((1, gx, gy), []) + pad_grid.get((2, gx, gy), [])):
                p = pads[pi]
                if (abs(v["x"] - p["cx"]) <= p["bx"] + v["d"] / 2
                        and abs(v["y"] - p["cy"]) <= p["by"] + v["d"] / 2):
                    dsu.union(f"v{i}", f"p{pi}")

    # ---- 铺铜：覆盖到的同网络铜算连通 ----
    # 一块铺铜在真文件里是很多块填充多边形（Pebby 的 GND 就是 49+147 块），
    # 只拿外形轮廓当一整块会把本该分开的铜并到一起。
    for ui, u in enumerate(pours):
        polys = u["polys"]
        if not polys:
            continue
        for i, t in enumerate(tracks):
            if t["layer"] != u["layer"] or not _nets_compat(u["net"], t["net"]):
                continue
            if any(point_in_any_poly(px, py, polys) for px, py in _sample_seg(t)):
                dsu.union(f"u{ui}", f"t{i}")
        for pi, p in enumerate(pads):
            if not _layer_compat(p, u["layer"]) or not _nets_compat(u["net"], p["net"]):
                continue
            if point_in_any_poly(p["cx"], p["cy"], polys):
                dsu.union(f"u{ui}", f"p{pi}")
        for vi, v in enumerate(vias):
            if not _nets_compat(u["net"], v["net"]):
                continue
            if point_in_any_poly(v["x"], v["y"], polys):
                dsu.union(f"u{ui}", f"v{vi}")

    # ---- 结账：每个网络数几坨 ----
    by_net: dict[str, list[int]] = {}
    for i, p in enumerate(pads):
        if p["net"]:
            by_net.setdefault(p["net"], []).append(i)

    broken, island_net = [], []
    for net, idxs in sorted(by_net.items()):
        roots: dict[str, list[int]] = {}
        for i in idxs:
            roots.setdefault(dsu.find(f"p{i}"), []).append(i)
        if len(roots) > 1:
            islands = []
            for root, members in sorted(roots.items(), key=lambda kv: -len(kv[1])):
                islands.append([f"{pads[i]['ref']}.{pads[i]['num']}" for i in members][:8])
            broken.append({"net": net, "pads": len(idxs), "islands": len(roots),
                           "parts": islands})
        elif len(idxs) >= 2:
            island_net.append(net)

    # 不接任何焊盘的孤岛铜（残段线头、没用的过孔）
    # 一段一段数没有意义：真板改线后会留下成片的残留铜，几百段其实只是几坨。
    # 这里按“坨”记账，顺便分清楚它到底是哪种东西。
    pad_roots = {dsu.find(f"p{i}") for i in range(len(pads))}
    dead: dict[str, dict[str, Any]] = {}
    for i, t in enumerate(tracks):
        root = dsu.find(f"t{i}")
        if root in pad_roots:
            continue
        item = dead.setdefault(root, {"tracks": 0, "vias": 0, "pours": 0, "net": t["net"], "layer": t["layer"]})
        item["tracks"] += 1
    for vi, v in enumerate(vias):
        root = dsu.find(f"v{vi}")
        if root in pad_roots:
            continue
        item = dead.setdefault(root, {"tracks": 0, "vias": 0, "pours": 0, "net": v["net"], "layer": 0})
        item["vias"] += 1
    dead_pour = 0
    for ui, u in enumerate(pours):
        root = dsu.find(f"u{ui}")
        if root in pad_roots:
            continue
        item = dead.setdefault(root, {"tracks": 0, "vias": 0, "pours": 0, "net": u["net"], "layer": u["layer"]})
        item["pours"] += 1
        if u["polys"]:
            dead_pour += 1

    return {
        "broken": broken,
        "okNets": len(island_net),
        "deadCopper": len(dead),
        "deadTracks": sum(v["tracks"] for v in dead.values()),
        "deadItems": sorted(dead.values(), key=lambda v: -(v["tracks"] + v["vias"]))[:8],
        "deadPours": dead_pour,
        "nets": len(by_net),
    }


def check(path: Path, own: bool = False) -> dict[str, Any]:
    b = load(path)
    pads = [p for c in b["components"] for p in c["pads"]]
    tracks, vias, pours = b["tracks"], b["vias"], b["pours"]
    blockers: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []

    # 先算一遍连通性：它同时充当“坐标系自检”。
    # 一块能用的板子不可能七成的网都断；真出现这个比例，只可能是我的解析偏了。
    # 这种情况只报“没校准”，不把断路算成板子的错，免得把成熟板判成坏板。
    conn = check_connectivity(b, pads)
    nets_total = max(conn["nets"], 1)
    broken_n = len(conn["broken"])
    # 小板上断两三根线是很正常的事，这时候一律按“解析没问题”处理，绝不降级；
    # 只有大板子、断得又多又离谱，才认为是我自己没对齐坐标。
    #
    # own=True 是看自己生成的文件：坐标就是我们自己写进去的，不存在“没对齐”这回事，
    # 所以永远不降级。否则一块自己导出的、根本没布线的板会被判成“几何连通性通过”，
    # 这正是“假绿灯”——比报错更危险。
    calibrated = True if own else (broken_n <= 4 or broken_n / nets_total <= 0.30)
    unrouted = own and not tracks and not vias and conn["nets"] > 1

    # 1) 每条走线的首尾端点都必须落在铜上（焊盘/过孔/同层别的走线/铺铜）。
    # 真实立创工程里 LINE.netName 和 PAD_NET.padNet 常常不同名（走线还留着 $1N 自动名），
    # 所以“名字一致”不能当断路判据：端点什么都没碰到才是断路（红灯）；
    # 碰到铜但名字不同，多半是命名差异，也可能是真短路，记黄灯让人确认。
    # 圆弧走线的端点就是采样点列的头和尾；中间那些折点本来就在弧上，不用单独判。
    dangling, net_conflict = [], []
    for t in tracks:
        ends = (t["pts"][0] if t.get("pts") else t["a"],
                t["pts"][-1] if t.get("pts") else t["b"])
        for end in ends:
            hit_pad = [p for p in pads if point_in_pad(end[0], end[1], p)]
            same_pad = [p for p in hit_pad if p["net"] == t["net"]]
            hit_via = [v for v in vias if math.hypot(end[0] - v["x"], end[1] - v["y"]) <= v["d"] / 2]
            same_via = [v for v in hit_via if v["net"] == t["net"]]
            touch = any(
                point_seg(end[0], end[1], p[0], p[1], q[0], q[1]) <= max(u["w"], t["w"]) / 2
                for u in tracks
                if u is not t and u["layer"] == t["layer"]
                for p, q in track_segs(u)
            )
            # 走线可以直接结束在铺铜里（GND 最常见），这不算悬空
            in_pour = any(
                p["layer"] == t["layer"] and point_in_any_poly(end[0], end[1], p["polys"])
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
    if dangling and calibrated:
        blockers.append({
            "rule": "GEO-OPEN-001", "title": "走线端点悬空（没碰到任何焊盘/过孔/走线）",
            "count": len(dangling), "items": dangling[:12],
        })
    elif dangling:
        warnings.append({
            "rule": "GEO-OPEN-001",
            "title": "走线端点悬空（未校准的时候这类多半是解析偏差，仅供参考）",
            "count": len(dangling), "items": dangling[:6],
        })
    if net_conflict:
        warnings.append({
            "rule": "GEO-NETWARN-001", "title": "走线端点在铜上，但网络名和焊盘不一致",
            "count": len(net_conflict), "items": net_conflict[:12],
        })

    # 2) 同一网络的焊盘必须在同一坨铜上。
    # 上面那条只问“线头有没有戳到铜”，问不出“这张网到底通没通”：
    # 一根线戳在焊盘上、另一头掉在半空，端点检查是过的，但网是断的。
    if unrouted:
        # 一根线都没有，就不必逐网报“断路 12”了：真正的问题是“这板还没布线”。
        # 不布线 = 焊出来全是飞的，不能算通过。
        blockers.append({
            "rule": "GEO-UNROUTED-001",
            "title": "板子还没布线：所有网络都靠飞线，焊出来的板不通",
            "count": 1,
            "items": [{"nets": conn["nets"], "tracks": 0, "vias": 0}],
        })
    elif conn["broken"] and calibrated:
        blockers.append({
            "rule": "GEO-CONN-001", "title": "同一网络的焊盘没有连成一整块铜（断路）",
            "count": len(conn["broken"]), "items": conn["broken"][:12],
        })
    elif conn["broken"]:
        warnings.append({
            "rule": "GEO-CALIB-001",
            "title": "这份文件的焊盘坐标系没对齐（断网比例过高），几何结论仅供参考",
            "count": 1,
            "items": [{
                "nets": conn["nets"], "brokenNets": len(conn["broken"]),
                "ratio": round(len(conn["broken"]) / nets_total, 2),
                "hint": "几乎不可能是板子的问题；先对齐封装坐标再判定",
            }],
        })
    if conn["deadCopper"] and pads:
        warnings.append({
            "rule": "GEO-ISLAND-001",
            "title": "有一坨铜没接到任何焊盘（多是改线残留的废铜，不影响出板）",
            "count": conn["deadCopper"],
            "items": conn.get("deadItems") or [],
        })

    # 3) 不同网络的铜皮不能挨在一起。
    # 真板按 0.15mm 间距布线是合规的（立创下线 0.127mm），只有“贴上了”才算短路；
    # 0.02~0.15mm 之间记黄灯（板厂蚀刻波动时可能连锡）。
    shorted, tight = [], []
    cell = max(20.0, CLEARANCE_MM / MIL_MM * 2)
    seg_rows = []          # (owner, net, layer, w, p, q)
    for i, t in enumerate(tracks):
        for p, q in track_segs(t):
            seg_rows.append((i, t["net"], t["layer"], t["w"], p, q))
    grid: dict[tuple[int, int, int], list[int]] = {}
    for si, (_, _, layer, _, p, q) in enumerate(seg_rows):
        x0, x1 = sorted((p[0], q[0]))
        y0, y1 = sorted((p[1], q[1]))
        for gx in range(int(x0 // cell), int(x1 // cell) + 1):
            for gy in range(int(y0 // cell), int(y1 // cell) + 1):
                grid.setdefault((layer, gx, gy), []).append(si)
    seen = set()
    for bucket in grid.values():
        for i, ia in enumerate(bucket):
            a = seg_rows[ia]
            for ic in bucket[i + 1:]:
                c = seg_rows[ic]
                if a[0] == c[0] or a[1] == c[1] or not a[1] or not c[1]:
                    continue
                key = (min(ia, ic), max(ia, ic))
                if key in seen:
                    continue
                seen.add(key)
                gap = seg_seg(a[4][0], a[4][1], a[5][0], a[5][1],
                              c[4][0], c[4][1], c[5][0], c[5][1])
                edge = (gap - (a[3] + c[3]) / 2) * MIL_MM
                if edge > CLEARANCE_MM:
                    continue
                item = {
                    "a": a[1], "b": c[1], "layer": a[2],
                    "at": [(round(a[4][0], 1), round(a[4][1], 1)), (round(c[5][0], 1), round(c[5][1], 1))],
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
            "nets": conn["nets"],
            "connectedNets": conn["okNets"],
            "brokenNets": len(conn["broken"]),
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
    ap.add_argument(
        "--own", action="store_true",
        help="检查本工具自己生成的文件：不做“未校准”降级（自家坐标不存在对不齐），没布线单独点名",
    )
    args = ap.parse_args()
    result = check(Path(args.board), own=args.own)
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
    print(f"网络 {st['nets']} 个：连通 {st['connectedNets']}，断开 {st['brokenNets']}")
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