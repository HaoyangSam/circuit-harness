"""
给一张没布线的板补几条走线、过孔和一块 GND 铺铜，用来做「几何能不能写回 .epro2」的回归夹具。

为什么要这个夹具：布线（Freerouting）在这台机器上单步 60~90 秒且不稳定，不能进
快速门禁；可没有走线的板，「LINE/VIA 写回」这条路径就等于没测。铺铜同理——
`POUR` 与 `POURED` 的配对是线上出过事故的地方（框在、铜没了），不能只靠手工看。

用法：python make_track_fixture.py <in.kicad_pcb> <out.kicad_pcb>
输出：out.kicad_pcb（另外打印补了几条线、几个孔、铺铜有没有真的填上）
"""
from __future__ import annotations

import sys

import pcbnew

WIDTH_MM = 0.25
VIA_DIA_MM = 0.6
VIA_DRILL_MM = 0.3
POUR_INSET_MM = 0.6


def mm(v: float) -> int:
    return pcbnew.FromMM(v)


def add_gnd_pour(board, net) -> bool:
    """铺一块盖住板框（内缩 0.6mm）的 GND 铜，并尝试真的填上。
    返回是否填充成功——填充成功才说明 POURED.pourFill 那条路径被测到。"""
    bbox = board.GetBoardEdgesBoundingBox()
    inset = mm(POUR_INSET_MM)
    pts = [
        pcbnew.VECTOR2I(bbox.GetLeft() + inset, bbox.GetTop() + inset),
        pcbnew.VECTOR2I(bbox.GetRight() - inset, bbox.GetTop() + inset),
        pcbnew.VECTOR2I(bbox.GetRight() - inset, bbox.GetBottom() - inset),
        pcbnew.VECTOR2I(bbox.GetLeft() + inset, bbox.GetBottom() - inset),
    ]

    zone = pcbnew.ZONE(board)
    zone.SetLayer(pcbnew.F_Cu)
    zone.SetNet(net)
    zone.SetIsFilled(False)
    outline = zone.Outline()
    outline.NewOutline()
    for p in pts:
        outline.Append(p.x, p.y)
    board.Add(zone)

    try:
        pcbnew.ZONE_FILLER(board).Fill(board.Zones())
        return bool(zone.IsFilled())
    except Exception as e:  # 不同 KiCad 版本 API 有差异，填不上不算失败
        print(f"铺铜填充跳过：{e}", file=sys.stderr)
        return False


def main() -> int:
    if len(sys.argv) != 3:
        print("用法：make_track_fixture.py <in.kicad_pcb> <out.kicad_pcb>", file=sys.stderr)
        return 2
    src, dst = sys.argv[1], sys.argv[2]
    board = pcbnew.LoadBoard(src)

    # 找 GND 焊盘，挑两个距离最远的点，线就不会短到看不出问题
    pads = [p for p in board.GetPads() if p.GetNetname() == "GND"]
    if len(pads) < 2:
        print("板上 GND 焊盘不足 2 个，做不了夹具", file=sys.stderr)
        return 1
    best = (0, pads[0], pads[1])
    for i, a in enumerate(pads):
        for b in pads[i + 1:]:
            d = (a.GetPosition().x - b.GetPosition().x) ** 2 + (a.GetPosition().y - b.GetPosition().y) ** 2
            if d > best[0]:
                best = (d, a, b)
    _, pa, pb = best

    net = board.GetNetsByName()["GND"]
    a = pa.GetPosition()
    b = pb.GetPosition()
    mid = pcbnew.VECTOR2I((a.x + b.x) // 2, (a.y + b.y) // 2)
    # 折一下，验证「一条网络多段线」也能写回
    knee = pcbnew.VECTOR2I(mid.x, a.y)

    tracks = [(a, knee), (knee, mid), (mid, b)]
    for s, e in tracks:
        t = pcbnew.PCB_TRACK(board)
        t.SetStart(s)
        t.SetEnd(e)
        t.SetWidth(mm(WIDTH_MM))
        t.SetLayer(pcbnew.F_Cu)
        t.SetNet(net)
        board.Add(t)

    vias = [mid, knee]
    for pos in vias:
        v = pcbnew.PCB_VIA(board)
        v.SetPosition(pos)
        v.SetWidth(mm(VIA_DIA_MM))
        v.SetDrill(mm(VIA_DRILL_MM))
        v.SetLayerPair(pcbnew.F_Cu, pcbnew.B_Cu)
        v.SetNet(net)
        board.Add(v)

    filled = add_gnd_pour(board, net)
    pcbnew.SaveBoard(dst, board)
    print(
        f"夹具：{len(tracks)} 段 GND 走线、{len(vias)} 个过孔、1 块 GND 铺铜"
        f"（{'已填充' if filled else '未填充'}）-> {dst}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
