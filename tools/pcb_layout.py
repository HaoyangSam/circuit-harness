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
import csv
import json
import math
import os
import re
import sys

import pcbnew

FP_ROOT = r"C:\Program Files\KiCad\10.0\share\kicad\footprints"
MM = pcbnew.FromMM


def load_footprint(lib_name: str, extra_libs=None):
    """lib_name 形如 Resistor_SMD:R_0402_1005Metric；extra_libs 是本地生成的封装库"""
    lib, name = lib_name.split(":", 1)
    lib_dir = (extra_libs or {}).get(lib)
    if not lib_dir:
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


def is_ground_net(name):
    u = (name or "").upper()
    return "GND" in u or "VSS" in u or u in ("0V", "VEE")


def rect_gap(a, b):
    dx = max(a[0] - (b[0] + b[2]), b[0] - (a[0] + a[2]), 0.0)
    dy = max(a[1] - (b[1] + b[3]), b[1] - (a[1] + a[3]), 0.0)
    return math.hypot(dx, dy)


def review_layout(board, rect_of, board_w, board_h, power_nets):
    """布局评审：重叠、越界、连接器贴边、电容到同网络器件焊盘的距离。

    这里只做几何评审，不替代 DRC。overlap / outside 视为阻断问题；
    连接器与去耦距离先作为 warning，交给上层决定是否阻断出制造包。
    """
    power = set(power_nets or [])
    comps = []
    for ref, (x, y, w, h) in sorted(rect_of.items()):
        edge = min(x, y, board_w - (x + w), board_h - (y + h))
        comps.append({
            "ref": ref,
            "x": round(x, 3), "y": round(y, 3),
            "w": round(w, 3), "h": round(h, 3),
            "edgeMm": round(edge, 3),
        })

    overlaps = []
    tight = []
    refs = sorted(rect_of)
    for i, a in enumerate(refs):
        for b in refs[i + 1:]:
            ax, ay, aw, ah = rect_of[a]
            bx, by, bw, bh = rect_of[b]
            dx = max(ax - (bx + bw), bx - (ax + aw))
            dy = max(ay - (by + bh), by - (ay + ah))
            if dx < 0 and dy < 0:
                overlaps.append({"a": a, "b": b, "gapMm": round(-min(-dx, -dy), 3)})
            else:
                gap = math.hypot(max(dx, 0.0), max(dy, 0.0))
                if gap < 0.8:
                    tight.append({"a": a, "b": b, "gapMm": round(gap, 3)})

    outside = [c["ref"] for c in comps if c["edgeMm"] < 0]

    connectors = []
    for c in comps:
        if not c["ref"].startswith("J"):
            continue
        connectors.append({
            "ref": c["ref"],
            "edgeMm": c["edgeMm"],
            "ok": c["edgeMm"] <= 2.0,
        })

    def is_ground(name):
        return is_ground_net(name)

    pads_by_net = {}
    for fp in board.GetFootprints():
        for pad in fp.Pads():
            net = pad.GetNetname()
            if not net:
                continue
            bb = pad.GetBoundingBox()
            pads_by_net.setdefault(net, []).append((
                fp.GetReference(),
                pad.GetNumber(),
                (bb.GetX() / 1e6, bb.GetY() / 1e6, bb.GetWidth() / 1e6, bb.GetHeight() / 1e6),
            ))

    decoupling = []
    for fp in board.GetFootprints():
        ref = fp.GetReference()
        if not ref.startswith("C"):
            continue
        pads = list(fp.Pads())
        if len(pads) != 2:
            continue
        nets = [p.GetNetname() for p in pads if p.GetNetname()]
        signal_nets = [n for n in nets if not is_ground(n)]
        if not signal_nets:
            continue
        net = signal_nets[0]
        best = None
        for other_ref, other_pad, bb in pads_by_net.get(net, []):
            if other_ref == ref:
                continue
            # 去耦评审要看电容到 IC/晶振/连接器的距离；另一颗电容就近不算数
            if other_ref.startswith(("C", "R")):
                continue
            d = rect_gap(rect_of[ref], bb) if ref in rect_of else 999.0
            if best is None or d < best[0]:
                best = (d, other_ref, other_pad)
        if best is None:
            continue
        if net in power:
            kind, limit = "power", 7.0
        elif net.startswith("OSC"):
            kind, limit = "crystal", 5.0
        else:
            kind, limit = "signal", 15.0
        decoupling.append({
            "cap": ref,
            "kind": kind,
            "net": net,
            "nearestRef": best[1],
            "nearestPad": best[2],
            "distanceMm": round(best[0], 3),
            "limitMm": limit,
            "ok": best[0] <= limit,
        })

    violations = []
    for o in overlaps:
        violations.append("overlap %s/%s %.2fmm" % (o["a"], o["b"], o["gapMm"]))
    for ref in outside:
        violations.append("outside %s" % ref)

    warnings = []
    for o in tight:
        warnings.append("clearance %s/%s %.2fmm (<0.8mm)" % (o["a"], o["b"], o["gapMm"]))
    for c in connectors:
        if not c["ok"]:
            warnings.append("connector %s 距板边 %.2fmm (>2.0mm)" % (c["ref"], c["edgeMm"]))
    for d in decoupling:
        if not d["ok"]:
            warnings.append(
                "decap %s(%s) -> %s.%s %.2fmm (>%.1fmm)"
                % (d["cap"], d["net"], d["nearestRef"], d["nearestPad"], d["distanceMm"], d["limitMm"])
            )

    return {
        "ok": not violations,
        "board": {
            "widthMm": round(board_w, 3),
            "heightMm": round(board_h, 3),
            "copperLayers": board.GetCopperLayerCount(),
            "thicknessMm": round(pcbnew.ToMM(board.GetDesignSettings().GetBoardThickness()), 3),
        },
        "minClearanceMm": 0.8,
        "components": comps,
        "overlaps": overlaps,
        "tightSpacing": tight,
        "outside": outside,
        "connectors": connectors,
        "decoupling": decoupling,
        "violations": violations,
        "warnings": warnings,
    }


