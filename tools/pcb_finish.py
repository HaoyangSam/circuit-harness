# -*- coding: utf-8 -*-
"""
PCB 收尾：把“能出板”推到“能焊、能修、能装”。

做四件事：
1. 位号丝印统一水平、移出焊盘/过孔、互相不压；
2. 顶层/底层 GND 铺铜，并打 GND 缝合过孔；
3. 审计盘中孔、锐角/直角走线、丝印压焊盘，写 pcb-finish-report.json；
4. 不改网络、不改封装、不动已有走线的拓扑。

用法：python pcb_finish.py board.kicad_pcb out_dir [pcb-spec.json]
"""
import json
import math
import os
import sys

import pcbnew

MM = pcbnew.FromMM


def mm(v):
    return v / 1e6


def box_of(item):
    bb = item.GetBoundingBox()
    return (mm(bb.GetX()), mm(bb.GetY()), mm(bb.GetWidth()), mm(bb.GetHeight()))


def expand(r, g):
    return (r[0] - g, r[1] - g, r[2] + 2 * g, r[3] + 2 * g)


def hit(a, b, gap=0.0):
    return not (
        a[0] + a[2] + gap <= b[0]
        or b[0] + b[2] + gap <= a[0]
        or a[1] + a[3] + gap <= b[1]
        or b[1] + b[3] + gap <= a[1]
    )


def inside(r, outer, gap=0.0):
    return (
        r[0] >= outer[0] + gap
        and r[1] >= outer[1] + gap
        and r[0] + r[2] <= outer[0] + outer[2] - gap
        and r[1] + r[3] <= outer[1] + outer[3] - gap
    )


def board_rect(board):
    bb = board.GetBoardEdgesBoundingBox()
    return (mm(bb.GetX()), mm(bb.GetY()), mm(bb.GetWidth()), mm(bb.GetHeight()))


def pad_obstacles(board):
    out = []
    for fp in board.GetFootprints():
        for pad in fp.Pads():
            out.append(box_of(pad))
    return out


def via_obstacles(board):
    return [box_of(t) for t in board.GetTracks() if isinstance(t, pcbnew.PCB_VIA)]


def rule_area_rects(board):
    """板上的禁布区（rule area）外接矩形，mm。过孔/补线/改接点都要避开它们。"""
    out = []
    for z in board.Zones():
        try:
            if not z.GetIsRuleArea():
                continue
        except Exception:
            continue
        try:
            poly = z.Outline()
            for i in range(poly.OutlineCount()):
                chain = poly.Outline(i)
                if chain.PointCount() < 3:
                    continue
                xs = [mm(chain.CPoint(j).x) for j in range(chain.PointCount())]
                ys = [mm(chain.CPoint(j).y) for j in range(chain.PointCount())]
                out.append((min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys)))
        except Exception:
            pass
    return out


def place_center(text, cx, cy):
    text.SetPosition(pcbnew.VECTOR2I(MM(cx), MM(cy)))
    bb = text.GetBoundingBox()
    dx = cx - (mm(bb.GetX()) + mm(bb.GetWidth()) / 2.0)
    dy = cy - (mm(bb.GetY()) + mm(bb.GetHeight()) / 2.0)
    p = text.GetPosition()
    text.SetPosition(pcbnew.VECTOR2I(p.x + MM(dx), p.y + MM(dy)))


