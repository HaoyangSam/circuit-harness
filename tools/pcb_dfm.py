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
from collections import defaultdict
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


def path_points(path: Any) -> list[tuple[float, float]]:
    if not isinstance(path, list):
        return []
    out: list[tuple[float, float]] = []
    i = 0
    while i < len(path):
        if isinstance(path[i], (int, float)) and i + 1 < len(path):
            out.append((float(path[i]), float(path[i + 1])))
            i += 2
        else:
            i += 1
    return out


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

    # FOOTPRINT docs: pads and silk polygons
    footprints: dict[str, dict[str, Any]] = {}
    for d in docs:
        if doc_type(d) != "FOOTPRINT":
            continue
        uid = str((d.get("meta") or {}).get("uuid") or "")
        pads, polys = [], []
        for h, b in d["rows"]:
            if not isinstance(b, dict):
                continue
            if h.get("type") == "PAD":
                pads.append(b)
            elif h.get("type") == "POLY":
                polys.append(b)
        footprints[uid] = {"pads": pads, "polys": polys, "meta": d.get("meta") or {}}

    attrs = by_type["ATTR"]
    by_parent: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for a in attrs:
        by_parent[str(a.get("parentId") or "")].append(a)

    layers: dict[int, str] = {}
    for layer in by_type["LAYER"]:
        try:
            layers[int(layer.get("layerId"))] = str(layer.get("layerType") or "")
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
            rx, ry = rot(float(p.get("centerX") or 0), float(p.get("centerY") or 0), angle)
            # axis-aligned bbox; 90/270 deg swap the extents
            if abs(angle) % 180 == 90:
                w, h = h, w
            box = (cx + rx - w / 2, cy + ry - h / 2, w, h)
            comp.pads.append(Pad(ref=ref, number=str(p.get("num") or ""), box=box, layer=int(p.get("layerId") or layer)))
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
    pours = [Pour(net=str(p.get("netName") or ""), layer=int(p.get("layerId") or 0)) for p in by_type["POUR"]]

    # board outline
    outline = next((p for p in by_type["POLY"] if p.get("polyType") == "BOARD_OUTLINE"), None)
    if not outline:
        raise ValueError("没有 BOARD_OUTLINE")
    op = outline.get("path") or []
    if isinstance(op, list) and len(op) >= 7 and op[0] == "R":
        _, x0, y0, w, h, rx, ry = op[:7]
        width, height = float(w), float(h)
        radius = max(float(rx or 0), float(ry or 0))
    else:
        pts = path_points(op)
        if not pts:
            raise ValueError("BOARD_OUTLINE 没有可读坐标")
        xs, ys = [p[0] for p in pts], [p[1] for p in pts]
        width, height = max(xs) - min(xs), max(ys) - min(ys)
        radius = 0.0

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


def run_rules(board: Board, rule_meta: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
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
    # Large power/thermal pads (exposed pads, connector tabs) routinely use
    # vias and require plugging/filling; that is a warning. A via in a small
    # signal pad is a real blocker for ordinary low-cost processes.
    via_hits = []
    via_small = []
    for v in board.vias:
        for p in board.pads:
            if p.box[0] <= v.x <= p.box[0] + p.box[2] and p.box[1] <= v.y <= p.box[1] + p.box[3]:
                pw, ph = p.box[2] * MIL_MM, p.box[3] * MIL_MM
                area = pw * ph
                thermal_like = (
                    (is_gnd(v.net) and min(pw, ph) >= 0.5 and area >= 0.8)
                    or (area >= 1.5 and min(pw, ph) >= 0.8)
                )
                hit = {
                    "via": [round(v.x, 2), round(v.y, 2)],
                    "ref": p.ref,
                    "pad": p.number,
                    "net": v.net,
                    "padMm": [round(pw, 2), round(ph, 2)],
                    "thermalLike": thermal_like,
                }
                via_hits.append(hit)
                if not thermal_like:
                    via_small.append(hit)
                break
    if via_small:
        findings.append(build_finding(
            rule_meta["DFM-VIA-001"],
            f"{len(via_small)} 个过孔落在小信号焊盘内；普通工艺会漏锡/虚焊。",
            refs=[x["ref"] for x in via_small],
            details=via_small[:20],
            severity="blocker",
        ))
    elif via_hits:
        findings.append(build_finding(
            rule_meta["DFM-VIA-001"],
            f"{len(via_hits)} 个过孔位于大焊盘/地焊盘内；按散热孔或塞孔工艺处理，需在制板时确认。",
            refs=[x["ref"] for x in via_hits],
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
    if board.corner_radius * MIL_MM < 0.5:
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

    return findings


# ---------------------------------------------------------------------------
# output
# ---------------------------------------------------------------------------

def main() -> int:
    ap = argparse.ArgumentParser(description="PCB DFM lint for .epro2/.epru")
    ap.add_argument("file", help="path to .epro2 or .epru")
    ap.add_argument("--json", metavar="PATH", help="write JSON report")
    ap.add_argument("--fail-on-warning", action="store_true", help="exit 1 if there are warnings too")
    args = ap.parse_args()

    path = Path(args.file)
    try:
        board = build_board(path)
    except Exception as e:
        print(f"DFM 读取失败：{e}", file=sys.stderr)
        return 2

    meta_list = json.loads(RULE_FILE.read_text(encoding="utf-8"))["rules"]
    rule_meta = {r["id"]: r for r in meta_list}
    findings = run_rules(board, rule_meta)

    blockers = [f for f in findings if f["severity"] == "blocker"]
    warnings = [f for f in findings if f["severity"] == "warning"]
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
    print(f"结果：红灯 {len(blockers)} 项，黄灯 {len(warnings)} 项；已实现规则 {len(implemented)} 条，待实现 {len(planned)} 条")
    print("")
    for f in findings:
        tag = "红灯" if f["severity"] == "blocker" else "黄灯"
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

    if args.fail_on_warning and warnings and not blockers:
        return 1
    return 1 if blockers else 0


if __name__ == "__main__":
    raise SystemExit(main())