def write_cpl(board, path):
    """导出 JLCPCB CPL：只放 SMD 器件，坐标沿用 KiCad 的 Y 负向约定。

    JLCPCB 官方 KiCad 教程只要求把 PosX/PosY/Rot/Side 改名为
    Mid X/Mid Y/Rotation/Layer，因此这里不做额外的 Y 翻转或 180° 旋转。
    THT 器件仍保留在 BOM 里，但不进 CPL（SMT 贴片机不贴通孔件）。
    """
    def ref_key(ref):
        m = re.match(r"^([A-Za-z]+)(\d+)$", ref)
        return (m.group(1), int(m.group(2))) if m else (ref, 0)

    rows = []
    smd = 0
    tht = 0
    for fp in board.GetFootprints():
        ref = fp.GetReference()
        if not ref or ref.startswith("#") or ref.startswith("MH"):
            continue
        pads = list(fp.Pads())
        has_smd = any(p.GetAttribute() == pcbnew.PAD_ATTRIB_SMD for p in pads)
        has_tht = any(
            p.GetAttribute() in (pcbnew.PAD_ATTRIB_PTH, pcbnew.PAD_ATTRIB_NPTH)
            for p in pads
        )
        if not has_smd:
            if has_tht:
                tht += 1
            continue
        smd += 1
        pos = fp.GetPosition()
        rot = round(fp.GetOrientationDegrees() % 360.0, 3)
        layer = "Top" if fp.GetLayer() == pcbnew.F_Cu else "Bottom"
        rows.append((
            ref,
            round(pos.x / 1e6, 3),
            round(-pos.y / 1e6, 3),
            layer,
            rot,
        ))

    rows.sort(key=lambda r: ref_key(r[0]))
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f, lineterminator="\n")
        w.writerow(["Designator", "Mid X", "Mid Y", "Layer", "Rotation"])
        for r in rows:
            w.writerow(r)
    return {"smd": smd, "tht": tht, "rows": len(rows)}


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