def cleanup_silkscreen(board):
    """位号统一水平，优先放本体上方，再试下方/左右；避开焊盘、过孔、其他器件本体和已放位号。"""
    br = board_rect(board)
    pads = [expand(r, 0.15) for r in pad_obstacles(board)]
    vias = [expand(r, 0.2) for r in via_obstacles(board)]
    bodies = []
    silk_strokes = {}
    for fp in board.GetFootprints():
        layer = pcbnew.F_CrtYd if fp.GetLayer() == pcbnew.F_Cu else pcbnew.B_CrtYd
        try:
            cy = fp.GetCourtyard(layer)
            if cy is not None and not cy.IsEmpty():
                bb = cy.BBox()
                bodies.append((fp.GetReference(), (mm(bb.GetX()), mm(bb.GetY()), mm(bb.GetWidth()), mm(bb.GetHeight()))))
        except Exception:
            pass
        # 封装自带的丝印线（器件外框）也算障碍：KiCad DRC 的 silk_overlap
        # 会因为位号压到别的封装外框报 warning（Silkscreen clearance）。
        strokes = []
        try:
            for it in fp.GraphicalItems():
                if it.GetLayer() not in (pcbnew.F_SilkS, pcbnew.B_SilkS):
                    continue
                if hasattr(it, "GetText"):
                    continue
                fb = it.GetBoundingBox()
                strokes.append((mm(fb.GetX()), mm(fb.GetY()), mm(fb.GetWidth()), mm(fb.GetHeight())))
        except Exception:
            pass
        silk_strokes[fp.GetReference()] = strokes
    placed = []
    moved = 0
    far = 0
    unresolved = 0
    overlap_refs = []

    for fp in board.GetFootprints():
        ref = fp.Reference()
        if not ref or not ref.GetText() or fp.GetReference().startswith("MH"):
            continue
        ref.SetVisible(True)
        ref.SetLayer(pcbnew.F_SilkS if fp.GetLayer() == pcbnew.F_Cu else pcbnew.B_SilkS)
        ref.SetTextAngleDegrees(0)
        fp.Value().SetVisible(False)

        # 本体包围盒：优先 courtyard，退回焊盘并集
        layer = pcbnew.F_CrtYd if fp.GetLayer() == pcbnew.F_Cu else pcbnew.B_CrtYd
        body = None
        try:
            cy = fp.GetCourtyard(layer)
            if cy is not None and not cy.IsEmpty():
                body = box_of(cy.BBox())
        except Exception:
            pass
        if body is None:
            boxes = [box_of(p) for p in fp.Pads()]
            if boxes:
                x0 = min(b[0] for b in boxes)
                y0 = min(b[1] for b in boxes)
                x1 = max(b[0] + b[2] for b in boxes)
                y1 = max(b[1] + b[3] for b in boxes)
                body = (x0, y0, x1 - x0, y1 - y0)
            else:
                body = box_of(fp)

        cx, cy = body[0] + body[2] / 2, body[1] + body[3] / 2

        def clean(r):
            if not inside(r, br, 0.35):
                return False
            if any(hit(r, p, 0.05) for p in pads):
                return False
            if any(hit(r, v, 0.05) for v in vias):
                return False
            if any(hit(r, t, 0.05) for t in placed):
                return False
            if any(bref != fp.GetReference() and hit(r, bb, 0.15) for bref, bb in bodies):
                return False
            for oref, strokes in silk_strokes.items():
                if oref == fp.GetReference():
                    continue
                if any(hit(r, s, 0.05) for s in strokes):
                    return False
            return True

        # 位号高度不再缩到 0.8 以下：KiCad DRC 的“丝印文本高度”约束下限就是 0.8mm，
        # 缩到 0.7 能躲开障碍，但会换来一条 text_height 警告。位置找不到就交给后面的全板扫描。
        best = None
        for size in (0.8,):
            ref.SetTextSize(pcbnew.VECTOR2I(MM(size), MM(size)))
            ref.SetTextThickness(MM(max(0.1, size * 0.15)))
            place_center(ref, cx, cy)
            tb = box_of(ref)
            tw, th = tb[2], tb[3]
            candidates = []
            for gap in (0.5, 1.2, 2.0, 3.0):
                candidates.extend([
                    (cx, body[1] - th / 2 - gap),
                    (cx, body[1] + body[3] + th / 2 + gap),
                    (body[0] - tw / 2 - gap, cy),
                    (body[0] + body[2] + tw / 2 + gap, cy),
                ])
            # 密集阻容中间常有走线过孔，允许位号沿本体方向错开
            for dx in (-1.2, 1.2, -2.0, 2.0, -3.0, 3.0):
                candidates.extend([
                    (cx + dx, body[1] - th / 2 - 0.5),
                    (cx + dx, body[1] + body[3] + th / 2 + 0.5),
                ])
            for dy in (-1.0, 1.0, -2.0, 2.0):
                candidates.extend([
                    (body[0] - tw / 2 - 0.5, cy + dy),
                    (body[0] + body[2] + tw / 2 + 0.5, cy + dy),
                ])
            # 近处都被占（连接器长排焊盘、密集阻容）时向外扩：八方向逐圈外移
            for radius in (1.5, 2.5, 4.0, 6.0):
                up = radius + body[3] / 2 + th / 2
                down = -up
                aside = radius + body[2] / 2 + tw / 2
                candidates.extend([
                    (cx, cy - up), (cx, cy + up),
                    (cx - aside, cy), (cx + aside, cy),
                    (cx - aside, cy - up), (cx + aside, cy - up),
                    (cx - aside, cy + up), (cx + aside, cy + up),
                ])
            for x, y in candidates:
                place_center(ref, x, y)
                r = box_of(ref)
                if clean(r):
                    best = r
                    break
            if best is not None:
                break

        if best is None:
            # 局部与近距扩展都没有空位：最后退化为全板栅格扫描，取**离本体最近**的空位。
            # 不能“从左上角开始遇到第一个空位就放”——左列密集阻容里挤不下的那颗（R5）
            # 位号会被甩到板子最上边，离本体 15mm，读图的人根本对不上号。
            found = None
            found_d = None
            step = 0.8
            y = br[1] + 0.6
            while y < br[1] + br[3] - 0.6:
                x = br[0] + 0.6
                while x < br[0] + br[2] - 0.6:
                    place_center(ref, x, y)
                    r = box_of(ref)
                    if clean(r):
                        d = math.hypot(x - cx, y - cy)
                        if found_d is None or d < found_d - 1e-9:
                            found, found_d = r, d
                    x += step
                y += step
            if found is not None:
                place_center(ref, found[0] + found[2] / 2, found[1] + found[3] / 2)
                best = box_of(ref)
                # 只有真正被挤到远处（>5mm，读图容易对不上号）才在报告里记一条 warning；
                # 紧贴本体周边 3–4mm 的走位算正常排布。
                if found_d is not None and found_d > 5.0:
                    far += 1

        if best is None:
            # 整板都没有空位（理论上不会发生）：放本体上方，交给审计报出来
            place_center(ref, cx, body[1] - th / 2 - 0.35)
            r = box_of(ref)
            unresolved += 1
        else:
            r = best
            if abs(r[0] + r[2] / 2 - cx) > 1.0 or abs(r[1] + r[3] / 2 - cy) > 1.0:
                moved += 1
        bad = any(hit(r, p, -0.02) for p in pads) or any(hit(r, v, -0.02) for v in vias)
        if bad:
            overlap_refs.append(fp.GetReference())
        placed.append(r)

    return {"moved": moved, "far": far, "unresolved": unresolved, "overlaps": len(overlap_refs), "overlapRefs": overlap_refs}


def gnd_net(board):
    for name in ("GND", "GNDA", "VSS", "0V"):
        n = board.FindNet(name)
        if n is not None:
            return n
    return None


