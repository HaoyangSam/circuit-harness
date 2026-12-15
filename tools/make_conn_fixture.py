#!/usr/bin/env python3
"""造两块最小的 `.epro2`，专门用来测“网络连通性”那道门禁。

一块是好的：J1.1 —— 走线 —— R1.1，5V 网络两块焊盘连成一坨。
一块是坏的：把同一根走线的终点垂直挪开 40mil，让它停在半空，
             5V 就断成两坨。

两块文件除这一个坐标外完全一样，所以门禁的判定结果只能由这一个坐标决定。
测试用，不参与出板。
"""

from __future__ import annotations

import json
import sys
import zipfile
from pathlib import Path

PAD_MIL = 20.0      # 20×20mil 焊盘，够小，40mil 一定够不着
BREAK_MIL = 40.0    # 1.016mm，肉眼能看出来的悬空


def _row(head: dict, payload: dict | None) -> str:
    body = json.dumps(payload, ensure_ascii=False) if payload is not None else ""
    return json.dumps(head, ensure_ascii=False) + "||" + body + "|"


def _doc(s: str) -> dict:
    """封装/PCB 文档的 id 就写成 `["FOOTPRINT","fp1"]` 这种裸字符串，
    json.dumps 会把它变成文件里那种 `"[\"FOOTPRINT\",\"fp1\"]"`。"""
    return {"type": "DOCHEAD", "docId": s}


def build_epru(break_it: bool, stray: bool = False) -> str:
    r1y = BREAK_MIL if break_it else 0.0
    rows: list[str] = []

    rows.append(_row(_doc("pcb-1"), {"docType": "PCB", "title": "conn-fixture",
                                     "editVersion": "4.1.105"}))
    rows.append(_row({"type": "LAYER", "id": '["LAYER",1]'},
                     {"layerType": "TOP", "layerName": "Top Layer", "use": True}))
    rows.append(_row({"type": "LAYER", "id": '["LAYER",12]'},
                     {"layerType": "MULTI", "layerName": "Multi Layer", "use": True}))

    for uid, ref, x, fp in (("e1", "J1", 0.0, "fp-j1"), ("e2", "R1", 200.0, "fp-r1")):
        rows.append(_row({"type": "COMPONENT", "id": uid},
                         {"x": x, "y": 0.0, "angle": 0, "layerId": 1, "locked": False}))
        rows.append(_row({"type": "ATTR", "id": f'["ATTR","{uid}",0]'},
                         {"parentId": uid, "key": "Designator", "value": ref,
                          "x": x, "y": -30.0, "fontSize": 45}))
        rows.append(_row({"type": "ATTR", "id": f'["ATTR","{uid}",1]'},
                         {"parentId": uid, "key": "Footprint", "value": fp}))
        rows.append(_row({"type": "PAD_NET", "id": f'["PAD_NET","{uid}","1","n5v"]'},
                         {"partitionId": "", "padNet": "5V", "padLen": 0}))

    rows.append(_row({"type": "LINE", "id": '"l1"'},
                     {"partitionId": "", "groupId": 0, "netName": "5V", "layerId": 1,
                      "startX": 0.0, "startY": 0.0, "endX": 200.0, "endY": r1y,
                      "width": 10.0, "locked": False, "zIndex": -1}))
    if stray:
        # 一段谁也不接的 5V 线头：不影响连通，但应该被 GEO-ISLAND-001 记成孤岛
        rows.append(_row({"type": "LINE", "id": '"l2"'},
                         {"partitionId": "", "groupId": 0, "netName": "5V", "layerId": 1,
                          "startX": 300.0, "startY": 100.0, "endX": 340.0, "endY": 100.0,
                          "width": 10.0, "locked": False, "zIndex": -1}))

    for fp, ref in (("fp-j1", "J1"), ("fp-r1", "R1")):
        rows.append(_row(_doc(fp), {"docType": "FOOTPRINT", "uuid": fp, "title": ref}))
        rows.append(_row({"type": "PAD", "id": f'["PAD","{fp}","1"]'},
                         {"layerId": 12, "num": "1", "centerX": 0.0, "centerY": 0.0,
                          "padAngle": 0, "hole": {"radius": 6.0},
                          "defaultPad": {"padType": "ELLIPSE", "width": PAD_MIL,
                                         "height": PAD_MIL, "radius": 0},
                          "specialPad": [], "padOffsetX": 0, "padOffsetY": 0,
                          "relativeAngle": 0, "plated": True, "padType": "NORMAL"}))
    return "\n".join(rows) + "\n"


def write(base: Path, break_it: bool, stray: bool = False) -> Path:
    base.parent.mkdir(parents=True, exist_ok=True)
    epro2 = base.with_suffix(".epro2")
    with zipfile.ZipFile(epro2, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("project2.json", json.dumps({"title": "conn-fixture"}))
        z.writestr(base.name, build_epru(break_it, stray))
    return epro2


if __name__ == "__main__":
    out = Path(sys.argv[1] if len(sys.argv) > 1 else "out/_connfix")
    print(write(out / "conn-good.epru", False))
    print(write(out / "conn-broken.epru", True))
    # 连通没问题的板 + 一段谁也不接的线头：用来单独验孤岛计数
    print(write(out / "conn-island.epru", False, stray=True))