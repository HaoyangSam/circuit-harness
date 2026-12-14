#!/usr/bin/env python3
"""Render an LCEDA `.epro2` PCB to PNG so a write-back can be eyeballed
without opening the editor.

Top copper is red, bottom copper blue, pads filled, vias as rings, pour fill
shown semi-transparent, drill holes punched white – close enough to spot a
track that stops between two pads or a pour that has no fill.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, str(Path(__file__).resolve().parent))
import pcb_dfm as dfm  # noqa: E402

POUR_FILL_MM = 0.254
WIDTH_MM = 1.6


def rot(x: float, y: float, deg: float) -> tuple[float, float]:
    if not deg:
        return x, y
    a = math.radians(deg)
    c, s = math.cos(a), math.sin(a)
    return x * c - y * s, x * s + y * c


def walk(tokens):
    pts, i = [], 0
    while i < len(tokens):
        t = tokens[i]
        if isinstance(t, list):
            pts += walk(t)
            i += 1
            continue
        if isinstance(t, str):
            i += 3 if t == "ARC" else 1
            continue
        if i + 1 < len(tokens) and isinstance(tokens[i + 1], (int, float)):
            pts.append((float(tokens[i]), float(tokens[i + 1])))
            i += 2
        else:
            i += 1
    return pts


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("board")
    ap.add_argument("--out", required=True)
    ap.add_argument("--rotate", type=int, default=0, choices=(0, 90, 180, 270))
    args = ap.parse_args()

    path = Path(args.board)
    docs = dfm.parse_docs(dfm.read_epru_text(path))
    pcb = next(d for d in docs if dfm.doc_type(d) == "PCB")

    fps: dict[str, list[dict[str, Any]]] = {}
    for d in docs:
        if dfm.doc_type(d) != "FOOTPRINT":
            continue
        fps[str((d.get("meta") or {}).get("uuid") or "")] = [
            b for h, b in d["rows"] if h.get("type") == "PAD" and isinstance(b, dict)
        ]

    rows = pcb["rows"]
    attrs: dict[str, list[dict[str, Any]]] = {}
    for h, b in rows:
        if h.get("type") == "ATTR" and isinstance(b, dict):
            attrs.setdefault(str(b.get("parentId") or ""), []).append(b)

    outline: list[tuple[float, float]] = []
    for h, b in rows:
        if h.get("type") == "POLY" and isinstance(b, dict) and b.get("polyType") == "BOARD_OUTLINE":
            tokens = b.get("path") or []
            if tokens and isinstance(tokens[0], list):
                tokens = tokens[0]
            if tokens and tokens[0] == "R":
                x, y, w, h2, _, r = (float(v) for v in tokens[1:7])
                # LCEDA stores the outline as an (x, y) corner plus a positive
                # width/height that grows towards negative Y (down the screen).
                outline = [(x, y), (x + w, y), (x + w, y - h2), (x, y - h2)]
            else:
                outline = walk(tokens)
            break

    xs = [p[0] for p in outline] or [0]
    ys = [-p[1] for p in outline] or [0]  # record Y is negative downwards
    y0, y1 = min(ys), max(ys)
    x0, x1 = min(xs), max(xs)
    if x1 - x0 <= 0 or y1 - y0 <= 0:
        raise SystemExit("板框为空")
    pad_mm = 6.0
    scale = WIDTH_MM / (x1 - x0 + pad_mm) * 4  # will be recomputed below

    im_w, im_h = 1200, 1200
    scale = min((im_w - 80) / (x1 - x0), (im_h - 80) / (y1 - y0))
    ox = (im_w - (x1 - x0) * scale) / 2 - x0 * scale
    oy = (im_h - (y1 - y0) * scale) / 2 - y0 * scale

    def tp(x: float, y: float) -> tuple[float, float]:
        px, py = ox + x * scale, oy + y * scale
        return px, py

    img = Image.new("RGB", (im_w, im_h), (14, 14, 16))
    dr = ImageDraw.Draw(img, "RGBA")

    # pour fill
    for h, b in rows:
        if h.get("type") != "POURED" or not isinstance(b, dict):
            continue
        color = (255, 0, 0, 55)
        for f in (b.get("pourFill") or []):
            # POURED paths are in 10 mil units; the rest of the board is mil
            pts = [tp(p[0] * POUR_FILL_MM / 0.0254, -p[1] * POUR_FILL_MM / 0.0254)
                   for p in walk(f.get("path") or [])]
            if len(pts) >= 3:
                dr.polygon(pts, fill=color)

    # pour outline
    for h, b in rows:
        if h.get("type") == "POUR" and isinstance(b, dict):
            pts = [tp(x, -y) for x, y in walk((b.get("path") or [[]])[0])]
            if len(pts) >= 2:
                dr.line(pts + [pts[0]], fill=(255, 60, 60, 200), width=1)

    # components / pads
    for h, b in rows:
        if h.get("type") != "COMPONENT" or not isinstance(b, dict):
            continue
        uid = str(h.get("id") or "")
        my = attrs.get(uid, [])
        ref = next((str(a.get("value")) for a in my if a.get("key") == "Designator"), "?")
        fp_uuid = next((str(a.get("value")) for a in my if a.get("key") == "Footprint"), "")
        cx, cy, ang = float(b.get("x") or 0), float(b.get("y") or 0), float(b.get("angle") or 0)
        bottom = int(b.get("layerId") or 1) == 2
        for p in fps.get(fp_uuid, []):
            default = p.get("defaultPad") or {}
            w, hgt = float(default.get("width") or 0), float(default.get("height") or 0)
            if w <= 0:
                continue
            rx, ry = rot(float(p.get("centerX") or 0), float(p.get("centerY") or 0), ang)
            px, py = tp(cx + rx, -(cy + ry))
            pa = ang + float(p.get("padAngle") or 0)
            corners = []
            for sx, sy in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
                qx, qy = rot(sx * w / 2, sy * hgt / 2, -pa)
                corners.append((px + qx * scale, py + qy * scale))
            color = (0, 70, 210, 235) if bottom else (200, 25, 25, 235)
            if default.get("padType") == "ELLIPSE":
                dr.ellipse([px - w / 2 * scale, py - hgt / 2 * scale,
                            px + w / 2 * scale, py + hgt / 2 * scale], fill=color)
            else:
                dr.polygon(corners, fill=color)
            hole = p.get("hole")
            if hole:
                hr = float(hole.get("width") or 0) / 2 * scale
                dr.ellipse([px - hr, py - hr, px + hr, py + hr], fill=(150, 150, 150, 255))

    # tracks
    for h, b in rows:
        if h.get("type") != "LINE" or not isinstance(b, dict) or not b.get("netName"):
            continue
        a = tp(float(b["startX"]), -float(b["startY"]))
        c = tp(float(b["endX"]), -float(b["endY"]))
        wpx = max(1.0, float(b.get("width") or 6) * scale)
        color = (0, 90, 255, 255) if int(b.get("layerId") or 1) == 2 else (230, 30, 30, 255)
        dr.line([a, c], fill=color, width=int(round(wpx)))

    # vias
    for h, b in rows:
        if h.get("type") != "VIA" or not isinstance(b, dict):
            continue
        px, py = tp(float(b["centerX"]), -float(b["centerY"]))
        d = float(b.get("viaDiameter") or 24) / 2 * scale
        hr = float(b.get("holeDiameter") or 12) / 2 * scale
        dr.ellipse([px - d, py - d, px + d, py + d], fill=(190, 190, 190, 255))
        dr.ellipse([px - hr, py - hr, px + hr, py + hr], fill=(40, 40, 40, 255))

    # outline
    if outline:
        pts = [tp(x, -y) for x, y in outline]
        dr.line(pts + [pts[0]], fill=(255, 0, 255, 255), width=3)

    # designators
    try:
        font = ImageFont.truetype("C:/Windows/Fonts/arialbd.ttf", 22)
    except Exception:
        font = ImageFont.load_default()
    for h, b in rows:
        if h.get("type") != "ATTR" or not isinstance(b, dict):
            continue
        if b.get("key") != "Designator" or not b.get("valueVisible"):
            continue
        px, py = tp(float(b.get("x") or 0), -float(b.get("y") or 0))
        dr.text((px, py), str(b.get("value") or ""), fill=(255, 210, 60), font=font)

    img.save(args.out)
    print(f"preview: {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())