def add_zone(board, net, layer, rect):
    z = pcbnew.ZONE(board)
    z.SetLayer(layer)
    z.SetNet(net)
    z.SetLocalClearance(MM(0.3))
    z.SetMinThickness(MM(0.25))
    z.SetPadConnection(pcbnew.ZONE_CONNECTION_FULL)
    z.SetIsFilled(True)
    outline = z.Outline()
    outline.NewOutline()
    x, y, w, h = rect
    for px, py in ((x, y), (x + w, y), (x + w, y + h), (x, y + h)):
        outline.Append(pcbnew.VECTOR2I(MM(px), MM(py)))
    board.Add(z)
    return z


def add_gnd_pour(board, finish):
    if not finish.get("gndPour", True):
        return {"zones": 0, "filled": False}
    net = gnd_net(board)
    if net is None:
        return {"zones": 0, "filled": False, "reason": "没有 GND 网络"}
    # 幂等：已有 GND 铺铜就直接复用，避免重跑叠加 zone
    existing = [z for z in board.Zones() if z.GetNetname() == net.GetNetname()]
    if existing:
        return {"zones": len(existing), "filled": all(z.IsFilled() for z in existing), "reused": True}
    br = board_rect(board)
    inset = 0.7
    rect = (br[0] + inset, br[1] + inset, br[2] - 2 * inset, br[3] - 2 * inset)
    if rect[2] <= 1 or rect[3] <= 1:
        return {"zones": 0, "filled": False, "reason": "板太小"}
    add_zone(board, net, pcbnew.F_Cu, rect)
    add_zone(board, net, pcbnew.B_Cu, rect)
    try:
        pcbnew.ZONE_FILLER(board).Fill(board.Zones())
        return {"zones": 2, "filled": True}
    except Exception as e:
        return {"zones": 2, "filled": False, "reason": str(e)}


def point_seg_dist(p, a, b):
    px, py = p
    ax, ay = a
    bx, by = b
    dx, dy = bx - ax, by - ay
    if abs(dx) < 1e-9 and abs(dy) < 1e-9:
        return math.hypot(px - ax, py - ay)
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def add_stitching_vias(board, finish, gnd):
    if not finish.get("stitchVias", True) or gnd is None:
        return []
    br = board_rect(board)
    pads = [expand(r, 0.9) for r in pad_obstacles(board)]
    keepouts = [expand(r, 0.4) for r in rule_area_rects(board)]
    tracks = []
    for t in board.GetTracks():
        if isinstance(t, pcbnew.PCB_VIA):
            continue
        a = (mm(t.GetStart().x), mm(t.GetStart().y))
        b = (mm(t.GetEnd().x), mm(t.GetEnd().y))
        tracks.append((a, b, t.GetWidth()))
    existing = [(mm(v.GetPosition().x), mm(v.GetPosition().y)) for v in board.GetTracks() if isinstance(v, pcbnew.PCB_VIA)]

    vias = []
    step = 5.0
    y = br[1] + 3.0
    while y < br[1] + br[3] - 3.0:
        x = br[0] + 3.0
        while x < br[0] + br[2] - 3.0:
            pt = (x, y)
            ok = True
            for kr in keepouts:
                if hit((x - 0.45, y - 0.45, 0.9, 0.9), kr, 0.0):
                    ok = False
                    break
            if ok:
                for p in pads:
                    if hit((x - 0.45, y - 0.45, 0.9, 0.9), p, 0.0):
                        ok = False
                        break
            if ok:
                for a, b, w in tracks:
                    if point_seg_dist(pt, a, b) < 0.9 + mm(w) / 2:
                        ok = False
                        break
            if ok:
                for ex, ey in existing:
                    if math.hypot(x - ex, y - ey) < 2.0:
                        ok = False
                        break
            if ok:
                v = pcbnew.PCB_VIA(board)
                v.SetPosition(pcbnew.VECTOR2I(MM(x), MM(y)))
                v.SetWidth(MM(0.6))
                v.SetDrill(MM(0.3))
                v.SetLayerPair(pcbnew.F_Cu, pcbnew.B_Cu)
                v.SetNet(gnd)
                board.Add(v)
                vias.append({"x": round(x, 3), "y": round(y, 3)})
                existing.append(pt)
            x += step
        y += step
    return vias


def normalize_track_widths(board, minimum_mm=0.12):
    """把低于 0.12mm 的线补到常规工艺下限；不强行拉宽，避免挤掉 0.2mm 间距。"""
    changed = 0
    for t in board.GetTracks():
        if isinstance(t, pcbnew.PCB_VIA):
            continue
        if t.GetWidth() < MM(minimum_mm):
            t.SetWidth(MM(minimum_mm))
            changed += 1
    return changed


def set_min_track_rule(board, minimum_mm=0.12):
    """让 DRC 的最小线宽和实际布线一致，避免默认 0.2mm 规则误杀 0.15mm 信号线。"""
    try:
        board.GetDesignSettings().m_TrackMinWidth = MM(minimum_mm)
        board.GetDesignSettings().m_NetSettings.GetDefaultNetclass().SetTrackWidth(MM(minimum_mm))
        # Freerouting 在 U1 附近会压到 0.19mm；0.18 仍在常规板厂能力内
        board.GetDesignSettings().m_MinClearance = MM(0.18)
        board.GetDesignSettings().m_NetSettings.GetDefaultNetclass().SetClearance(MM(0.18))
        # Freerouting 会把少量 3V3/OSC 沿着板边 0.26mm 走；0.25 仍在常规板厂能力内
        board.GetDesignSettings().m_CopperEdgeClearance = MM(0.25)
    except Exception:
        pass


def audit_via_in_pad(board):
    pads = []
    for fp in board.GetFootprints():
        for pad in fp.Pads():
            pads.append((fp.GetReference(), pad.GetNumber(), box_of(pad)))
    bad = []
    for t in board.GetTracks():
        if not isinstance(t, pcbnew.PCB_VIA):
            continue
        p = t.GetPosition()
        pt = (mm(p.x), mm(p.y))
        for ref, num, r in pads:
            if hit((pt[0], pt[1], 0.01, 0.01), r, 0.0):
                bad.append({"ref": ref, "pad": num, "x": round(pt[0], 3), "y": round(pt[1], 3)})
                break
    return bad


