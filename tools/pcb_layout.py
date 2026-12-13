# -*- coding: utf-8 -*-
"""
用 KiCad 自带的 pcbnew 建板、放官方封装、分配网络并导出 Specctra DSN。
不自己画焊盘：所有封装都从 KiCad 官方库加载。

用法：python pcb_layout.py spec.json out.kicad_pcb out.dsn
spec.json: {
  "width": 80,
  "components": [
    {"ref": "U1", "footprint": "Package_QFP:LQFP-48_7x7mm_P0.5mm",
     "pads": {"1": "GND", "2": "3V3"}}
  ]
}
"""
import json
import os
import sys

import pcbnew

FP_ROOT = r"C:\Program Files\KiCad\10.0\share\kicad\footprints"
MM = pcbnew.FromMM


def load_footprint(lib_name: str):
    """lib_name 形如 Resistor_SMD:R_0402_1005Metric"""
    lib, name = lib_name.split(":", 1)
    lib_dir = os.path.join(FP_ROOT, lib + ".pretty")
    if not os.path.isdir(lib_dir):
        raise RuntimeError("封装库不存在: " + lib_dir)
    fp = pcbnew.FootprintLoad(lib_dir, name)
    if fp is None:
        raise RuntimeError("封装未找到: " + lib_name)
    return fp


def ensure_net(board, name):
    net = board.FindNet(name)
    if net is not None:
        return net
    net = pcbnew.NETINFO_ITEM(board, name)
    board.Add(net)
    return net


def add_outline(board, w_mm, h_mm):
    pts = [(0, 0), (w_mm, 0), (w_mm, h_mm), (0, h_mm)]
    for i in range(4):
        seg = pcbnew.PCB_SHAPE(board)
        seg.SetShape(pcbnew.SHAPE_T_SEGMENT)
        seg.SetStart(pcbnew.VECTOR2I(MM(pts[i][0]), MM(pts[i][1])))
        seg.SetEnd(pcbnew.VECTOR2I(MM(pts[(i + 1) % 4][0]), MM(pts[(i + 1) % 4][1])))
        seg.SetLayer(pcbnew.Edge_Cuts)
        seg.SetWidth(MM(0.15))
        board.Add(seg)


def main():
    spec_path, pcb_path, dsn_path = sys.argv[1], sys.argv[2], sys.argv[3]
    spec = json.load(open(spec_path, encoding="utf-8"))

    board = pcbnew.NewBoard(pcb_path)
    board.SetCopperLayerCount(2)

    placed = []
    for c in spec["components"]:
        fp = load_footprint(c["footprint"])
        fp.SetReference(c["ref"])
        board.Add(fp)
        placed.append((c, fp))

    # 规则化布局：按尺寸从大到小做货架式排布，连接器贴边
    margin = 5.0
    gap = 2.0
    row_gap = 3.0
    board_w = float(spec.get("width", 80))
    usable = board_w - 2 * margin

    def size_mm(fp):
        bb = fp.GetBoundingBox()
        return bb.GetWidth() / 1e6, bb.GetHeight() / 1e6

    order = sorted(placed, key=lambda t: -(size_mm(t[1])[0] * size_mm(t[1])[1]))
    x_cursor = margin
    y_cursor = margin
    row_h = 0.0
    for c, fp in order:
        w, h = size_mm(fp)
        if x_cursor + w > margin + usable and x_cursor > margin:
            x_cursor = margin
            y_cursor += row_h + row_gap
            row_h = 0.0
        # 封装原点可能在焊盘中心，按 bbox 左上角对齐
        bb = fp.GetBoundingBox()
        off_x = (fp.GetPosition().x - bb.GetX()) / 1e6
        off_y = (fp.GetPosition().y - bb.GetY()) / 1e6
        fp.SetPosition(pcbnew.VECTOR2I(MM(x_cursor + off_x), MM(y_cursor + off_y)))
        x_cursor += w + gap
        row_h = max(row_h, h)

    board_h = y_cursor + row_h + margin

    # 分配网络
    for c, fp in placed:
        for pad in fp.Pads():
            name = c.get("pads", {}).get(pad.GetNumber())
            if name:
                pad.SetNet(ensure_net(board, name))

    add_outline(board, board_w, board_h)
    pcbnew.SaveBoard(pcb_path, board)
    pcbnew.ExportSpecctraDSN(board, dsn_path)

    print("components:", len(placed))
    print("board_mm:", round(board_w, 1), "x", round(board_h, 1))
    print("pcb:", pcb_path)
    print("dsn:", dsn_path)


if __name__ == "__main__":
    main()