def add_rounded_outline(board, w_mm, h_mm, radius_mm):
    """圆角矩形板框；半径 0 时退回直角。用短线段逼近圆弧，DRC 仍视为闭合板框。"""
    r = max(0.0, min(float(radius_mm or 0.0), w_mm / 2 - 0.1, h_mm / 2 - 0.1))
    if r <= 0.05:
        add_outline(board, w_mm, h_mm)
        return 0.0

    pts = []

    def arc(cx, cy, start_deg, end_deg, steps=8):
        for i in range(steps + 1):
            a = math.radians(start_deg + (end_deg - start_deg) * i / steps)
            pts.append((cx + r * math.cos(a), cy + r * math.sin(a)))

    pts.append((r, 0.0))
    pts.append((w_mm - r, 0.0))
    arc(w_mm - r, r, -90, 0)
    pts.append((w_mm, h_mm - r))
    arc(w_mm - r, h_mm - r, 0, 90)
    pts.append((r, h_mm))
    arc(r, h_mm - r, 90, 180)
    pts.append((0.0, r))
    arc(r, r, 180, 270)

    # 去掉相邻重复点，避免零长度线段
    clean = []
    for p in pts:
        if not clean or abs(p[0] - clean[-1][0]) > 1e-6 or abs(p[1] - clean[-1][1]) > 1e-6:
            clean.append(p)
    if clean and abs(clean[0][0] - clean[-1][0]) < 1e-6 and abs(clean[0][1] - clean[-1][1]) < 1e-6:
        clean.pop()

    for i, (x0, y0) in enumerate(clean):
        x1, y1 = clean[(i + 1) % len(clean)]
        seg = pcbnew.PCB_SHAPE(board)
        seg.SetShape(pcbnew.SHAPE_T_SEGMENT)
        seg.SetStart(pcbnew.VECTOR2I(MM(x0), MM(y0)))
        seg.SetEnd(pcbnew.VECTOR2I(MM(x1), MM(y1)))
        seg.SetLayer(pcbnew.Edge_Cuts)
        seg.SetWidth(MM(0.15))
        board.Add(seg)
    return r


def add_mounting_holes(board, w_mm, h_mm, finish, rect_of=None):
    """四角 M2 安装孔；角上有器件时跳过该角，避免把孔打进芯片/连接器。"""
    if not finish.get("mountingHoles") or w_mm < 25.0 or h_mm < 25.0:
        return []
    inset = 3.0
    spots = [
        (inset, inset),
        (w_mm - inset, inset),
        (inset, h_mm - inset),
        (w_mm - inset, h_mm - inset),
    ]
    holes = []
    try:
        # 四个角必须都能放，才统一加；只加一两个会让板子受力/装配不对称
        for i, (x, y) in enumerate(spots, 1):
            hole_rect = (x - 1.7, y - 1.7, 3.4, 3.4)
            for r in (rect_of or {}).values():
                if rect_gap(hole_rect, r) < 0.4:
                    print("mounting_holes_skip: MH%d at %.1f,%.1f 被器件占用，四角不全，整组跳过" % (i, x, y))
                    return []
        for i, (x, y) in enumerate(spots, 1):
            fp = load_footprint("MountingHole:MountingHole_2.2mm_M2")
            fp.SetReference("MH%d" % i)
            fp.Reference().SetVisible(False)
            fp.SetPosition(pcbnew.VECTOR2I(MM(x), MM(y)))
            board.Add(fp)
            holes.append({"ref": "MH%d" % i, "x": round(x, 3), "y": round(y, 3)})
    except Exception as e:
        print("mounting_holes_skip:", e)
        return []
    return holes