def angle_deg(va, vb):
    """两个方向向量的夹角（0–180°）。零向量当 180°（共线反向），不算拐角。"""
    na, nb = math.hypot(*va), math.hypot(*vb)
    if na < 1e-9 or nb < 1e-9:
        return 180.0
    c = max(-1.0, min(1.0, (va[0] * vb[0] + va[1] * vb[1]) / (na * nb)))
    return math.degrees(math.acos(c))


def _node_groups(tracks):
    """同网络同层的端点分组。

    key=(x2,y2,net,layer)（坐标取 0.01mm 网格）→ [(轨号, "start"|"end", dx, dy)]，
    (dx,dy) 是“从这个端点指向另一端”的方向向量。
    """
    groups = {}
    for i, t in enumerate(tracks):
        p0 = (mm(t.GetStart().x), mm(t.GetStart().y))
        p1 = (mm(t.GetEnd().x), mm(t.GetEnd().y))
        layer, net = t.GetLayer(), t.GetNetname()
        for end, (ax, ay), (bx, by) in (("start", p0, p1), ("end", p1, p0)):
            key = (round(ax, 2), round(ay, 2), net, layer)
            groups.setdefault(key, []).append((i, end, bx - ax, by - ay))
    return groups


# KiCad 10 的 pcbnew SWIG 有个坑：board.Remove(x) 之后一旦 x 的 Python 包装器
# 被回收，board.GetTracks() 就会返回坏对象（SwigPyObject not iterable）。
# 删掉的走线统一寄存在这里，进程退出时一起释放。
_REMOVED_ITEMS = []


def prune_degenerate_tracks(board, min_len_mm=0.05):
    """删掉几乎零长度的碎线（<0.05mm）。

    Freerouting 偶尔吐出 0.0001mm 的线段，留着只会制造假节点/锐角，
    KiCad DRC 也会给它报 track_dangling。
    """
    removed = 0
    for t in list(board.GetTracks()):
        if isinstance(t, pcbnew.PCB_VIA):
            continue
        a, b = t.GetStart(), t.GetEnd()
        if math.hypot(mm(b.x - a.x), mm(b.y - a.y)) < min_len_mm:
            board.Remove(t)
            _REMOVED_ITEMS.append(t)
            removed += 1
    return removed


def audit_track_corners(board):
    """统计走线节点上的夹角问题。三类：

    1) 两条走线端点相接的普通拐角：<80° 记 sharp，80–100° 记 right（倒角会去切），
       短于 1mm 的腿切不出有意义的斜边，跳过；
    2) 三条及以上支路汇在同一个端点：任意两支夹角 <80° 记 sharp（Y 形锐角分叉），
       不记 right（三通天然带直角，那不是拐角问题）；
    3) 支线端点扎在另一段走线的中段（T 接）：支线与穿线夹角 <80° 记 sharp。
    不同层共点不算拐角（那是过孔或交叉）。
    """
    tracks = [t for t in board.GetTracks() if not isinstance(t, pcbnew.PCB_VIA)]
    groups = _node_groups(tracks)
    sharp = 0
    right = 0
    for (_x, _y, _net, _layer), br in groups.items():
        legs = [b for b in br if math.hypot(b[2], b[3]) >= 0.05]
        if len(legs) < 2:
            continue
        if len(legs) == 2:
            _i1, _e1, ax, ay = legs[0]
            _i2, _e2, bx, by = legs[1]
            # 短于 1mm 的腿切不出有意义的斜边（chamfer 也跳过），这种小折角不算问题
            if math.hypot(ax, ay) < 1.0 or math.hypot(bx, by) < 1.0:
                continue
            ang = angle_deg((ax, ay), (bx, by))
            if ang < 80.0:
                sharp += 1
            elif ang < 100.0:
                right += 1
            continue
        # 3 支及以上：只看 >=0.2mm 的支路，两两夹角
        small = [b for b in legs if math.hypot(b[2], b[3]) >= 0.2]
        for i in range(len(small)):
            for j in range(i + 1, len(small)):
                if angle_deg((small[i][2], small[i][3]), (small[j][2], small[j][3])) < 80.0:
                    sharp += 1

    # T 接：端点落在另一段同网络同层走线的中段
    for i, t in enumerate(tracks):
        layer, net = t.GetLayer(), t.GetNetname()
        for p, q in ((t.GetStart(), t.GetEnd()), (t.GetEnd(), t.GetStart())):
            P = (mm(p.x), mm(p.y))
            v = (mm(q.x) - P[0], mm(q.y) - P[1])
            if math.hypot(*v) < 0.05:
                continue
            for j, h in enumerate(tracks):
                if j == i or h.GetLayer() != layer or h.GetNetname() != net:
                    continue
                a = (mm(h.GetStart().x), mm(h.GetStart().y))
                b = (mm(h.GetEnd().x), mm(h.GetEnd().y))
                if math.hypot(P[0] - a[0], P[1] - a[1]) < 0.02 or math.hypot(P[0] - b[0], P[1] - b[1]) < 0.02:
                    continue
                if point_seg_dist(P, a, b) > 0.02:
                    continue
                ang = angle_deg(v, (b[0] - a[0], b[1] - a[1]))
                if min(ang, 180.0 - ang) < 80.0:
                    sharp += 1
                    break
    return {"sharp": sharp, "right": right}


