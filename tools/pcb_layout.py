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
import math
import os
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
    # 1) 大器件（IC / 连接器）按尺寸做货架排布，先占住版面
    # 2) 小器件（电容、电阻、二极管、按键）依附到它服务的 IC 旁边，
    #    而不是统一丢进货架——去耦电容离电源脚 20mm 就失去意义了
    margin = 5.0
    gap = 2.0
    row_gap = 3.0
    clearance = 0.8
    board_w = float(spec.get("width", 80))
    usable = board_w - 2 * margin

    def raw_bbox(fp):
        """只用焊盘算包围盒：GetBoundingBox 会把位号文字一起算进去，虚胖 3~4 倍"""
        xs, ys = [], []
        for pad in fp.Pads():
            bb = pad.GetBoundingBox()
            xs += [bb.GetX(), bb.GetX() + bb.GetWidth()]
            ys += [bb.GetY(), bb.GetY() + bb.GetHeight()]
        if not xs:
            bb = fp.GetBoundingBox()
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
        return pad_count(fp) >= 5 or w * h >= 22.0 or c["ref"].startswith("J")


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

    # 每个父器件周围由近及远铺开：优先填父器件矩形边缘的最近空位
    for parent, items in by_parent.items():
        prect = raw_bbox(big_by_ref[parent])
        px, py, pw, ph = prect
        cands = []
        step = 1.5
        reach = 20.0
        y = py - reach
        while y < py + ph + reach:
            x = px - reach
            while x < px + pw + reach:
                dx = max(px - x, 0.0, x - (px + pw))
                dy = max(py - y, 0.0, y - (py + ph))
                cands.append((math.hypot(dx, dy), x, y))
                x += step
            y += step
        cands.sort()

        for c, fp in items:
            w, h = size_mm(fp)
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
    board_w = max(board_w, max_x + margin)
    board_h = max_y + margin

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