def main():
    spec_path, pcb_path, dsn_path = sys.argv[1], sys.argv[2], sys.argv[3]
    spec = json.load(open(spec_path, encoding="utf-8"))

    board = pcbnew.NewBoard(pcb_path)
    board.SetCopperLayerCount(2)

    extra_libs = spec.get("footprintLibs", {})
    if extra_libs:
        print("footprint_libs:", ", ".join(sorted(extra_libs)))

    placed = []
    for c in spec["components"]:
        fp = load_footprint(c["footprint"], extra_libs)
        fp.SetReference(c["ref"])
        board.Add(fp)
        placed.append((c, fp))

    # 布局策略：
    # 1) 大器件（IC / 连接器 / 晶振）按尺寸做货架排布，先占住版面
    # 2) 小器件（电容、电阻、二极管、按键）依附到它服务的 IC 旁边，
    #    而不是统一丢进货架——去耦电容离电源脚 20mm 就失去意义了
    margin = 1.5
    gap = 2.0
    row_gap = 3.0
    clearance = 0.8
    board_w = float(spec.get("width", 80))
    usable = board_w - 2 * margin

    def raw_bbox(fp):
        """优先用 courtyard 算物理包围盒；没有 courtyard 才退回焊盘并集。

        GetBoundingBox() 默认会把位号文字算进去，虚胖 3~4 倍，所以这里不用默认值。
        用 courtyard 才能发现「焊盘没碰、器件本体/连接器外壳已经压在一起」。
        """
        layer = pcbnew.F_CrtYd if fp.GetLayer() == pcbnew.F_Cu else pcbnew.B_CrtYd
        try:
            cy = fp.GetCourtyard(layer)
            if cy is not None and not cy.IsEmpty():
                bb = cy.BBox()
                return bb.GetX() / 1e6, bb.GetY() / 1e6, bb.GetWidth() / 1e6, bb.GetHeight() / 1e6
        except Exception:
            pass

        xs, ys = [], []
        for pad in fp.Pads():
            bb = pad.GetBoundingBox()
            xs += [bb.GetX(), bb.GetX() + bb.GetWidth()]
            ys += [bb.GetY(), bb.GetY() + bb.GetHeight()]
        if not xs:
            bb = fp.GetBoundingBox(False, False)
            return bb.GetX() / 1e6, bb.GetY() / 1e6, bb.GetWidth() / 1e6, bb.GetHeight() / 1e6
        return min(xs) / 1e6, min(ys) / 1e6, (max(xs) - min(xs)) / 1e6, (max(ys) - min(ys)) / 1e6

    def size_mm(fp):
        _, _, w, h = raw_bbox(fp)
        return w, h

    def set_center(fp, cx, cy):
        x0, y0, w, h = raw_bbox(fp)
        fp.SetPosition(
            pcbnew.VECTOR2I(
                fp.GetPosition().x + MM(cx - (x0 + w / 2)),
                fp.GetPosition().y + MM(cy - (y0 + h / 2)),
            )
        )

    rect_of = {}

    def fits(r, ignore=None):
        x, y, w, h = r
        if x < margin or y < margin:
            return False
        for ref, (ax, ay, aw, ah) in rect_of.items():
            if ref == ignore:
                continue
            if x < ax + aw + clearance and ax < x + w + clearance and y < ay + ah + clearance and ay < y + h + clearance:
                return False
        return True

    # 按物理尺寸分大小件：焊盘多或占地面大的先占版面，其余依附到 IC 旁边
    def pad_count(fp):
        return len(list(fp.Pads()))

    def is_big(c, fp):
        w, h = size_mm(fp)
        return pad_count(fp) >= 5 or w * h >= 22.0 or c["ref"].startswith("J") or c["ref"].startswith("Y")


    bigs = [t for t in placed if is_big(t[0], t[1])]
    smalls = [t for t in placed if not is_big(t[0], t[1])]

    x_cursor, y_cursor, row_h = margin, margin, 0.0
    for c, fp in sorted(bigs, key=lambda t: -(size_mm(t[1])[0] * size_mm(t[1])[1])):
        w, h = size_mm(fp)
        if x_cursor + w > margin + usable and x_cursor > margin:
            x_cursor, y_cursor, row_h = margin, y_cursor + row_h + row_gap, 0.0
        set_center(fp, x_cursor + w / 2, y_cursor + h / 2)
        rect_of[c["ref"]] = raw_bbox(fp)
        x_cursor += w + gap
        row_h = max(row_h, h)

    # 网络 -> 成员，用来判断「这个小器件是谁的」
    members = {}
    for c in spec["components"]:
        for net in set(c.get("pads", {}).values()):
            members.setdefault(net, set()).add(c["ref"])
    big_by_ref = {c["ref"]: fp for c, fp in bigs}
    big_c_by_ref = {c["ref"]: c for c, _ in bigs}

    # 先把大器件之间的 near 约束落实。否则 Y1 先按货架位置摆好，
    # C8/C9 贴着旧位置放完，Y1 再被约束拉走，晶振电容就被留在原地。
    fp_all = {c["ref"]: fp for c, fp in placed}
    for con in spec.get("constraints", []):
        if con.get("kind") != "near":
            continue
        a, b, mx = con["a"], con["b"], float(con.get("maxMm", 5))
        if a not in big_by_ref or b not in big_by_ref:
            continue
        fa = fp_all[a]
        bx, by, bw, bh = rect_of[b]
        w, h = size_mm(fa)

        # 有共用信号/电源网络时，按对方的具体焊盘找位置，而不是围着外框
        # 找最近点。晶振因此会落到 MCU 的 OSC 脚旁，而不是随便一条边。
        pc_b = big_c_by_ref[b]
        shared = set(big_c_by_ref[a].get("pads", {}).values()) & set(pc_b.get("pads", {}).values())
        signal_shared = {n for n in shared if not is_ground_net(n)}
        anchor_nets = signal_shared or shared
        anchors = []
        for pad in big_by_ref[b].Pads():
            num = pad.GetNumber()
            if pc_b.get("pads", {}).get(num) not in anchor_nets:
                continue
            bb = pad.GetBoundingBox()
            anchors.append((bb.GetX() / 1e6, bb.GetY() / 1e6, bb.GetWidth() / 1e6, bb.GetHeight() / 1e6))

        def anchor_gap(x, y):
            if not anchors:
                return float("inf")
            return min(
                math.hypot(
                    max(x - (ax + aw), ax - (x + w), 0.0),
                    max(y - (ay + ah), ay - (y + h), 0.0),
                )
                for ax, ay, aw, ah in anchors
            )

        cands = []
        step = 0.5
        reach = max(mx + 6.0, 12.0)
        y = by - reach
        while y < by + bh + reach:
            x = bx - reach
            while x < bx + bw + reach:
                dx = max(bx - x, 0.0, x - (bx + bw))
                dy = max(by - y, 0.0, y - (by + bh))
                d = math.hypot(dx, dy)
                if d <= mx:
                    cands.append((anchor_gap(x, y), d, x, y))
                x += step
            y += step
        for _, _, x, y in sorted(cands):
            set_center(fa, x + w / 2, y + h / 2)
            rb = raw_bbox(fa)
            if fits(rb, ignore=a):
                rect_of[a] = rb
                break

    def shelf(c, fp):
        nonlocal x_cursor, y_cursor, row_h
        w, h = size_mm(fp)
        if x_cursor + w > margin + usable and x_cursor > margin:
            x_cursor, y_cursor, row_h = margin, y_cursor + row_h + row_gap, 0.0
        set_center(fp, x_cursor + w / 2, y_cursor + h / 2)
        rect_of[c["ref"]] = raw_bbox(fp)
        x_cursor += w + gap
        row_h = max(row_h, h)

    attached = []

    def pick_parent(c):
        """谁是这个小器件该贴着的大器件：共用网络里，父器件焊盘越多越说明是它的负载"""
        nets = set(c.get("pads", {}).values())
        # 晶振负载电容必须贴晶振，不能因为 U1 面积更大就贴到 MCU
        if c["ref"].startswith("C") and any(n.startswith("OSC") for n in nets):
            for pc, _ in bigs:
                if pc["ref"].startswith("Y") and nets & set(pc.get("pads", {}).values()):
                    return pc["ref"]
        best, best_score = None, 0
        for pc, _ in bigs:
            if pc["ref"] == c["ref"]:
                continue
            shared = nets & set(pc.get("pads", {}).values())
            if not shared:
                continue
            local = [n for n in shared if len(members.get(n, ())) <= 4]
            padcount = sum(1 for n in pc.get("pads", {}).values() if n in shared)
            score = padcount + 6 * len(local)
            if score > best_score:
                best, best_score = pc["ref"], score
        return best

    by_parent = {}
    for c, fp in smalls:
        p = pick_parent(c)
        if p is None:
            shelf(c, fp)
        else:
            by_parent.setdefault(p, []).append((c, fp))

    # 每个父器件周围由近及远铺开：优先贴到真正共用网络的那几个焊盘，
    # 而不是围着整个 IC 外框找空位（否则复位电容可能被挤到 10mm 外）。
    for parent, items in sorted(by_parent.items(), key=lambda kv: 0 if kv[0].startswith("Y") else 1):
        prect = raw_bbox(big_by_ref[parent])
        px, py, pw, ph = prect
        grid = []
        step = 1.5
        reach = 20.0
        y = py - reach
        while y < py + ph + reach:
            x = px - reach
            while x < px + pw + reach:
                grid.append((x, y))
                x += step
            y += step

        pc = big_c_by_ref[parent]
        parent_pads = {}
        for pad in big_by_ref[parent].Pads():
            parent_pads[pad.GetNumber()] = pad.GetBoundingBox()

        for c, fp in items:
            w, h = size_mm(fp)
            shared = set(c.get("pads", {}).values())
            # 有信号/电源网络时，不要被 GND 焊盘带偏：去耦电容要贴电源脚，
            # 复位/晶振电容要贴对应信号脚，而不是随便一个地脚。
            signal_shared = {n for n in shared if not is_ground_net(n)}
            anchor_nets = signal_shared or shared
            anchors = []
            for num, net in pc.get("pads", {}).items():
                if net not in anchor_nets or num not in parent_pads:
                    continue
                bb = parent_pads[num]
                anchors.append((bb.GetX() / 1e6, bb.GetY() / 1e6, bb.GetWidth() / 1e6, bb.GetHeight() / 1e6))
            if not anchors:
                anchors = [prect]

            def anchor_gap(pos):
                x, y = pos
                return min(
                    math.hypot(
                        max(x - (ax + aw), ax - (x + w), 0.0),
                        max(y - (ay + ah), ay - (y + h), 0.0),
                    )
                    for ax, ay, aw, ah in anchors
                )

            cands = sorted(((anchor_gap(p), p[0], p[1]) for p in grid), key=lambda t: t[0])
            ok = False
            for dist, x, y in cands:
                set_center(fp, x + w / 2, y + h / 2)
                rb = raw_bbox(fp)
                if fits(rb, ignore=c["ref"]):
                    rect_of[c["ref"]] = rb
                    attached.append((c["ref"], parent, dist))
                    ok = True
                    break
            if not ok:
                shelf(c, fp)

    # --- layoutHints.constraints ---
    fp_by_ref = {c["ref"]: fp for c, fp in placed}
    violations = []

    def gap_of(r1, r2):
        dx = max(r1[0] - (r2[0] + r2[2]), r2[0] - (r1[0] + r1[2]), 0.0)
        dy = max(r1[1] - (r2[1] + r2[3]), r2[1] - (r1[1] + r1[3]), 0.0)
        return math.hypot(dx, dy)

    def move_near(a, b, max_mm):
        """把 a 挪到 b 周围最近的**可用**空位，间距不超过 max_mm"""
        if a not in fp_by_ref or b not in fp_by_ref:
            return "器件不存在"
        fa = fp_by_ref[a]
        bx, by, bw, bh = rect_of[b]
        w, h = size_mm(fa)
        cands = []
        step = 0.5
        reach = max(max_mm + 6.0, 12.0)
        y = by - reach
        while y < by + bh + reach:
            x = bx - reach
            while x < bx + bw + reach:
                dx = max(bx - x, 0.0, x - (bx + bw))
                dy = max(by - y, 0.0, y - (by + bh))
                d = math.hypot(dx, dy)
                if d <= max_mm:
                    cands.append((d, x, y))
                x += step
            y += step
        if not cands:
            return "约束半径内没有候选位置"
        cands.sort()
        for _, x, y in cands:
            set_center(fa, x + w / 2, y + h / 2)
            rb = raw_bbox(fa)
            if fits(rb, ignore=a):
                rect_of[a] = rb
                return None
        return "约束半径内所有位置都被占用"

    def move_to_edge(ref):
        if ref not in fp_by_ref:
            return "器件不存在"
        f = fp_by_ref[ref]
        r = rect_of[ref]
        w, h = size_mm(f)
        max_y = max(y + hh for _, y, _, hh in rect_of.values())
        max_x = max(x + ww for x, _, ww, _ in rect_of.values())
        # 四条边都试，沿边扫描找空位
        spots = []
        pos = margin
        while pos < max_y:
            spots.append((margin, pos))                 # 左边
            pos += 1.0
        pos = margin
        while pos < max_x:
            spots.append((pos, margin))                 # 上边
            pos += 1.0
        pos = margin
        while pos < max_y:
            spots.append((max_x - w - margin, pos))     # 右边
            pos += 1.0
        pos = margin
        while pos < max_x:
            spots.append((pos, max_y - h - margin))     # 下边
            pos += 1.0
        for x, y in spots:
            set_center(f, x + w / 2, y + h / 2)
            rb = raw_bbox(f)
            if fits(rb, ignore=ref):
                rect_of[ref] = rb
                return None
        return "四条边都没有空位"

    for con in spec.get("constraints", []):
        if con.get("kind") == "near":
            a, b, mx = con["a"], con["b"], float(con.get("maxMm", 5))
            g = gap_of(rect_of[a], rect_of[b]) if a in rect_of and b in rect_of else 999
            if g > mx:
                why = move_near(a, b, mx)
                g = gap_of(rect_of[a], rect_of[b]) if a in rect_of and b in rect_of else 999
                if g > mx:
                    violations.append("%s 距 %s %.2fmm，超过 %.1fmm%s" % (a, b, g, mx, "（" + why + "）" if why else ""))
                else:
                    print("constraint_fix: %s -> near %s %.2fmm" % (a, b, g))
            else:
                print("constraint_ok: %s near %s %.2fmm" % (a, b, g))
        elif con.get("kind") == "edge":
            ref = con["ref"]
            r = rect_of.get(ref)
            if r is None:
                violations.append("%s 不存在，无法贴边" % ref)
                continue
            if r[0] <= margin + 0.6:
                print("constraint_ok: %s on edge" % ref)
                continue
            why = move_to_edge(ref)
            if why:
                violations.append("%s 未能贴边（%s）" % (ref, why))
            else:
                print("constraint_fix: %s -> edge" % ref)

    max_x = max(x + w for x, y, w, h in rect_of.values())
    max_y = max(y + h for x, y, w, h in rect_of.values())
    # 板框按实际内容收边，不再用预估板宽留一大片空铜
    board_w = max(20.0, max_x + margin)
    board_h = max(20.0, max_y + margin)

    finish = spec.get("finish") or {}
    mounting_holes = add_mounting_holes(board, board_w, board_h, finish, rect_of)
    mounting_rail = 0.0
    if not mounting_holes and finish.get("mountingHoles") and board_w >= 25.0 and board_h >= 25.0:
        # 四角被器件占满：加一圈安装边，整体平移器件，保证四角 M2 孔真的能放
        rail = 4.0
        # 记住原来贴边的连接器，扩边后把它们重新贴到新板边，别被安装边推离板边
        edge_before = {}
        for ref, (x, y, w, h) in rect_of.items():
            if not ref.startswith(("J", "P", "CN")):
                continue
            edge_before[ref] = (
                x <= margin + 0.6,
                y <= margin + 0.6,
                x + w >= board_w - margin - 0.6,
                y + h >= board_h - margin - 0.6,
            )
        for fp in board.GetFootprints():
            p = fp.GetPosition()
            fp.SetPosition(pcbnew.VECTOR2I(p.x + MM(rail), p.y + MM(rail)))
        for k, (x, y, w, h) in list(rect_of.items()):
            rect_of[k] = (x + rail, y + rail, w, h)
        board_w += 2 * rail
        board_h += 2 * rail
        for ref, (left, top, right, bottom) in edge_before.items():
            f = fp_by_ref.get(ref)
            if f is None or not (left or top or right or bottom):
                continue
            r = rect_of[ref]
            x, y, w, h = r
            if left:
                x = margin
            elif right:
                x = board_w - w - margin
            if top:
                y = margin
            elif bottom:
                y = board_h - h - margin
            set_center(f, x + w / 2, y + h / 2)
            rect_of[ref] = raw_bbox(f)
        # 角上的连接器再沿边让开 5mm，给 M2 孔腾位置
        for ref in list(rect_of):
            if not ref.startswith(("J", "P", "CN")):
                continue
            r = rect_of[ref]
            x, y, w, h = r
            dx = dy = 0.0
            if y <= margin + 0.6 and x <= margin + 5.0:
                dx = 5.0
            elif y <= margin + 0.6 and x + w >= board_w - margin - 5.0:
                dx = -5.0
            elif x <= margin + 0.6 and y <= margin + 5.0:
                dy = 5.0
            elif x + w >= board_w - margin - 0.6 and y <= margin + 5.0:
                dy = 5.0
            elif x <= margin + 0.6 and y + h >= board_h - margin - 5.0:
                dy = -5.0
            elif x + w >= board_w - margin - 0.6 and y + h >= board_h - margin - 5.0:
                dy = -5.0
            if dx or dy:
                set_center(fp_by_ref[ref], x + w / 2 + dx, y + h / 2 + dy)
                rect_of[ref] = raw_bbox(fp_by_ref[ref])
        mounting_rail = rail
        mounting_holes = add_mounting_holes(board, board_w, board_h, finish, rect_of)
        if mounting_holes:
            print("mounting_rail: +%.1fmm, board %.2f x %.2f" % (rail, board_w, board_h))
    corner_r = add_rounded_outline(board, board_w, board_h, finish.get("cornerRadiusMm", 0))

    # 分配网络
    for c, fp in placed:
        for pad in fp.Pads():
            name = c.get("pads", {}).get(pad.GetNumber())
            if name:
                pad.SetNet(ensure_net(board, name))

    pcbnew.SaveBoard(pcb_path, board)

    layout = review_layout(board, rect_of, board_w, board_h, spec.get("powerNets", []))
    layout["mechanical"] = {
        "mountingHoles": mounting_holes,
        "mountingRailMm": mounting_rail,
        "cornerRadiusMm": round(corner_r, 3),
        "gndPour": bool(finish.get("gndPour", True)),
    }
    report_path = os.path.join(os.path.dirname(pcb_path), "pcb-layout-report.json")
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(layout, f, ensure_ascii=False, indent=2)

    cpl_path = os.path.join(os.path.dirname(pcb_path), "cpl-jlcpcb.csv")
    cpl = write_cpl(board, cpl_path)

    pcbnew.ExportSpecctraDSN(board, dsn_path)

    print("components:", len(placed))
    print("board_mm:", round(board_w, 1), "x", round(board_h, 1))
    print("cpl_smd:", cpl["smd"], "cpl_tht:", cpl["tht"])
    print("layout_ok:", layout["ok"])
    print("layout_violations:", len(layout["violations"]))
    for v in layout["violations"]:
        print("LAYOUT_FAIL:", v)
    print("layout_warnings:", len(layout["warnings"]))
    for w in layout["warnings"]:
        print("LAYOUT_WARN:", w)
    for v in violations:
        print("CONSTRAINT_FAIL:", v)
    print("constraint_violations:", len(violations))
    if attached:
        avg = sum(d for _, _, d in attached) / len(attached)
        print("attached:", len(attached), "avg_parent_distance_mm:", round(avg, 2))
        for ref, parent, d in attached:
            print("  %s -> %s %.2fmm" % (ref, parent, d))
    print("pcb:", pcb_path)
    print("dsn:", dsn_path)


if __name__ == "__main__":
    main()