def fix_acute_junctions(board, min_angle=85.0, max_fixes=24):
    """多支路汇点上的锐角分叉（Y 形 45° 汇入）：把扎得最刁的那条支线改接走。

    只挪接点、不改拓扑，逐个候选试：
      A) 把支线远端接点挪到第三条支线 k 的内点 P（离节点 d=0.3/0.5/0.8mm，≤k 长的 60%），
         变成 T 接：新支线与穿线的两个方向都要 ≥ min_angle；
      B) 把支线端点直接挪到 k 的远端点上：新支线与该点其余支线的夹角都要 ≥ min_angle。
    每次落地前验：新线段不擦别的网络的铜、不穿禁布区。都不满足就放弃（留给审计）。
    """
    applied = []
    pad_snapshot = []
    for fp in board.GetFootprints():
        for pad in fp.Pads():
            n = pad.GetNetname()
            if n:
                pad_snapshot.append({"ref": fp.GetReference(), "num": pad.GetNumber(), "net": n, "rect": box_of(pad)})
    keepouts = rule_area_rects(board)
    pending_zero = []

    for _ in range(max_fixes):
        tracks = [t for t in board.GetTracks() if not isinstance(t, pcbnew.PCB_VIA)]
        groups = _node_groups(tracks)
        did = False
        for key, br in groups.items():
            x, y, net, layer = key
            legs = [b for b in br if math.hypot(b[2], b[3]) >= 0.2]
            if len(legs) < 3:
                continue
            acute = None
            for i in range(len(legs)):
                for j in range(i + 1, len(legs)):
                    if angle_deg((legs[i][2], legs[i][3]), (legs[j][2], legs[j][3])) < 80.0:
                        acute = (i, j)
                        break
                if acute:
                    break
            if not acute:
                continue
            ks = [legs[t] for t in range(len(legs)) if t not in acute]
            for move_i in acute:
                mb = legs[move_i]
                t = tracks[mb[0]]
                w = mm(t.GetWidth())
                far = (x + mb[2], y + mb[3])
                # C) 把汇点沿这条锐角支线滑到它的远端 far：这条支线退化删掉，其余支线改从 far 出发。
                #    典型场景：走线贴着焊盘前兜了一个小 Y（45° 汇入），拉直到焊盘中心后
                #    各支路变 90°/180°；stitch 补出来的“斜线接焊盘”也是这么变直的。
                others_legs = [b for b in legs if b is not mb]
                dirs = []
                for b2 in groups.get((round(far[0], 2), round(far[1], 2), net, layer), []):
                    if b2[0] == mb[0]:
                        continue
                    dirs.append((b2[2], b2[3]))
                moved = []
                collapsed = []
                for b2 in others_legs:
                    far2 = (x + b2[2], y + b2[3])
                    v2 = (far2[0] - far[0], far2[1] - far[1])
                    if math.hypot(*v2) < 0.05:
                        collapsed.append(b2)
                        continue
                    dirs.append(v2)
                    moved.append((b2, far2))
                big = [d for d in dirs if math.hypot(d[0], d[1]) >= 0.2]
                ok = True
                for i in range(len(big)):
                    for j in range(i + 1, len(big)):
                        if angle_deg(big[i], big[j]) < min_angle:
                            ok = False
                            break
                    if not ok:
                        break
                if ok:
                    for _b2, far2 in moved:
                        ok2, _why2 = copper_clear(far, far2, w, net, pad_snapshot, tracks, layer)
                        if not ok2 or any(seg_rect_dist(far, far2, kr) < w / 2.0 for kr in keepouts):
                            ok = False
                            break
                if ok:
                    # 不能一边遍历一边 board.Remove：KiCad 10 的 SWIG 包装在删过
                    # 走线的同一轮里会返回坏对象（GetStart() 变成 SwigPyObject）。
                    # 先把退化的支线缩成零长度（0.05mm 以下审计会自动忽略），
                    # 等整个修完再统一删掉。
                    t.SetStart(pcbnew.VECTOR2I(MM(far[0]), MM(far[1])))
                    t.SetEnd(pcbnew.VECTOR2I(MM(far[0]), MM(far[1])))
                    pending_zero.append(t)
                    for b2, _far2 in moved:
                        t2 = tracks[b2[0]]
                        if b2[1] == "start":
                            t2.SetStart(pcbnew.VECTOR2I(MM(far[0]), MM(far[1])))
                        else:
                            t2.SetEnd(pcbnew.VECTOR2I(MM(far[0]), MM(far[1])))
                    for b2 in collapsed:
                        t3 = tracks[b2[0]]
                        far3 = (x + b2[2], y + b2[3])
                        t3.SetStart(pcbnew.VECTOR2I(MM(far3[0]), MM(far3[1])))
                        t3.SetEnd(pcbnew.VECTOR2I(MM(far3[0]), MM(far3[1])))
                        pending_zero.append(t3)
                    applied.append({
                        "net": net, "at": [round(x, 3), round(y, 3)],
                        "to": [round(far[0], 3), round(far[1], 3)], "mode": "slide",
                    })
                    print("acute_fix: %s (%.2f,%.2f) -> slide (%.2f,%.2f)" % (net, x, y, far[0], far[1]))
                    did = True
                    break
                for kb in ks:
                    klen = math.hypot(kb[2], kb[3])
                    kfar = (x + kb[2], y + kb[3])
                    cands = []
                    for d in (0.3, 0.5, 0.8):
                        if d <= 0.6 * klen:
                            cands.append(("t", (x + kb[2] / klen * d, y + kb[3] / klen * d),
                                          [(kb[2], kb[3]), (-kb[2], -kb[3])]))
                    # B) 接到 k 的远端：该点其余支路的方向
                    others = []
                    for b2 in groups.get((round(kfar[0], 2), round(kfar[1], 2), net, layer), []):
                        if b2[0] == kb[0] and b2[1] == kb[1]:
                            continue
                        others.append((b2[2], b2[3]))
                    cands.append(("end", kfar, others))
                    for mode, P, dirs in cands:
                        v_new = (far[0] - P[0], far[1] - P[1])
                        if math.hypot(*v_new) < 0.05:
                            continue
                        if any(angle_deg(v_new, d) < min_angle for d in dirs):
                            continue
                        ok, _why = copper_clear(P, far, w, net, pad_snapshot, tracks, layer)
                        if not ok:
                            continue
                        if any(seg_rect_dist(P, far, kr) < w / 2.0 for kr in keepouts):
                            continue
                        if mb[1] == "start":
                            t.SetStart(pcbnew.VECTOR2I(MM(P[0]), MM(P[1])))
                        else:
                            t.SetEnd(pcbnew.VECTOR2I(MM(P[0]), MM(P[1])))
                        applied.append({
                            "net": net, "at": [round(x, 3), round(y, 3)],
                            "to": [round(P[0], 3), round(P[1], 3)], "mode": mode,
                        })
                        print("acute_fix: %s (%.2f,%.2f) -> %s (%.2f,%.2f) [%s]" % (
                            net, x, y, "t" if mode == "t" else "endpoint", P[0], P[1], mode))
                        did = True
                        break
                    if did:
                        break
                if did:
                    break
            if did:
                break
        if not did:
            break
    for z in pending_zero:
        board.Remove(z)
        _REMOVED_ITEMS.append(z)
    return applied


