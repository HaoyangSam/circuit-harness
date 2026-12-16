#!/usr/bin/env python3
"""KiCad PCB -> BoardIR -> LCEDA Pro .epro2 PCB document.

This is the second block of the PCB toolchain: one canonical board model
(``board-ir.json``) and one writer that puts real geometry back into the
``.epro2`` shell produced by ``writeEpro2``.

What it does
------------
1. Read a routed ``.kicad_pcb`` through KiCad's own ``pcbnew``.
2. Extract board outline, footprints, pads, tracks, vias and zones into
   ``circuit-harness/board-ir@1`` (all mm, origin at the board top-left).
3. Read the existing ``.epro2`` shell, keep its schematic / footprint docs,
   replace only the PCB document with COMPONENT / ATTR / LINE / VIA / POUR /
   POLY records.
4. Write a new ``.epro2`` and the intermediate ``board-ir.json``.

The writer deliberately does not invent routing: it copies what KiCad already
contains. Placement/route optimisation belongs in later blocks.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import math
import sys
import zipfile
from pathlib import Path
from typing import Any

try:
    import pcbnew
except Exception as exc:  # pragma: no cover - only when run with system Python
    pcbnew = None
    PCB_NEW_IMPORT_ERROR = exc
else:
    PCB_NEW_IMPORT_ERROR = None

sys.path.insert(0, str(Path(__file__).resolve().parent))
import pcb_dfm as dfm  # noqa: E402

MIL_MM = 0.0254
POUR_FILL_MM = 0.254  # LCEDA POURED paths use 10 mil units
SCHEMA = "circuit-harness/board-ir@1"


# ---------------------------------------------------------------------------
# small helpers
# ---------------------------------------------------------------------------

def mm(v: int | float) -> float:
    return round(float(v) / 1_000_000.0, 4)


def mil(v: float) -> float:
    return round(float(v) / MIL_MM, 3)


def stable_id(seed: str) -> str:
    return hashlib.md5(seed.encode("utf-8")).hexdigest()[:16]


def layer_id_from_name(name: str, copper_layers: int = 2) -> int:
    n = (name or "").upper()
    if n in ("F.CU", "TOP"):
        return 1
    if n in ("B.CU", "BOTTOM"):
        return 2
    if n.startswith("IN") and n.endswith(".CU"):
        try:
            return 3 + int(n[2:-3]) - 1
        except Exception:
            return 1
    return 1


def layer_id_from_kicad(layer: int, fallback_name: str = "", copper_layers: int = 2) -> int:
    """Map KiCad's numeric copper layer to LCEDA's 1/2/N ids.

    KiCad uses 0=F.Cu, 2=B.Cu, 4=In1.Cu, 6=In2.Cu... and its
    ``GetLayerName()`` on a ZONE can return ``F.Cu`` even for a B.Cu zone in
    some versions. The numeric id is the reliable source.
    """
    if layer == 0:
        return 1
    if layer == 2:
        return 2
    if layer >= 4 and layer % 2 == 0:
        return 3 + (layer - 4) // 2
    return layer_id_from_name(fallback_name, copper_layers)


def pad_shape(pad: Any) -> str:
    try:
        shape = pad.GetShape()
    except Exception:
        return "rect"
    if shape == pcbnew.PAD_SHAPE_CIRCLE:
        return "ellipse"
    if shape == pcbnew.PAD_SHAPE_OVAL:
        return "oval"
    return "rect"


def is_through_hole(pad: Any) -> bool:
    try:
        return pad.GetAttribute() in (pcbnew.PAD_ATTRIB_PTH, pcbnew.PAD_ATTRIB_NPTH)
    except Exception:
        return False


def rotate_xy(x: float, y: float, deg: float) -> tuple[float, float]:
    a = math.radians(deg or 0.0)
    return x * math.cos(a) - y * math.sin(a), x * math.sin(a) + y * math.cos(a)


# ---------------------------------------------------------------------------
# extraction
# ---------------------------------------------------------------------------

def reference_text(fp: Any, ox: float, oy: float, rot: float, bx: float, by: float, side: str) -> dict[str, Any]:
    """Absolute reference-text position, relative to the board origin."""
    try:
        text = fp.Reference()
        pos = text.GetPosition()
        size = text.GetTextSize()
        bb = text.GetBoundingBox()
        return {
            "x": round(mm(pos.x) - bx, 4),
            "y": round(mm(pos.y) - by, 4),
            "rotation": round(float(text.GetTextAngleDegrees() or 0), 3),
            "visible": bool(text.IsVisible()),
            "layerId": 4 if side == "bottom" else 3,
            "height": round(mm(size.y), 3),
            # 上游收尾阶段已经把位号挪到不压焊盘的位置，写回时优先复用它，
            # 不要再按自己的候选位重算一遍（两边逻辑不一致会把 J1 这类位号算丢）。
            "box": {
                "x": round(mm(bb.GetX()) - bx, 4),
                "y": round(mm(bb.GetY()) - by, 4),
                "w": round(mm(bb.GetWidth()), 4),
                "h": round(mm(bb.GetHeight()), 4),
            },
        }
    except Exception:
        return {
            "x": round(ox - bx, 4),
            "y": round(oy - by - 0.8, 4),
            "rotation": 0.0,
            "visible": True,
            "layerId": 4 if side == "bottom" else 3,
            "height": 0.8,
        }


def outline_center_bbox(board: Any) -> tuple[float, float, float, float]:
    """Board outline bounds measured on the *centre line*.

    ``GetBoardEdgesBoundingBox()`` inflates the box by half the outline stroke
    width, which shifted every exported coordinate by 0.075 mm on the test
    board. Centre-line geometry is what the ULP/CAM data actually uses, so
    measure that instead and fall back only when there is no Edge.Cuts item.
    """
    xs: list[float] = []
    ys: list[float] = []

    def add(x: float, y: float) -> None:
        xs.append(mm(x))
        ys.append(mm(y))

    try:
        for item in board.GetDrawings():
            if item.GetLayer() != pcbnew.Edge_Cuts:
                continue
            shape = item.GetShape() if hasattr(item, "GetShape") else None
            if shape in (pcbnew.SHAPE_T_SEGMENT, pcbnew.SHAPE_T_RECT):
                s, e = item.GetStart(), item.GetEnd()
                add(s.x, s.y)
                add(e.x, e.y)
                if shape == pcbnew.SHAPE_T_RECT:
                    add(s.x, e.y)
                    add(e.x, s.y)
            elif shape in (pcbnew.SHAPE_T_CIRCLE, pcbnew.SHAPE_T_ARC):
                c = item.GetCenter()
                r = item.GetRadius()
                add(c.x - r, c.y - r)
                add(c.x + r, c.y + r)
            elif shape == pcbnew.SHAPE_T_POLY:
                poly = item.GetPolyShape()
                for i in range(poly.OutlineCount()):
                    chain = poly.Outline(i)
                    for j in range(chain.PointCount()):
                        p = chain.CPoint(j)
                        add(p.x, p.y)
            else:
                bb = item.GetBoundingBox()
                add(bb.GetX(), bb.GetY())
                add(bb.GetRight(), bb.GetBottom())
    except Exception:
        xs.clear()
        ys.clear()

    if len(xs) < 2 or max(xs) - min(xs) <= 0 or max(ys) - min(ys) <= 0:
        bb = board.GetBoardEdgesBoundingBox()
        return (mm(bb.GetX()), mm(bb.GetY()), mm(bb.GetWidth()), mm(bb.GetHeight()))
    return (min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys))


def chain_points(chain: Any) -> list[dict[str, float]]:
    pts: list[dict[str, float]] = []
    for j in range(chain.PointCount()):
        p = chain.CPoint(j)
        pts.append({"x": mm(p.x), "y": mm(p.y)})
    return pts


def polygon_set_to_polys(polyset: Any) -> tuple[list[list[dict[str, float]]], str]:
    """Flatten a filled SHAPE_POLY_SET into simple polygons (no holes).

    LCEDA stores a pour fill as a list of *single* closed contours, so holes
    have to be fractured away first; otherwise the copper would be poured
    straight through pads and clearance gaps.
    """
    note = ""
    try:
        fracture = getattr(pcbnew.SHAPE_POLY_SET, "FRACTURE_SINGLE_OUTLINE", None)
        if fracture is not None and polyset.OutlineCount():
            polyset.Fracture(fracture)
            note = "fractured"
    except Exception as exc:  # pragma: no cover - API drift between KiCad versions
        note = f"fracture failed: {exc}"

    polys: list[list[dict[str, float]]] = []
    for i in range(polyset.OutlineCount()):
        pts = chain_points(polyset.Outline(i))
        if len(pts) >= 3:
            polys.append(pts)
    return polys, note


def extract_zone_fill(zone: Any, layer: int) -> list[list[dict[str, float]]]:
    getter = getattr(zone, "GetFilledPolysList", None)
    if getter is None:
        return []
    for args in ((layer,), ()):
        try:
            polyset = getter(*args)
        except Exception:
            continue
        if polyset is None:
            continue
        try:
            if not polyset.OutlineCount():
                continue
        except Exception:
            continue
        polys, _ = polygon_set_to_polys(polyset)
        if polys:
            return polys
    return []


def source_fingerprint(path: Path) -> tuple[int, str]:
    """源板文件的字节数与 sha256。

    board-ir.json 里的几何一旦和源文件对不上，后面所有基于它的结论都是对着旧板说的，
    所以写回时把指纹一起写进去，读取方可以当场核对。
    """
    data = path.read_bytes()
    return len(data), hashlib.sha256(data).hexdigest()


def extract_board_ir(pcb_path: Path, corner_radius: float = 0.0) -> dict[str, Any]:
    if pcbnew is None:
        raise RuntimeError(f"无法 import pcbnew：{PCB_NEW_IMPORT_ERROR}")

    board = pcbnew.LoadBoard(str(pcb_path))
    src_bytes, src_sha256 = source_fingerprint(pcb_path)
    bx, by, bw, bh = outline_center_bbox(board)
    if bw <= 0 or bh <= 0:
        raise ValueError("板框为空，无法生成 BoardIR")

    def p(x: float, y: float) -> dict[str, float]:
        # BoardIR: origin at top-left, Y down.
        return {"x": round(x - bx, 4), "y": round(y - by, 4)}

    def pt(obj: Any) -> dict[str, float]:
        return p(mm(obj.x), mm(obj.y))

    copper_layers = int(board.GetCopperLayerCount() or 2)
    warnings: list[str] = []

    components: list[dict[str, Any]] = []
    for fp in board.GetFootprints():
        ref = str(fp.GetReference() or "")
        if not ref:
            continue
        pos = fp.GetPosition()
        ox, oy = mm(pos.x), mm(pos.y)
        rot = float(fp.GetOrientationDegrees() or 0.0)
        side = "bottom" if fp.IsFlipped() else "top"
        pads: list[dict[str, Any]] = []
        for pad in fp.Pads():
            ppos = pad.GetPosition()
            # KiCad pad position is absolute. Convert to footprint-local
            # coordinates, then undo the footprint rotation so the writer can
            # apply component rotation once.
            dx, dy = mm(ppos.x) - ox, mm(ppos.y) - oy
            lx, ly = rotate_xy(dx, dy, -rot)
            size = pad.GetSize()
            drill = pad.GetDrillSize()
            layer_id = 12 if is_through_hole(pad) else (2 if side == "bottom" else 1)
            item: dict[str, Any] = {
                "number": str(pad.GetNumber() or ""),
                "x": round(lx, 4),
                "y": round(ly, 4),
                "width": mm(size.x),
                "height": mm(size.y),
                "shape": pad_shape(pad),
                "layerId": layer_id,
                # pad rotation relative to its footprint (KiCad stores it
                # absolute; LCEDA applies component rotation on top)
                "angle": round(float(pad.GetOrientationDegrees() or 0.0) - rot, 3),
            }
            if is_through_hole(pad):
                item["drill"] = {"width": mm(drill.x), "height": mm(drill.y)}
            net = str(pad.GetNetname() or "")
            if net:
                item["net"] = net
            pads.append(item)

        components.append({
            "ref": ref,
            "value": str(fp.GetValue() or ""),
            "footprint": str(fp.GetFPID().GetLibItemName() or ""),
            "x": round(ox - bx, 4),
            "y": round(oy - by, 4),
            "rotation": round(rot, 3),
            "side": side,
            "locked": bool(fp.IsLocked()) if hasattr(fp, "IsLocked") else False,
            "pads": pads,
            "refText": reference_text(fp, ox, oy, rot, bx, by, side),
        })

    tracks: list[dict[str, Any]] = []
    vias: list[dict[str, Any]] = []
    for item in board.GetTracks():
        cls = item.GetClass()
        if "VIA" in cls:
            pos = item.GetPosition()
            vias.append({
                "net": str(item.GetNetname() or ""),
                "x": round(mm(pos.x) - bx, 4),
                "y": round(mm(pos.y) - by, 4),
                "diameter": mm(item.GetWidth(pcbnew.F_Cu)),
                "drill": mm(item.GetDrillValue()),
            })
            continue
        # PCB_TRACK / PCB_ARC: keep the endpoints. Arcs are approximated as
        # chords here; the writer can later add proper arc records.
        if not hasattr(item, "GetStart") or not hasattr(item, "GetEnd"):
            continue
        start, end = item.GetStart(), item.GetEnd()
        tracks.append({
            "net": str(item.GetNetname() or ""),
            "layerId": layer_id_from_kicad(item.GetLayer(), item.GetLayerName(), copper_layers),
            "width": mm(item.GetWidth()),
            "start": pt(start),
            "end": pt(end),
        })

    pours: list[dict[str, Any]] = []
    keepouts: list[dict[str, Any]] = []
    for zone in board.Zones():
        if zone.GetIsRuleArea():
            # 禁布区（天线净空等）：不是铜皮，别混进 pours；单独记下来给 DFM 检查
            name = ""
            try:
                name = str(zone.GetZoneName() or "")
            except Exception:
                pass
            kind, _, owner = name.partition(":")
            poly = zone.Outline()
            for i in range(poly.OutlineCount()):
                chain = poly.Outline(i)
                if chain.PointCount() < 3:
                    continue
                xs = [mm(chain.CPoint(j).x) - bx for j in range(chain.PointCount())]
                ys = [mm(chain.CPoint(j).y) - by for j in range(chain.PointCount())]
                keepouts.append({
                    "kind": kind or "keepout",
                    "owner": owner,
                    "x": round(min(xs), 4),
                    "y": round(min(ys), 4),
                    "width": round(max(xs) - min(xs), 4),
                    "height": round(max(ys) - min(ys), 4),
                    "noTracks": bool(zone.GetDoNotAllowTracks()),
                    "noVias": bool(zone.GetDoNotAllowVias()),
                    "noPour": bool(zone.GetDoNotAllowZoneFills()),
                })
            continue
        if not zone.IsFilled():
            continue
        poly = zone.Outline()
        outlines: list[list[dict[str, float]]] = []
        try:
            for i in range(poly.OutlineCount()):
                chain = poly.Outline(i)
                outlines.append([
                    {"x": round(mm(chain.CPoint(j).x) - bx, 4),
                     "y": round(mm(chain.CPoint(j).y) - by, 4)}
                    for j in range(chain.PointCount())
                ])
        except Exception as exc:
            warnings.append(f"铺铜轮廓读取失败：{exc}")
        if not outlines:
            zbox = zone.GetBoundingBox()
            x0, y0 = mm(zbox.GetX()) - bx, mm(zbox.GetY()) - by
            outlines = [[
                {"x": round(x0, 4), "y": round(y0, 4)},
                {"x": round(x0 + mm(zbox.GetWidth()), 4), "y": round(y0, 4)},
                {"x": round(x0 + mm(zbox.GetWidth()), 4), "y": round(y0 + mm(zbox.GetHeight()), 4)},
                {"x": round(x0, 4), "y": round(y0 + mm(zbox.GetHeight()), 4)},
            ]]
        # One zone can have holes; the fill polygons below are fractured so
        # each contour is simple and can be written as one LCEDA path.
        fill_polys: list[list[dict[str, float]]] = []
        try:
            fill_polys = [
                [{"x": round(p["x"] - bx, 4), "y": round(p["y"] - by, 4)} for p in poly]
                for poly in extract_zone_fill(zone, zone.GetLayer())
            ]
        except Exception as exc:
            warnings.append(f"铺铜填充读取失败：{exc}")
        if not fill_polys:
            warnings.append(f"铺铜 {zone.GetNetname()} 无填充多边形，立创里会显示为空心框")

        pours.append({
            "net": str(zone.GetNetname() or ""),
            "layerId": layer_id_from_kicad(zone.GetLayer(), zone.GetLayerName(), copper_layers),
            "outline": outlines[0],
            "fill": fill_polys,
        })

    nets = sorted({str(t["net"]) for t in tracks if t["net"]} |
                  {str(v["net"]) for v in vias if v["net"]} |
                  {str(p["net"]) for p in pours if p["net"]} |
                  {str(pad.get("net")) for c in components for pad in c["pads"] if pad.get("net")})

    outline = [
        {"x": 0.0, "y": 0.0},
        {"x": round(bw, 4), "y": 0.0},
        {"x": round(bw, 4), "y": round(bh, 4)},
        {"x": 0.0, "y": round(bh, 4)},
    ]

    return {
        "schema": SCHEMA,
        "units": "mm",
        "title": pcb_path.stem,
        "board": {
            "width": bw,
            "height": bh,
            "thickness": mm(board.GetDesignSettings().GetBoardThickness()) if hasattr(board.GetDesignSettings(), "GetBoardThickness") else 1.6,
            "cornerRadius": round(corner_radius, 4),
            "outline": outline,
        },
        "stackup": {
            "copperLayers": copper_layers,
            "layers": [
                {"id": 1, "name": "TOP", "type": "copper"},
                {"id": 2, "name": "BOTTOM", "type": "copper"},
            ],
        },
        "components": components,
        "tracks": tracks,
        "vias": vias,
        "pours": pours,
        **({"keepouts": keepouts} if keepouts else {}),
        "nets": nets,
        "source": {
            "kind": "kicad",
            "path": str(pcb_path),
            "bytes": src_bytes,
            "sha256": src_sha256,
            "bbox": {"x": bx, "y": by, "width": bw, "height": bh},
        },
        "warnings": warnings,
    }


# ---------------------------------------------------------------------------
# base .epro2 reading: designator -> footprint document
# ---------------------------------------------------------------------------

def read_base(text: str) -> tuple[list[dict[str, Any]], dict[str, dict[str, str]]]:
    docs = dfm.parse_docs(text)
    refs: dict[str, dict[str, str]] = {}

    for doc in docs:
        if dfm.doc_type(doc) != "SCH_PAGE":
            continue
        attrs: dict[str, dict[str, str]] = {}
        for head, payload in doc["rows"]:
            if head.get("type") == "ATTR" and isinstance(payload, dict):
                parent = str(payload.get("parentId") or "")
                attrs.setdefault(parent, {})[str(payload.get("key") or "")] = str(payload.get("value") or "")
        for head, payload in doc["rows"]:
            if head.get("type") != "COMPONENT":
                continue
            a = attrs.get(str(head.get("id") or ""), {})
            ref = a.get("Designator", "")
            fp = a.get("Footprint", "")
            if ref and fp:
                refs[ref] = {
                    "footprint": fp,
                    "device": a.get("Device", ""),
                    "value": a.get("Name", ""),
                }
    return docs, refs


# ---------------------------------------------------------------------------
# .epro2 writer
# ---------------------------------------------------------------------------

def epro2_payload(points: list[dict[str, float]]) -> list[list[Any]]:
    """Convert a polygon to the LCEDA POUR path form.

    LCEDA stores the first point, then the literal "L", then a flat list of
    coordinates, and closes by repeating the first point.
    """
    if not points:
        return []
    p0 = points[0]
    flat: list[Any] = [round(p0["x"] / MIL_MM, 3), round(-p0["y"] / MIL_MM, 3), "L"]
    for p in points[1:]:
        flat.extend([round(p["x"] / MIL_MM, 3), round(-p["y"] / MIL_MM, 3)])
    flat.extend([round(p0["x"] / MIL_MM, 3), round(-p0["y"] / MIL_MM, 3)])
    return [flat]


def record(rtype: str, rid: str, payload: Any) -> tuple[dict[str, Any], Any]:
    return ({"type": rtype, "id": rid}, payload)


def make_layers(base_pcb: dict[str, Any]) -> list[tuple[dict[str, Any], Any]]:
    rows = []
    for head, payload in base_pcb["rows"]:
        if head.get("type") == "LAYER":
            rows.append(record("LAYER", str(head.get("id")), payload))
    return rows


def make_footprint_doc(comp: dict[str, Any], base_layers: list[tuple[dict[str, Any], Any]]) -> dict[str, Any]:
    """Synthetic footprint for a part missing from the schematic footprint map.

    This is mainly for mounting holes / fiducials added by the PCB finisher.
    """
    doc_uuid = stable_id(f"fp:{comp['ref']}")
    rows: list[tuple[dict[str, Any], Any]] = list(base_layers)
    rows.append(record("ACTIVE_LAYER", "ACTIVE_LAYER", {"layerId": 1}))
    rows.append(record("CANVAS", "CANVAS", {
        "originX": 0, "originY": 0, "unit": "mm",
        "gridXSize": 10, "gridYSize": 10,
        "snapXSize": 0.5, "snapYSize": 0.5,
        "gridType": "NONE", "multiGridType": "NONE",
        "highlightValue": 0.5, "layerBrightness": "NORMAL",
    }))
    for idx, pad in enumerate(comp.get("pads", [])):
        hole = pad.get("drill")
        rows.append(record("PAD", f"p{idx}", {
            "groupId": 0,
            "netName": pad.get("net", ""),
            "layerId": pad.get("layerId", 1),
            "num": str(pad.get("number", "")),
            "centerX": round(pad["x"] / MIL_MM, 3),
            "centerY": round(-pad["y"] / MIL_MM, 3),
            "padAngle": 0,
            "hole": {"holeType": "ROUND", "width": round(hole["width"] / MIL_MM, 3), "height": round(hole["height"] / MIL_MM, 3)} if hole else None,
            "defaultPad": {
                "padType": "RECT" if pad.get("shape") == "rect" else "ELLIPSE",
                "width": round(pad["width"] / MIL_MM, 3),
                "height": round(pad["height"] / MIL_MM, 3),
                **({"radius": 0} if pad.get("shape") == "rect" else {}),
            },
            "specialPad": [], "padOffsetX": 0, "padOffsetY": 0, "relativeAngle": 0,
            "plated": hole is not None, "padType": "NORMAL",
            "topSolderExpansion": 2, "bottomSolderExpansion": 2,
            "topPasteExpansion": 0, "bottomPasteExpansion": 0,
            "locked": False, "zIndex": idx + 1,
            "connectMode": None, "spokeSpace": None, "spokeWidth": None,
            "spokeAngle": None, "padLen": 0,
        }))
    rows.append(record("ATTR", "fp-attr", {
        "groupId": 0, "parentId": "", "layerId": 3, "x": None, "y": None,
        "key": "Footprint", "value": comp.get("footprint") or comp["ref"],
        "keyVisible": False, "valueVisible": False, "fontFamily": "default",
        "fontSize": 67.5, "strokeWidth": 6, "bold": False, "italic": False,
        "origin": "LEFT_BOTTOM", "angle": 0, "reverse": False, "expansion": 0,
        "mirror": False, "locked": False, "zIndex": len(rows) + 1,
    }))
    rows.append(record("META", "META", {
        "title": comp.get("footprint") or comp["ref"], "description": "", "tags": [], "source": "",
    }))
    return {"meta": {"docType": "FOOTPRINT", "uuid": doc_uuid, "client": "", "updateTime": 0, "version": "0", "editVersion": "4.1.105", "user": {"uuid": doc_uuid}}, "rows": rows}


def component_pad_boxes(comp: dict[str, Any]) -> list[tuple[float, float, float, float]]:
    boxes: list[tuple[float, float, float, float]] = []
    ca = math.radians(float(comp.get("rotation") or 0.0))
    for pad in comp.get("pads", []):
        lx, ly = float(pad.get("x", 0.0)), float(pad.get("y", 0.0))
        ax = float(comp.get("x", 0.0)) + lx * math.cos(ca) - ly * math.sin(ca)
        ay = float(comp.get("y", 0.0)) + lx * math.sin(ca) + ly * math.cos(ca)
        pw, ph = float(pad.get("width", 0.0)), float(pad.get("height", 0.0))
        boxes.append((ax - pw / 2, ay - ph / 2, ax + pw / 2, ay + ph / 2))
    return boxes


def designator_position(comp: dict[str, Any], board_w: float, board_h: float,
                        all_pad_boxes: list[tuple[float, float, float, float]] | None = None,
                        ) -> dict[str, float] | None:
    """Find a reference-text position that does not overlap any pad.

    Priority 1: reuse the position the finish stage (KiCad) already validated —
    that is the single source of truth, and recomputing it here is what made
    J1's designator disappear while its silk sat in a perfectly clean spot.
    Priority 2: eight directions around the part's pads at three font sizes.
    If nothing fits, return None; the caller hides that reference instead of
    printing silk across a pad.
    """
    rt = comp.get("refText") or {}
    font_h = max(0.6, float(rt.get("height", 0.8)))
    x0 = float(rt.get("x", comp.get("x", 0.0)))
    y0 = float(rt.get("y", comp.get("y", 0.0) - font_h))
    own = component_pad_boxes(comp)
    others = all_pad_boxes if all_pad_boxes is not None else own

    def clear(left: float, bottom: float, w: float, h: float) -> bool:
        right = left + w
        top = bottom - h
        if left < 0.3 or right > board_w - 0.3 or top < 0.3 or bottom > board_h - 0.3:
            return False
        for x1, y1, x2, y2 in others:
            if left < x2 and right > x1 and top < y2 and bottom > y1:
                return False
        return True

    # 1) 收尾阶段（KiCad）已经算好的位置最可信：直接沿用它的文字包围盒。
    box = rt.get("box") or {}
    if float(box.get("w") or 0) > 0 and float(box.get("h") or 0) > 0:
        left = float(box["x"])
        bottom = float(box["y"]) + float(box["h"])
        if clear(left, bottom, float(box["w"]), float(box["h"])):
            return {"x": round(left, 4), "y": round(bottom, 4), "h": round(font_h, 3)}

    # 2) 没有可复用的位置时才自己找：八方向 × 多档字号，找不到再隐藏。
    if not own:
        text_w = font_h * 0.62 * max(1, len(str(comp.get("ref") or "")))
        return {"x": x0, "y": y0, "h": round(font_h, 3)} if clear(x0, y0, text_w, font_h) else None

    left = min(p[0] for p in own)
    right = max(p[2] for p in own)
    top = min(p[1] for p in own)
    bottom = max(p[3] for p in own)
    cx, cy = (left + right) / 2, (top + bottom) / 2
    for h in (font_h, 0.7, 0.6):
        w = h * 0.62 * max(1, len(str(comp.get("ref") or "")))
        for gap in (0.4, 1.0, 1.8):
            candidates = [
                (cx - w / 2, bottom + gap + h),   # below
                (cx - w / 2, top - gap),          # above
                (left - gap - w, cy + h / 2),     # left
                (right + gap, cy + h / 2),        # right
            ]
            for x, y in candidates:
                if clear(x, y, w, h):
                    return {"x": round(x, 4), "y": round(y, 4), "h": round(h, 3)}
    return None


def pad_record_payload(pad: dict[str, Any], idx: int) -> dict[str, Any]:
    hole = pad.get("drill")
    return {
        "groupId": 0,
        "netName": pad.get("net", ""),
        "layerId": pad.get("layerId", 1),
        "num": str(pad.get("number", "")),
        "centerX": round(pad["x"] / MIL_MM, 3),
        "centerY": round(-pad["y"] / MIL_MM, 3),
        "padAngle": round(float(pad.get("angle") or 0.0), 3),
        "hole": {"holeType": "ROUND", "width": round(hole["width"] / MIL_MM, 3), "height": round(hole["height"] / MIL_MM, 3)} if hole else None,
        "defaultPad": {
            "padType": "RECT" if pad.get("shape") == "rect" else "ELLIPSE",
            "width": round(pad["width"] / MIL_MM, 3),
            "height": round(pad["height"] / MIL_MM, 3),
            **({"radius": 0} if pad.get("shape") == "rect" else {}),
        },
        "specialPad": [], "padOffsetX": 0, "padOffsetY": 0, "relativeAngle": 0,
        "plated": hole is not None, "padType": "NORMAL",
        "topSolderExpansion": 2, "bottomSolderExpansion": 2,
        "topPasteExpansion": 0, "bottomPasteExpansion": 0,
        "locked": False, "zIndex": idx + 1,
        "connectMode": None, "spokeSpace": None, "spokeWidth": None,
        "spokeAngle": None, "padLen": 0,
    }


def pad_layout_key(pads: list[dict[str, Any]]) -> tuple:
    return tuple(
        (
            str(p.get("number") or ""),
            round(float(p.get("x") or 0.0), 3),
            round(float(p.get("y") or 0.0), 3),
            round(float(p.get("width") or 0.0), 3),
            round(float(p.get("height") or 0.0), 3),
            str(p.get("shape") or ""),
            round(float((p.get("drill") or {}).get("width") or 0.0), 3),
            int(p.get("layerId") or 1),
            # nets live on the pad record, so two parts may only share one
            # footprint doc when their pad nets match too
            str(p.get("net") or ""),
        )
        for p in pads
    )


def patch_footprint_pads(doc: dict[str, Any], comp: dict[str, Any]) -> None:
    """Replace every PAD record in a footprint doc with BoardIR geometry.

    The base ``.epro2`` footprints came from the schematic preview and only
    approximate the real pads (a 2.54 mm header was centred to ±1.27 mm), so a
    track that ends on a real pad centre looked disconnected in LCEDA.
    """
    pads = comp.get("pads") or []
    new_rows: list[tuple[dict[str, Any], Any]] = []
    inserted = False
    for head, payload in doc["rows"]:
        if head.get("type") == "PAD":
            if inserted:
                continue
            new_rows.extend(record("PAD", f"p{i}", pad_record_payload(p, i)) for i, p in enumerate(pads))
            inserted = True
            continue
        new_rows.append((head, payload))
    if not inserted:
        new_rows.extend(record("PAD", f"p{i}", pad_record_payload(p, i)) for i, p in enumerate(pads))
    doc["rows"] = new_rows


def clone_doc(doc: dict[str, Any], new_uuid: str) -> dict[str, Any]:
    clone = copy.deepcopy(doc)
    clone["meta"] = dict(clone.get("meta") or {})
    clone["meta"]["uuid"] = new_uuid
    user = clone["meta"].get("user")
    if isinstance(user, dict):
        clone["meta"]["user"] = {**user, "uuid": new_uuid}
    return clone


def sync_footprint_pads(docs: list[dict[str, Any]], ir: dict[str, Any],
                       refs: dict[str, dict[str, str]], fp_by_title: dict[str, str],
                       warnings: list[str]) -> dict[str, str]:
    """Return ref -> footprint doc uuid after the pads have been corrected."""
    doc_by_uuid = {str((d.get("meta") or {}).get("uuid") or ""): d for d in docs}
    groups: dict[str, list[dict[str, Any]]] = {}
    for comp in ir.get("components", []):
        ref = str(comp.get("ref") or "")
        if not ref:
            continue
        uuid = refs.get(ref, {}).get("footprint", "") or fp_by_title.get(str(comp.get("footprint") or ""), "")
        if not uuid or uuid not in doc_by_uuid:
            continue
        groups.setdefault(uuid, []).append(comp)

    override: dict[str, str] = {}
    for uuid, comps in groups.items():
        variants: dict[tuple, dict[str, Any]] = {}
        for comp in comps:
            variants.setdefault(pad_layout_key(comp.get("pads") or []), comp)
        if len(variants) <= 1:
            patch_footprint_pads(doc_by_uuid[uuid], next(iter(variants.values())))
            for comp in comps:
                override[str(comp["ref"])] = uuid
            continue
        # Same library footprint, several different pad layouts: keep the first
        # variant in place and clone a dedicated doc for each other one.
        items = list(variants.items())
        first_key, first_comp = items[0]
        patch_footprint_pads(doc_by_uuid[uuid], first_comp)
        for other in comps:
            if pad_layout_key(other.get("pads") or []) == first_key:
                override[str(other["ref"])] = uuid
        for key, comp in items[1:]:
            clone_uuid = stable_id(f"fp:{comp['ref']}:{len(docs)}")
            clone = clone_doc(doc_by_uuid[uuid], clone_uuid)
            patch_footprint_pads(clone, comp)
            docs.append(clone)
            doc_by_uuid[clone_uuid] = clone
            warnings.append(f"{comp['ref']} 的封装 `{comp.get('footprint')}` 与同封装器件焊盘/网络不同，已拆分独立封装文档")
            for other in comps:
                if pad_layout_key(other.get("pads") or []) == key:
                    override[str(other["ref"])] = clone_uuid
    return override


def write_epro2(base_text: str, ir: dict[str, Any], out_path: Path) -> dict[str, Any]:
    docs, refs = read_base(base_text)
    pcb = next((d for d in docs if dfm.doc_type(d) == "PCB"), None)
    if pcb is None:
        raise ValueError("base .epro2 没有 PCB 文档")

    # board uuid from the existing PCB META
    board_uuid = ""
    for head, payload in pcb["rows"]:
        if head.get("type") == "META" and isinstance(payload, dict):
            board_uuid = str(payload.get("board") or "")
            break

    base_layers = make_layers(pcb)
    board_w = float(ir["board"]["width"])
    board_h = float(ir["board"]["height"])
    all_pad_boxes = [box for c in ir.get("components", []) for box in component_pad_boxes(c)]
    warnings: list[str] = []
    comp_records: list[tuple[dict[str, Any], Any]] = []
    line_records: list[tuple[dict[str, Any], Any]] = []
    via_records: list[tuple[dict[str, Any], Any]] = []
    pour_records: list[tuple[dict[str, Any], Any]] = []
    pad_net_records: list[tuple[dict[str, Any], Any]] = []
    extra_fps: list[dict[str, Any]] = []

    # refs map from schematic, fallback to footprint docs by title
    fp_by_title = {}
    for doc in docs:
        if dfm.doc_type(doc) == "FOOTPRINT":
            title = str((doc.get("meta") or {}).get("uuid") or "")
            for head, payload in doc["rows"]:
                if head.get("type") == "META" and isinstance(payload, dict) and payload.get("title"):
                    fp_by_title[str(payload["title"])] = title
                    break

    # The base footprint docs came from the schematic preview and only
    # approximate the real pads; replace them with the routed geometry first,
    # then rebuild the PAD id lookup that PAD_NET points at.
    fp_override = sync_footprint_pads(docs, ir, refs, fp_by_title, warnings)

    fp_pad_ids: dict[str, dict[str, str]] = {}
    for doc in docs:
        if dfm.doc_type(doc) != "FOOTPRINT":
            continue
        uid = str((doc.get("meta") or {}).get("uuid") or "")
        fp_pad_ids[uid] = {
            str(payload.get("num") or ""): str(head.get("id") or "")
            for head, payload in doc["rows"]
            if head.get("type") == "PAD" and isinstance(payload, dict)
        }

    comp_count = 0
    for comp in ir.get("components", []):
        ref = str(comp.get("ref") or "")
        if not ref:
            continue
        comp_count += 1
        mapped = refs.get(ref, {})
        fp_uuid = fp_override.get(ref) or mapped.get("footprint", "") or fp_by_title.get(str(comp.get("footprint") or ""), "")
        if not fp_uuid:
            fp_doc = make_footprint_doc(comp, base_layers)
            fp_uuid = fp_doc["meta"]["uuid"]
            extra_fps.append(fp_doc)
            fp_pad_ids[fp_uuid] = {
                str(payload.get("num") or ""): str(head.get("id") or "")
                for head, payload in fp_doc["rows"]
                if head.get("type") == "PAD" and isinstance(payload, dict)
            }
            warnings.append(f"{ref} 在原理图里没有封装映射，已生成简化封装 {comp.get('footprint')}")

        cid = stable_id(f"pcb-comp:{ref}")
        x_mil = round(float(comp["x"]) / MIL_MM, 3)
        y_mil = round(-float(comp["y"]) / MIL_MM, 3)
        layer_id = 2 if comp.get("side") == "bottom" else 1
        comp_records.append(record("COMPONENT", cid, {
            "partitionId": "", "groupId": 0, "layerId": layer_id,
            "x": x_mil, "y": y_mil, "angle": round(float(comp.get("rotation") or 0), 3),
            "attrs": {"Unique ID": f"gge{stable_id('uid:' + ref)[:7]}"},
            "locked": bool(comp.get("locked")), "zIndex": -1,
        }))
        ref_text = comp.get("refText") or {}
        ref_pos = designator_position(comp, board_w, board_h, all_pad_boxes)
        ref_height = float((ref_pos or {}).get("h") or ref_text.get("height", 0.8))
        font_size = round(ref_height / MIL_MM, 3)
        font_size = max(20.0, min(60.0, font_size))
        attr_base = {
            "groupId": 0, "parentId": cid, "layerId": 4 if layer_id == 2 else 3,
            "keyVisible": False, "fontFamily": "default", "fontSize": font_size,
            "strokeWidth": 6, "bold": 0, "italic": 0, "origin": "LEFT_BOTTOM",
            "angle": round(float(ref_text.get("rotation") or 0), 3),
            "reverse": False, "expansion": 0, "mirror": False,
            "locked": False, "zIndex": -1, "specialColor": None,
        }
        comp_records.append(record("ATTR", cid + "f", {
            **attr_base, "x": None, "y": None, "key": "Footprint",
            "value": fp_uuid, "valueVisible": False,
        }))
        ref_pos = designator_position(comp, board_w, board_h, all_pad_boxes)
        show_ref = bool(ref_text.get("visible", True)) and not ref.upper().startswith("MH") and ref_pos is not None
        if ref_pos is None:
            # 收尾位置压焊盘、自己按八方向也找不到空位：宁可先不印，也不把字压在焊盘上。
            show_ref = False
            warnings.append(f"{ref} 位号找不到不压焊盘的位置，已隐藏")
        comp_records.append(record("ATTR", cid + "d", {
            **attr_base,
            "x": round((ref_pos or {"x": comp["x"], "y": comp["y"]})["x"] / MIL_MM, 3),
            "y": round(-(ref_pos or {"x": comp["x"], "y": comp["y"]})["y"] / MIL_MM, 3),
            "key": "Designator",
            "value": ref,
            "valueVisible": show_ref,
        }))
        dev = mapped.get("device", "")
        if dev:
            comp_records.append(record("ATTR", cid + "v", {
                **attr_base, "x": None, "y": None, "key": "Device",
                "value": dev, "valueVisible": False,
            }))
        for pad in comp.get("pads", []):
            net = str(pad.get("net") or "")
            if not net:
                continue
            pad_id = fp_pad_ids.get(fp_uuid, {}).get(str(pad.get("number") or ""))
            if not pad_id:
                warnings.append(f"{ref} 焊盘 {pad.get('number')} 找不到 PAD 记录，未写 PAD_NET")
                continue
            pad_net_records.append(record(
                "PAD_NET",
                # 真实立创工程的 PAD_NET id 是 ["PAD_NET", 器件id, 焊盘号, 网络id]，
                # payload 里再写一遍 net 名。器件id 必须用实例 id（cid），
                # 用封装 id 会让同一封装的多颗器件共用一条绑定。
                json.dumps(["PAD_NET", cid, str(pad.get("number") or ""), pad_id], ensure_ascii=False),
                {"partitionId": "", "padNet": net, "padLen": 0},
            ))

    for t in ir.get("tracks", []):
        line_records.append(record("LINE", stable_id(f"line:{len(line_records)}"), {
            "partitionId": "", "groupId": 0,
            "netName": str(t.get("net") or ""), "layerId": int(t.get("layerId") or 1),
            "startX": round(float(t["start"]["x"]) / MIL_MM, 3),
            "startY": round(-float(t["start"]["y"]) / MIL_MM, 3),
            "endX": round(float(t["end"]["x"]) / MIL_MM, 3),
            "endY": round(-float(t["end"]["y"]) / MIL_MM, 3),
            "width": round(float(t.get("width") or 0.25) / MIL_MM, 3),
            "locked": False, "zIndex": -1,
        }))

    for v in ir.get("vias", []):
        via_records.append(record("VIA", stable_id(f"via:{len(via_records)}"), {
            "partitionId": "", "groupId": 0, "netName": str(v.get("net") or ""),
            "ruleName": "", "centerX": round(float(v["x"]) / MIL_MM, 3),
            "centerY": round(-float(v["y"]) / MIL_MM, 3),
            "holeDiameter": round(float(v.get("drill") or 0.3) / MIL_MM, 3),
            "viaDiameter": round(float(v.get("diameter") or 0.6) / MIL_MM, 3),
            "viaType": "NORMAL", "topSolderExpansion": None,
            "bottomSolderExpansion": None, "locked": False, "unusedInnerLayers": [],
        }))

    for idx, p in enumerate(ir.get("pours", [])):
        path = epro2_payload(p.get("outline", []))
        if not path:
            continue
        pour_id = stable_id(f"pour:{idx}")
        pour_records.append(record("POUR", pour_id, {
            "partitionId": "", "groupId": 0, "netName": str(p.get("net") or ""),
            "layerId": int(p.get("layerId") or 1), "width": 0.2,
            "name": f"POUR{idx + 1}", "order": idx + 1, "path": path,
            "pourType": {"pourType": "SOLID", "fineness": 5.9843},
            "keepIsland": False, "locked": False, "zIndex": -1,
        }))
        # LCEDA keeps the real copper islands in POURED. An empty pourFill
        # leaves the outline hollow in the editor (no copper, ratsnest stays),
        # so the fill polygons are written for real. Fill coordinates use a
        # 10 mil unit (verified against the Pebby reference project), while
        # POUR/LINE/VIA use 1 mil.
        fill = []
        for idx_f, poly in enumerate(p.get("fill") or []):
            if len(poly) < 3:
                continue
            tokens: list[Any] = [
                round(float(poly[0]["x"]) / POUR_FILL_MM, 3),
                round(-float(poly[0]["y"]) / POUR_FILL_MM, 3),
                "L",
            ]
            for pt in poly[1:]:
                tokens.append(round(float(pt["x"]) / POUR_FILL_MM, 3))
                tokens.append(round(-float(pt["y"]) / POUR_FILL_MM, 3))
            tokens.append(round(float(poly[0]["x"]) / POUR_FILL_MM, 3))
            tokens.append(round(-float(poly[0]["y"]) / POUR_FILL_MM, 3))
            fill.append({
                "strokeWidth": 0, "fill": True, "path": [tokens],
                "id": stable_id(f"pour-fill:{pour_id}:{idx_f}"),
            })
        pour_records.append(record("POURED", f'["POURED",{json.dumps(pour_id)}]', {"pourFill": fill}))

    bw = float(ir["board"]["width"])
    bh = float(ir["board"]["height"])
    radius = float(ir["board"].get("cornerRadius") or 0)
    outline_rec = record("POLY", stable_id("board-outline"), {
        "partitionId": "", "groupId": 0, "netName": "", "layerId": 11,
        "width": 10, "path": ["R", 0, 0, round(bw / MIL_MM, 3), round(bh / MIL_MM, 3), 0, round(radius / MIL_MM, 3)],
        "locked": False, "zIndex": -1, "polyType": "BOARD_OUTLINE",
    })

    nets = [""] + sorted({str(n) for n in ir.get("nets", []) if n})
    net_records = [
        record("NET", f'["NET",{json.dumps(n, ensure_ascii=False)}]', {
            "netType": None, "specialColor": None, "retLine": True,
            "differentialName": None, "isPositiveNet": False, "equalLengthGroupName": None,
        })
        for n in nets
    ]

    pcb["rows"] = (
        [record("META", "META", {"title": "PCB1", "parent": "", "source": "", "board": board_uuid, "zIndex": None}),
         record("CANVAS", "CANVAS", {
             "originX": 0, "originY": 0, "unit": "mm",
             "gridXSize": 5, "gridYSize": 5, "snapXSize": 5, "snapYSize": 5,
             "altSnapXSize": 0.001, "altSnapYSize": 0.001,
             "gridType": "OUTLETS", "multiGridType": "NONE", "multiGridRatio": 5,
             "highlightValue": 0.5, "layerBrightness": "NORMAL",
         }),
         record("ACTIVE_LAYER", "ACTIVE_LAYER", {"layerId": 1})]
        + base_layers
        + net_records
        + comp_records
        + line_records
        + via_records
        + pour_records
        + pad_net_records
        + [outline_rec]
    )
    # ensure the PCB doc is first after BOARD, and append synthetic footprints
    docs = [d for d in docs if d is not pcb]
    board_doc = next((d for d in docs if dfm.doc_type(d) == "BOARD"), None)
    ordered = ([board_doc] if board_doc else []) + [pcb] + [d for d in docs if d is not board_doc]
    ordered.extend(extra_fps)

    # stable ticket numbers: record index inside its doc
    text_parts: list[str] = []
    ticket = 900000
    for doc in ordered:
        meta = dict(doc.get("meta") or {})
        meta["updateTime"] = meta.get("updateTime") or 0
        text_parts.append(json.dumps({"type": "DOCHEAD", "ticket": ticket}, ensure_ascii=False) + "||" + json.dumps(meta, ensure_ascii=False) + "|\n")
        ticket += 1
        for idx, (head, payload) in enumerate(doc["rows"]):
            h = {"type": head.get("type"), "ticket": idx + 1, "id": head.get("id")}
            text_parts.append(json.dumps(h, ensure_ascii=False) + "||" + json.dumps(payload, ensure_ascii=False) + "|\n")

    out_text = "".join(text_parts)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    # Preserve non-.epru entries (project2.json etc.) from the base.
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("project2.json", json.dumps({
            "title": out_path.stem, "cbb_project": False, "editorVersion": "4.1.105",
            "introduction": "", "description": "", "custom_tags": "[]",
        }, ensure_ascii=False, indent=2))
        z.writestr(f"{out_path.stem}.epru", out_text)

    return {
        "ok": True,
        "path": str(out_path),
        "components": comp_count,
        "tracks": len(line_records),
        "vias": len(via_records),
        "pours": len(pour_records),
        "warnings": warnings,
    }


def repair_silk(out_path: Path) -> dict[str, Any]:
    """Second pass: keep designators readable or hide them.

    The first placement pass reasons from BoardIR. The actual ``.epro2`` pad
    geometry can still differ by a fraction of a millimetre after rotation /
    footprint mapping, so this pass re-reads the file with the same DFM model
    that will judge it. It moves a reference to the nearest free side of its
    own pad cluster; if no side is free, it hides the text rather than print
    unreadable silk on a pad.
    """
    board = dfm.build_board(out_path)
    docs = dfm.parse_docs(dfm.read_epru_text(out_path))
    pcb = next((d for d in docs if dfm.doc_type(d) == "PCB"), None)
    if pcb is None:
        return {"moved": 0, "hidden": 0}

    attrs: dict[str, dict[str, Any]] = {}
    for head, payload in pcb["rows"]:
        if head.get("type") == "ATTR" and isinstance(payload, dict) and payload.get("key") == "Designator":
            attrs[str(payload.get("parentId") or "")] = payload

    pad_boxes = [p.box for p in board.pads]
    silk_boxes = [s.box for s in board.silks]
    comp_by_ref = {c.ref: c for c in board.components}
    moved = hidden = 0
    gap = 20.0  # mil, about 0.5 mm

    for silk in board.silks:
        comp = comp_by_ref.get(silk.ref)
        attr = attrs.get(comp.uid) if comp else None
        if comp is None or attr is None:
            continue
        if not any(dfm.rect_hit(silk.box, p.box) for p in board.pads):
            continue
        w, h = silk.box[2], silk.box[3]
        x0, y0, bw, bh = comp.box
        anchors = [
            (x0, y0 + bh + gap, "below"),
            (x0, y0 - gap - h, "above"),
            (x0 - gap - w, y0 + bh / 2 - h / 2, "left"),
            (x0 + bw + gap, y0 + bh / 2 - h / 2, "right"),
        ]
        chosen: tuple[float, float] | None = None
        for ax, ay, side in anchors:
            for step in range(0, 11):
                for sign in ((0,) if step == 0 else (-1, 1)):
                    if side in ("below", "above"):
                        x, y = ax + sign * step * 10, ay
                    else:
                        x, y = ax, ay + sign * step * 10
                    box = (x, y, w, h)
                    if x < 20 or y < 20 or x + w > board.width - 20 or y + h > board.height - 20:
                        continue
                    if any(dfm.rect_hit(box, p) for p in pad_boxes):
                        continue
                    if any(dfm.rect_hit(box, other) for other in silk_boxes if other != silk.box):
                        continue
                    chosen = (x, y)
                    break
                if chosen:
                    break
            if chosen:
                break
        if chosen:
            attr["x"], attr["y"] = round(chosen[0], 3), round(chosen[1], 3)
            moved += 1
        else:
            attr["valueVisible"] = False
            hidden += 1

    # Rewrite the PCB document in place; keep every other .epru entry as-is.
    with zipfile.ZipFile(out_path) as z:
        entries = {name: z.read(name) for name in z.namelist()}
    epru_name = next((n for n in entries if n.lower().endswith(".epru")), "")
    if not epru_name:
        return {"moved": moved, "hidden": hidden}
    parts: list[str] = []
    ticket = 900000
    for doc in docs:
        meta = dict(doc.get("meta") or {})
        parts.append(json.dumps({"type": "DOCHEAD", "ticket": ticket}, ensure_ascii=False) + "||" + json.dumps(meta, ensure_ascii=False) + "|\n")
        ticket += 1
        for idx, (head, payload) in enumerate(doc["rows"]):
            h = {"type": head.get("type"), "ticket": idx + 1, "id": head.get("id")}
            parts.append(json.dumps(h, ensure_ascii=False) + "||" + json.dumps(payload, ensure_ascii=False) + "|\n")
    entries[epru_name] = "".join(parts).encode("utf-8")
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in entries.items():
            z.writestr(name, data)
    return {"moved": moved, "hidden": hidden}


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main() -> int:
    ap = argparse.ArgumentParser(description="KiCad PCB -> BoardIR -> LCEDA .epro2")
    ap.add_argument("--pcb", required=True, help="routed .kicad_pcb")
    ap.add_argument("--base", required=True, help=".epro2 shell with schematic/footprint docs")
    ap.add_argument("--out", required=True, help="output .epro2")
    ap.add_argument("--ir", help="write board-ir.json here")
    ap.add_argument("--corner-radius", type=float, default=0.0, help="板框圆角 mm")
    args = ap.parse_args()

    pcb_path = Path(args.pcb)
    base_path = Path(args.base)
    out_path = Path(args.out)
    try:
        ir = extract_board_ir(pcb_path, corner_radius=args.corner_radius)
        if args.ir:
            ir_path = Path(args.ir)
            ir_path.parent.mkdir(parents=True, exist_ok=True)
            ir_path.write_text(json.dumps(ir, ensure_ascii=False, indent=2), encoding="utf-8")
        with zipfile.ZipFile(base_path) as z:
            names = [n for n in z.namelist() if n.lower().endswith(".epru")]
            if not names:
                raise ValueError(f"{base_path.name} 里没有 .epru")
            base_text = z.read(names[0]).decode("utf-8-sig")
        result = write_epro2(base_text, ir, out_path)
        silk = repair_silk(out_path)
        result["silkMoved"] = silk["moved"]
        result["silkHidden"] = silk["hidden"]
    except Exception as exc:
        print(f"PCB → .epro2 失败：{exc}", file=sys.stderr)
        return 2

    print(f"BoardIR: {args.ir or '(未写)'}")
    print(f".epro2 : {result['path']}")
    print(f"器件 {result['components']} / 走线 {result['tracks']} / 过孔 {result['vias']} / 铺铜 {result['pours']}")
    print(f"位号避让：移动 {result.get('silkMoved', 0)} / 隐藏 {result.get('silkHidden', 0)}")
    for w in result["warnings"]:
        print(f"! {w}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