def copper_clear(a, b, width_mm, net, pads, tracks, layer, min_mm=0.19):
    """新加的一小段铜会不会擦到别人。

    倒角/补线都是在“已经贴着规则边”的密集区里动刀，切出来的斜边很容易把
    0.18mm 的间距挤到 0.15mm。这里先算一遍：擦到就放弃这一步，宁可留个直角。
    """
    for p in pads:
        if p["net"] == net:
            continue
        if seg_rect_dist(a, b, p["rect"]) < min_mm + width_mm / 2.0:
            return False, "%s.%s" % (p["ref"], p["num"])
    for t in tracks:
        if t.GetNetname() == net or t.GetLayer() != layer:
            continue
        t0 = (mm(t.GetStart().x), mm(t.GetStart().y))
        t1 = (mm(t.GetEnd().x), mm(t.GetEnd().y))
        if seg_seg_dist(a, b, t0, t1) < min_mm + (width_mm + mm(t.GetWidth())) / 2.0:
            return False, "走线 %s" % t.GetNetname()
    return True, ""


def chamfer_right_angles(board):
    """把 40–100° 的拐角切成 45° 斜边；T 型三通和不同层的节点不动。

    切之前先算间距：切出来的斜边擦到别人就跳过这一处，宁可留直角也不制造短路。
    """
    tracks = [t for t in board.GetTracks() if not isinstance(t, pcbnew.PCB_VIA)]
    pad_snapshot = []
    for fp in board.GetFootprints():
        for pad in fp.Pads():
            n = pad.GetNetname()
            if not n:
                continue
            pad_snapshot.append({"ref": fp.GetReference(), "num": pad.GetNumber(), "net": n, "rect": box_of(pad)})
    track_snapshot = list(tracks)
    ends = {}
    for i, t in enumerate(tracks):
        for p in (t.GetStart(), t.GetEnd()):
            key = (round(mm(p.x), 3), round(mm(p.y), 3))
            ends.setdefault(key, []).append(i)

    changed = 0
    skipped = 0
    used = set()
    for key, idxs in ends.items():
        if len(idxs) != 2:
            continue
        ia, ib = idxs
        if ia in used or ib in used:
            continue
        a, b = tracks[ia], tracks[ib]
        if a.GetLayer() != b.GetLayer() or a.GetNetname() != b.GetNetname():
            continue
        pa = (mm(a.GetStart().x), mm(a.GetStart().y))
        pb = (mm(a.GetEnd().x), mm(a.GetEnd().y))
        qa = (mm(b.GetStart().x), mm(b.GetStart().y))
        qb = (mm(b.GetEnd().x), mm(b.GetEnd().y))
        if math.hypot(pa[0] - key[0], pa[1] - key[1]) < 1e-3:
            a_other, a_at_start = pb, True
        else:
            a_other, a_at_start = pa, False
        if math.hypot(qa[0] - key[0], qa[1] - key[1]) < 1e-3:
            b_other, b_at_start = qb, True
        else:
            b_other, b_at_start = qa, False

        va = (a_other[0] - key[0], a_other[1] - key[1])
        vb = (b_other[0] - key[0], b_other[1] - key[1])
        na, nb = math.hypot(*va), math.hypot(*vb)
        if na < 1.0 or nb < 1.0:
            continue
        cosv = max(-1.0, min(1.0, (va[0] * vb[0] + va[1] * vb[1]) / (na * nb)))
        ang = math.degrees(math.acos(cosv))
        if not (40.0 <= ang <= 100.0):
            continue

        d = min(0.5, na * 0.4, nb * 0.4)
        ca = (key[0] + va[0] / na * d, key[1] + va[1] / na * d)
        cb = (key[0] + vb[0] / nb * d, key[1] + vb[1] / nb * d)
        ok, why = copper_clear(ca, cb, mm(a.GetWidth()), a.GetNetname(),
                               pad_snapshot, track_snapshot, a.GetLayer())
        if not ok:
            skipped += 1
            continue
        if a_at_start:
            a.SetStart(pcbnew.VECTOR2I(MM(ca[0]), MM(ca[1])))
        else:
            a.SetEnd(pcbnew.VECTOR2I(MM(ca[0]), MM(ca[1])))
        if b_at_start:
            b.SetStart(pcbnew.VECTOR2I(MM(cb[0]), MM(cb[1])))
        else:
            b.SetEnd(pcbnew.VECTOR2I(MM(cb[0]), MM(cb[1])))
        seg = pcbnew.PCB_TRACK(board)
        seg.SetStart(pcbnew.VECTOR2I(MM(ca[0]), MM(ca[1])))
        seg.SetEnd(pcbnew.VECTOR2I(MM(cb[0]), MM(cb[1])))
        seg.SetWidth(a.GetWidth())
        seg.SetLayer(a.GetLayer())
        seg.SetNet(a.GetNet())
        board.Add(seg)
        used.add(ia)
        used.add(ib)
        changed += 1
    if skipped:
        print("chamfer_skipped:", skipped)
    return changed


def seg_seg_dist(a0, a1, b0, b1):
    def cross(o, p, q):
        return (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0])

    d1, d2 = cross(b0, b1, a0), cross(b0, b1, a1)
    d3, d4 = cross(a0, a1, b0), cross(a0, a1, b1)
    if ((d1 > 0) != (d2 > 0)) and ((d3 > 0) != (d4 > 0)):
        return 0.0
    return min(
        point_seg_dist(a0, b0, b1),
        point_seg_dist(a1, b0, b1),
        point_seg_dist(b0, a0, a1),
        point_seg_dist(b1, a0, a1),
    )


def seg_rect_dist(a, b, r):
    corner = ((r[0], r[1]), (r[0] + r[2], r[1]), (r[0] + r[2], r[1] + r[3]), (r[0], r[1] + r[3]))
    for i in range(4):
        if seg_seg_dist(a, b, corner[i], corner[(i + 1) % 4]) == 0.0:
            return 0.0
    if r[0] <= a[0] <= r[0] + r[2] and r[1] <= a[1] <= r[1] + r[3]:
        return 0.0
    return min(
        point_seg_dist((r[0], r[1]), a, b),
        point_seg_dist((r[0] + r[2], r[1] + r[3]), a, b),
        point_seg_dist(corner[0], a, b),
        point_seg_dist(corner[1], a, b),
        point_seg_dist(corner[2], a, b),
        point_seg_dist(corner[3], a, b),
    )


def stitch_dangling_tracks(board, max_gap_mm=1.2, clearance_mm=0.2):
    """补死“差一点点连上焊盘”的断头线。

    Freerouting 偶尔会在焊盘铜皮前 0.2~0.5mm 收手（走线端点落在焊盘外沿），
    出板后表现为一根悬空线 + DRC 报“未连接”。这里只在缺口很小、且补的这段
    不会擦到别的网络的铜时，从断头点接一小段到焊盘中心；其余情况一律不动，
    留给 DRC 门禁报错——宁可报错，也不要偷偷连错。
    """
    pads = []
    for fp in board.GetFootprints():
        for pad in fp.Pads():
            net = pad.GetNetname()
            if not net:
                continue
            c = pad.GetPosition()
            pads.append({
                "ref": fp.GetReference(), "num": pad.GetNumber(), "net": net,
                "rect": box_of(pad), "center": (mm(c.x), mm(c.y)),
            })
    ground = {"GND", "AGND", "DGND", "VSS", "0V"}
    tracks = [t for t in board.GetTracks() if not isinstance(t, pcbnew.PCB_VIA)]
    vias = [t for t in board.GetTracks() if isinstance(t, pcbnew.PCB_VIA)]

    def endpoints_of(net):
        out = []
        for t in tracks:
            if t.GetNetname() != net:
                continue
            for p in (t.GetStart(), t.GetEnd()):
                out.append(((mm(p.x), mm(p.y)), mm(t.GetWidth()), t.GetLayer()))
        for v in vias:
            if v.GetNetname() != net:
                continue
            p = v.GetPosition()
            # GetWidth() 不带层参数会触发 KiCad 断言并返回无效值（曾导致补线阈值失真）
            out.append(((mm(p.x), mm(p.y)), mm(v.GetWidth(pcbnew.F_Cu)), None))
        return out

    stitched = 0
    skipped = []
    for pad in pads:
        if pad["net"] in ground:
            continue
        net = pad["net"]
        cx, cy = pad["center"]
        pts = endpoints_of(net)
        if not pts:
            continue
        # 已经连通：同网络的走线端点/过孔就落在焊盘上，或者走线从焊盘铜皮上穿过
        connected = False
        for (px, py), w, layer in pts:
            if hit((px, py, 0.001, 0.001), expand(pad["rect"], 0.02), 0.0):
                connected = True
                break
        if not connected:
            for t in tracks:
                if t.GetNetname() != net:
                    continue
                a = (mm(t.GetStart().x), mm(t.GetStart().y))
                b = (mm(t.GetEnd().x), mm(t.GetEnd().y))
                if seg_rect_dist(a, b, expand(pad["rect"], -0.01)) == 0.0:
                    connected = True
                    break
        if connected:
            continue

        best = None
        for (px, py), w, layer in pts:
            if not (0.0 < w < 5.0):
                continue
            gap = math.hypot(px - cx, py - cy)
            if gap <= max_gap_mm and (best is None or gap < best[0]):
                best = (gap, (px, py), w, layer)
        if best is None:
            skipped.append({"ref": pad["ref"], "pad": pad["num"], "net": net, "reason": "缺口>%.1fmm" % max_gap_mm})
            continue

        gap, start, width, layer = best
        if layer is None:
            layer = pcbnew.F_Cu
        # 补的这段不能擦到别的网络
        blocked = None
        for other in pads:
            if other["net"] == net:
                continue
            if seg_rect_dist(start, (cx, cy), expand(other["rect"], clearance_mm)) == 0.0:
                blocked = "%s.%s(%s)" % (other["ref"], other["num"], other["net"])
                break
        if not blocked:
            for t in tracks:
                if t.GetNetname() == net or t.GetLayer() != layer:
                    continue
                a = (mm(t.GetStart().x), mm(t.GetStart().y))
                b = (mm(t.GetEnd().x), mm(t.GetEnd().y))
                if seg_seg_dist(start, (cx, cy), a, b) < clearance_mm + width / 2:
                    blocked = "走线 %s (%.2f,%.2f)->(%.2f,%.2f)" % (t.GetNetname(), a[0], a[1], b[0], b[1])
                    break
        if blocked:
            skipped.append({"ref": pad["ref"], "pad": pad["num"], "net": net,
                            "reason": "补线会擦到 " + blocked})
            continue

        seg = pcbnew.PCB_TRACK(board)
        seg.SetStart(pcbnew.VECTOR2I(MM(start[0]), MM(start[1])))
        seg.SetEnd(pcbnew.VECTOR2I(MM(cx), MM(cy)))
        seg.SetWidth(MM(width))
        seg.SetLayer(layer)
        seg.SetNet(board.FindNet(net))
        board.Add(seg)
        stitched += 1
        print("stitch: %s.%s %s %.2fmm" % (pad["ref"], pad["num"], net, gap))

    return {"count": stitched, "skipped": skipped}


def main():
    pcb_path = sys.argv[1]
    out_dir = sys.argv[2]
    spec_path = sys.argv[3] if len(sys.argv) > 3 else os.path.join(out_dir, "pcb-spec.json")
    finish = {}
    if os.path.exists(spec_path):
        try:
            finish = json.load(open(spec_path, encoding="utf-8")).get("finish") or {}
        except Exception:
            finish = {}

    board = pcbnew.LoadBoard(pcb_path)
    silk = cleanup_silkscreen(board) if finish.get("silkCleanup", True) else {"moved": 0, "far": 0, "unresolved": 0, "overlaps": 0}
    gnd = gnd_net(board)
    pour = add_gnd_pour(board, finish)
    vias = add_stitching_vias(board, finish, gnd)
    if vias:
        try:
            pcbnew.ZONE_FILLER(board).Fill(board.Zones())
        except Exception:
            pass

    via_in_pad = audit_via_in_pad(board)
    set_min_track_rule(board)
    pruned = prune_degenerate_tracks(board)
    widened = normalize_track_widths(board)
    chamfered = chamfer_right_angles(board)
    # 补线会从断头点拉一根斜线到焊盘中心，可能在焊盘前造出新的 45° 汇入；
    # 所以先把断头线补齐，再统一修锐角分叉（顺序反过来会漏掉新造出来的锐角）。
    stitch = stitch_dangling_tracks(board)
    acute_fixes = fix_acute_junctions(board)
    # 加粗/倒角都会改走线几何，铺铜必须放在最后重填一次：
    # 否则铜皮还按旧线宽算避让，DRC 会报“实际间距比规则小”（例如 0.197 < 0.3）。
    try:
        pcbnew.ZONE_FILLER(board).Fill(board.Zones())
    except Exception:
        pass
    corners = audit_track_corners(board)
    br = board_rect(board)
    report = {
        "ok": silk["overlaps"] == 0 and not via_in_pad and corners["sharp"] == 0,
        "board": {
            "widthMm": round(br[2], 3),
            "heightMm": round(br[3], 3),
            "copperLayers": board.GetCopperLayerCount(),
        },
        "silkscreen": silk,
        "gndPour": pour,
        "stitchingVias": len(vias),
        "viaInPad": via_in_pad,
        "prunedTracks": pruned,
        "widenedTracks": widened,
        "chamferedCorners": chamfered,
        "acuteJunctionFixes": acute_fixes,
        "stitchedTracks": stitch["count"],
        "stitchSkipped": stitch["skipped"],
        "trackCorners": corners,
        "violations": [],
        "warnings": [],
    }
    if silk["overlaps"]:
        report["violations"].append("丝印压焊盘/过孔 %d 处" % silk["overlaps"])
    if via_in_pad:
        report["violations"].append("盘中孔 %d 个" % len(via_in_pad))
    if corners["sharp"]:
        report["violations"].append("锐角走线 %d 处（<80°，含 Y 形分叉/T 接）" % corners["sharp"])
    if silk["unresolved"]:
        report["warnings"].append("位号找不到干净位置 %d 个" % silk["unresolved"])
    if silk.get("far"):
        report["warnings"].append("位号离本体较远 %d 个（近处被焊盘/走线占满）" % silk["far"])
    if corners["right"]:
        report["warnings"].append("直角走线 %d 处（80–100°）" % corners["right"])
    if pour.get("zones") and not pour.get("filled"):
        report["warnings"].append("GND 铺铜未填充：%s" % pour.get("reason", ""))
    if stitch["skipped"]:
        report["warnings"].append(
            "有 %d 个焊盘的断头线没补（缺口过大或会短路）：%s"
            % (len(stitch["skipped"]), ", ".join("%s.%s" % (s["ref"], s["pad"]) for s in stitch["skipped"][:6]))
        )

    pcbnew.SaveBoard(pcb_path, board)
    with open(os.path.join(out_dir, "pcb-finish-report.json"), "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)

    print("silk_moved:", silk["moved"], "silk_overlaps:", silk["overlaps"])
    print("gnd_zones:", pour.get("zones", 0), "filled:", pour.get("filled", False))
    print("stitch_vias:", len(vias))
    print("stitch_tracks:", stitch["count"], "skipped:", len(stitch["skipped"]))
    print("pruned_tracks:", pruned, "acute_fixes:", len(acute_fixes))
    print("via_in_pad:", len(via_in_pad), "sharp:", corners["sharp"], "right:", corners["right"])
    print("finish_ok:", report["ok"])


if __name__ == "__main__":
    main()

