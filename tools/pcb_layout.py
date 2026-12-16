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
import itertools
import json
import math
import os
import re
import sys

import pcbnew

FP_ROOT = r"C:\Program Files\KiCad\10.0\share\kicad\footprints"
MM = pcbnew.FromMM

# 与 src/emit/pcb.ts 的 PCB_SPEC_SCHEMA 必须逐字一致。
# scripts/contract-check.ts 会拿这个常量跟 TS 那边对账，改一边不改另一边会红。
PCB_SPEC_SCHEMA = "circuit-harness/pcb-spec@1"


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


POWER_RE = re.compile(r"^(\+?\d+[Vv]\d*|\+?\d+V\d|VCC\w*|VDD\w*|VBUS|VIN|VOUT|AVDD|DVDD|VREF)$")


def is_power_net(name):
    """电源网：地或某个电压轨。这类网络上的电容放哪都能连到 IC，不需要预留空位。"""
    if is_ground_net(name):
        return True
    return bool(POWER_RE.match((name or "").strip()))


def tune_design_rules(board, clearance_mm=0.2, track_mm=0.12, edge_mm=0.3):
    """导出 DSN 前把布线规则定死，并留 0.02mm 余量。

    Freerouting 会贴着规则走：规则 0.18 它就敢走到 0.180，SES 回导再按 0.001mm
    取整、收尾倒角再切一点，最后 DRC 就报 0.1695 < 0.18。所以布线按 0.20 给，
    验收按 0.18 判，多出来的 0.02 用来吃掉取整和倒角的误差。
    """
    try:
        ds = board.GetDesignSettings()
        ds.m_MinClearance = pcbnew.FromMM(clearance_mm)
        ds.m_TrackMinWidth = pcbnew.FromMM(track_mm)
        ds.m_CopperEdgeClearance = pcbnew.FromMM(edge_mm)
        nc = ds.m_NetSettings.GetDefaultNetclass()
        nc.SetClearance(pcbnew.FromMM(clearance_mm))
        nc.SetTrackWidth(pcbnew.FromMM(track_mm))
        return {"clearanceMm": clearance_mm, "trackMm": track_mm, "edgeMm": edge_mm}
    except Exception:
        return {}


def apply_power_netclass(board, power_width_mm=0.32, clearance_mm=0.18,
                         via_dia_mm=0.7, via_drill_mm=0.35):
    """给电源网单独一个网络类：12mil 线宽 + 稍大的过孔。

    必须在导出 DSN **之前**设置，Freerouting 会照着 DSN 里的 class 规则布线。
    布完再改线宽是错的——密集区域挤不下，只会把 0.12mm 的线硬拉宽成 DRC 违规。
    地网不设：它靠铺铜连通，铺铜不受走线线宽规则约束。
    """
    ns = board.GetDesignSettings().m_NetSettings
    nets = []
    for name, net in board.GetNetsByName().items():
        n = str(name)
        if net is None or not n or is_ground_net(n):
            continue
        if is_power_net(n):
            nets.append(n)
    if not nets:
        return {"netclass": None, "nets": [], "widthMm": power_width_mm}
    nc = pcbnew.NETCLASS("POWER")
    nc.SetTrackWidth(pcbnew.FromMM(power_width_mm))
    nc.SetClearance(pcbnew.FromMM(clearance_mm))
    nc.SetViaDiameter(pcbnew.FromMM(via_dia_mm))
    nc.SetViaDrill(pcbnew.FromMM(via_drill_mm))
    ns.SetNetclass("POWER", nc)
    for n in nets:
        ns.SetNetclassPatternAssignment(n, "POWER")
    try:
        ns.RecomputeEffectiveNetclasses()
    except Exception:
        pass
    return {"netclass": "POWER", "nets": nets, "widthMm": power_width_mm}


def rect_gap(a, b):
    dx = max(a[0] - (b[0] + b[2]), b[0] - (a[0] + a[2]), 0.0)
    dy = max(a[1] - (b[1] + b[3]), b[1] - (a[1] + a[3]), 0.0)
    return math.hypot(dx, dy)


def pad_rects(fp):
    """焊盘号 -> 世界坐标包围盒 (x, y, w, h)，单位 mm"""
    out = {}
    for pad in fp.Pads():
        bb = pad.GetBoundingBox()
        out[str(pad.GetNumber())] = (
            bb.GetX() / 1e6,
            bb.GetY() / 1e6,
            bb.GetWidth() / 1e6,
            bb.GetHeight() / 1e6,
        )
    return out


def pad_gap(c_a, rects_a, c_b, rects_b, nets):
    """两颗器件在 nets 上焊盘的最小间距。

    关键信号必须按焊盘量：10mm 的 QFP 旁边贴一颗晶振，外框间距 1mm，
    实际走线可能 17mm。返回 None 表示没有共同网络的焊盘可比。
    """
    if not nets:
        return None
    nets = set(nets)
    best = None
    for num_a, net_a in (c_a.get("pads") or {}).items():
        if net_a not in nets or num_a not in rects_a:
            continue
        for num_b, net_b in (c_b.get("pads") or {}).items():
            if net_b != net_a or num_b not in rects_b:
                continue
            d = rect_gap(rects_a[num_a], rects_b[num_b])
            if best is None or d < best:
                best = d
    return best


def constraint_nets(con):
    nets = list(con.get("nets") or [])
    if con.get("net"):
        nets.append(con["net"])
    seen = []
    for n in nets:
        if n and n not in seen:
            seen.append(n)
    return seen


REGISTER_RINGS = False


def review_layout(board, rect_of, board_w, board_h, power_nets):
    """布局评审：重叠、越界、连接器贴边、电容到同网络器件焊盘的距离。

    这里只做几何评审，不替代 DRC。overlap / outside 视为阻断问题；
    连接器与去耦距离先作为 warning，交给上层决定是否阻断出制造包。
    """
    power = set(power_nets or [])
    # “__ring_*” 是给关键子器件预留的空地，不是器件，不参与评审
    live = {k: v for k, v in rect_of.items() if not k.startswith("__ring_")}
    comps = []
    for ref, (x, y, w, h) in sorted(live.items()):
        edge = min(x, y, board_w - (x + w), board_h - (y + h))
        comps.append({
            "ref": ref,
            "x": round(x, 3), "y": round(y, 3),
            "w": round(w, 3), "h": round(h, 3),
            "edgeMm": round(edge, 3),
        })

    overlaps = []
    tight = []
    refs = sorted(live)
    for i, a in enumerate(refs):
        for b in refs[i + 1:]:
            ax, ay, aw, ah = live[a]
            bx, by, bw, bh = live[b]
            dx = max(ax - (bx + bw), bx - (ax + aw))
            dy = max(ay - (by + bh), by - (ay + ah))
            if dx < 0 and dy < 0:
                overlaps.append({"a": a, "b": b, "gapMm": round(-min(-dx, -dy), 3)})
            else:
                gap = math.hypot(max(dx, 0.0), max(dy, 0.0))
                # 和 fits() 用同一把尺：正好落在 0.8mm 边界上的排布是合法结果，
                # 不能因为浮点误差（0.8 -> 0.7999999999999998）在评审里报 warning。
                if gap < 0.8 - 1e-6:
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
            # 晶振负载电容：评审只做“别甩太远”的粗筛（≤6mm 在 8MHz 上完全能用）。
            # 更严的“贴晶振 3mm”由派生的布局约束单独跟踪、单独报。
            kind, limit = "crystal", 6.0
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


def add_keepout_areas(board, keepouts, board_w, board_h):
    """把器件禁布区（天线净空）裁到板内，写成 KiCad rule area。

    选 rule area 而不是「铺铜时手动挖一块」是因为它一处定义三处生效：
      - ZONE_FILLER 自动绕开（顶/底层 GND 铺铜都挖空）；
      - ExportSpecctraDSN 自动导出 (keepout ...) 给 Freerouting，布线绕开；
      - KiCad DRC 也把它当禁布区检查。
    只禁走线/过孔/铺铜，不禁器件（器件避让由布局器 fits() 负责）。
    """
    areas = []
    for k in keepouts:
        kx, ky, kw, kh = k["rect"]
        x0, y0 = max(0.0, kx), max(0.0, ky)
        x1, y1 = min(board_w, kx + kw), min(board_h, ky + kh)
        if x1 - x0 <= 0.05 or y1 - y0 <= 0.05:
            continue
        z = pcbnew.ZONE(board)
        z.SetIsRuleArea(True)
        # 名字里带 kind:owner，board-ir.json 读回时靠它标归属（antenna:U1）
        try:
            z.SetZoneName("%s:%s" % (k["kind"], k["owner"]))
        except Exception:
            pass
        z.SetDoNotAllowZoneFills(True)
        z.SetDoNotAllowTracks(True)
        z.SetDoNotAllowVias(True)
        z.SetDoNotAllowPads(False)
        z.SetDoNotAllowFootprints(False)
        ls = pcbnew.LSET()
        ls.AddLayer(pcbnew.F_Cu)
        ls.AddLayer(pcbnew.B_Cu)
        z.SetLayerSet(ls)
        ol = z.Outline()
        ol.NewOutline()
        for px, py in ((x0, y0), (x1, y0), (x1, y1), (x0, y1)):
            ol.Append(pcbnew.VECTOR2I(MM(px), MM(py)))
        board.Add(z)
        areas.append({
            "kind": k["kind"],
            "owner": k["owner"],
            "x": round(x0, 3),
            "y": round(y0, 3),
            "width": round(x1 - x0, 3),
            "height": round(y1 - y0, 3),
            "noTracks": True,
            "noVias": True,
            "noPour": True,
        })
    return areas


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
    # 板框下限：20mm 已经放得下两颗 M2 孔（3mm 内缩 + 3.4mm 孔区）。以前卡 25mm，
    # 结果是 24.7mm 高的板明明能打孔却被当成“太小不打孔”，四角空着。
    if not finish.get("mountingHoles") or w_mm < 20.0 or h_mm < 20.0:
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

    # 契约版本：TS 侧 PcbSpec 与这个脚本是一份契约的两端。版本对不上说明
    # 两边字段含义已经分叉（例如宽度单位从 mm 变 mil），继续跑只会产出一块
    # 看着正常、实际全错的板。宁可当场停下。老文件没有 schema 字段，放行。
    spec_schema = spec.get("schema")
    if spec_schema is not None and spec_schema != PCB_SPEC_SCHEMA:
        print(
            "CONTRACT_FAIL: pcb-spec.json 的 schema 是 %r，本工具要 %r；"
            "先同步 tools/pcb_layout.py 与 src/emit/pcb.ts 再出板" % (spec_schema, PCB_SPEC_SCHEMA)
        )
        return 2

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

    def fits(r, ignore=None, allow_ring=None):
        x, y, w, h = r
        if x < margin or y < margin:
            return False
        # 用 1e-6mm 容差：候选点常常正好落在“间距=clearance”的边界上，
        # 浮点误差（1.9+3.05+0.8 = 5.750000000000001 > 5.75）会把合法位置误判成重叠
        eps = 1e-6
        for ref, (ax, ay, aw, ah) in rect_of.items():
            if ref == ignore:
                continue
            # 预留给某组子器件的“环”：只允许它自己的子器件进来
            if ref.startswith("__ring_") and allow_ring and ref.startswith("__ring_" + allow_ring + "_"):
                continue
            if (x < ax + aw + clearance - eps and ax < x + w + clearance - eps
                    and y < ay + ah + clearance - eps and ay < y + h + clearance - eps):
                return False
        # 器件的禁布区（天线净空）：别的器件/子器件都不许压进去
        for k in all_keepouts():
            if k["owner"] == ignore:
                continue
            kx, ky, kw, kh = k["rect"]
            if (x < kx + kw + clearance - eps and kx < x + w + clearance - eps
                    and y < ky + kh + clearance - eps and ky < y + h + clearance - eps):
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
    big_c_by_ref = {c["ref"]: c for c, _ in bigs}
    fp_of = {c["ref"]: fp for c, fp in placed}

    # ---- 关键子器件：先规划“环”，父器件落位时按环留空 ----
    # 一块板能不能用，八成看“该挨着的有没有挨着”。晶振要贴 OSC 脚、复位电容要贴
    # NRST、去耦电容要贴电源脚。如果等所有器件排完再挪，IC 周围早被别人的走线区占
    # 满了，只能把电容甩到 10mm 外。所以顺序反过来：
    #   1) 先决定每个子器件贴父器件的哪条边、占多宽；
    #   2) 父器件落位时，那条边就按这个宽度留出空地（环）；
    #   3) 父器件一落位，子器件立刻进环，别人抢不走。
    spec_of = {c["ref"]: c for c, _ in placed}

    # ---- 禁布区（天线净空等）：封装自带，坐标跟着器件走 ----
    def comp_keepouts(c, fp):
        """器件禁布区在板坐标下的矩形（mm）。布局器全程 rotation=0，直接平移。"""
        out = []
        if not c.get("keepouts"):
            return out
        px = fp.GetPosition().x / 1e6
        py = fp.GetPosition().y / 1e6
        for k in c["keepouts"]:
            out.append({
                "owner": c["ref"],
                "kind": k.get("kind", "keepout"),
                "rect": (px + k["x0"], py + k["y0"], k["x1"] - k["x0"], k["y1"] - k["y0"]),
            })
        return out

    def all_keepouts():
        out = []
        for c, fp in placed:
            if c["ref"] not in rect_of:
                continue  # 还没落位的先不算，免得挂在原点把别人挡住
            out.extend(comp_keepouts(c, fp))
        return out

    def keepout_sides(ref):
        """父器件哪几条边被自己的禁布区占着：那条边没法贴子器件，环规划跳过"""
        c, f = spec_of[ref], fp_of[ref]
        if not c.get("keepouts"):
            return set()
        x, y, w, h = raw_bbox(f)
        cx, cy = x + w / 2, y + h / 2
        sides = set()
        for k in comp_keepouts(c, f):
            kx, ky, kw, kh = k["rect"]
            dx, dy = kx + kw / 2 - cx, ky + kh / 2 - cy
            if abs(dx) * h >= abs(dy) * w:
                sides.add("R" if dx > 0 else "L")
            else:
                sides.add("B" if dy > 0 else "T")
        return sides

    def center_of(fp):
        x, y, w, h = raw_bbox(fp)
        return x + w / 2, y + h / 2

    def pad_side(parent_ref, nets):
        """这组网络的焊盘在父器件的哪条边上；分布多条边时返回 None"""
        pf = fp_of[parent_ref]
        cxp, cyp = center_of(pf)
        pw, ph = size_mm(pf)
        sides = []
        for pad in pf.Pads():
            if (spec_of[parent_ref].get("pads") or {}).get(str(pad.GetNumber())) not in nets:
                continue
            dx = pad.GetPosition().x / 1e6 - cxp
            dy = pad.GetPosition().y / 1e6 - cyp
            if abs(dx) * ph >= abs(dy) * pw:
                sides.append("L" if dx < 0 else "R")
            else:
                sides.append("T" if dy < 0 else "B")
        if not sides:
            return None
        uniq = set(sides)
        return sides[0] if len(uniq) == 1 else None

    def pad_side_dist(parent_ref, nets):
        """这组网络的焊盘离父器件四条边各有多近（mm）"""
        pf = fp_of[parent_ref]
        x, y, w, h = raw_bbox(pf)
        dist = {s: 1e9 for s in "LTRB"}
        pc = spec_of[parent_ref]
        for pad in pf.Pads():
            if (pc.get("pads") or {}).get(str(pad.GetNumber())) not in nets:
                continue
            bb = pad.GetBoundingBox()
            px = bb.GetX() / 1e6 + bb.GetWidth() / 2e6
            py = bb.GetY() / 1e6 + bb.GetHeight() / 2e6
            for s, d in (("L", px - x), ("R", x + w - px), ("T", py - y), ("B", y + h - py)):
                dist[s] = min(dist[s], d)
        return dist

    kids_of = {}
    child_refs = set()
    for con in spec.get("constraints", []):
        if con.get("kind") != "near":
            continue
        a, b = con["a"], con["b"]
        if a in fp_of and b in fp_of and a != b:
            kids_of.setdefault(b, []).append((a, float(con.get("maxMm", 5)), constraint_nets(con)))
            child_refs.add(a)

    ring = {}     # parent -> {"L": [depth, span], ...}
    kid_side = {}  # child -> (parent, side)

    def block_of(ref):
        """父器件给子器件留位时按子器件自己的肉身算，不算它自己的环。
        晶振的负载电容改走晶振的上下边（那里地方大），而不是夹在晶振和 MCU
        之间——那样会把晶振顶到 6mm 外，正好违背“贴 OSC 脚”的目的。"""
        return size_mm(fp_of[ref])

    # 嵌套：先算子器件的环，父器件按“块”给子器件留位置；跑三轮足够
    for _ in range(3):
        for parent, items in kids_of.items():
            pw, ph = size_mm(fp_of[parent])
            slots = ring.setdefault(parent, {s: [0.0, 0.0] for s in "LTRB"})
            for s in "LTRB":
                slots[s] = [0.0, 0.0]
            # 紧的先安排，免得宽松的把好位置占了
            # 自己也是别人的子器件时（晶振属于 MCU），它的小孩只往上下放：
            # 左右那两侧正对着 MCU，夹在中间会把晶振顶远，得不偿失。
            allowed = "TB" if parent in child_refs else "LTRB"
            # 带天线净空的模组：净空占着的那条边不许贴子器件（也不给它留环）
            _blocked = keepout_sides(parent)
            allowed = "".join(s for s in allowed if s not in _blocked) or allowed
            # 信号脚锁死的那几条边留给信号器件（晶振、复位），去耦电容别去挤，
            # 否则 MCU 左边的复位电容会被 5 个 3V3 电容顶到 15mm 外。
            locked = set()
            for _c, _mx, _n in items:
                if _n and not all(is_power_net(x) for x in _n):
                    _s = pad_side(parent, _n)
                    if _s:
                        locked.add(_s)
            for child, mx, nets in sorted(items, key=lambda t: t[1]):
                cw, ch = block_of(child) if child in fp_of else size_mm(fp_of[child])
                side = pad_side(parent, nets) if nets else None
                if side is not None and side not in allowed:
                    side = None
                if side is None:
                    # 电源脚分布在四条边（或所在那条边被天线禁布区占了）：
                    # 往“没被信号占住”的那几条边里，挑离电源焊盘最近的那条；
                    # 距离差不多时先填已有子器件的那条边，让去耦电容排成一排。
                    pool = [s for s in allowed if s not in locked] or list(allowed)
                    if nets:
                        sd = pad_side_dist(parent, nets)
                        side = min(pool, key=lambda s: (round(sd[s], 1), 0 if slots[s][1] > 0 else 1, slots[s][1]))
                    else:
                        side = min(pool, key=lambda s: slots[s][1])
                depth, span = (cw, ch) if side in "LR" else (ch, cw)
                # 父器件那条边得装得下，装不下就换一条最空的边
                edge_len = ph if side in "LR" else pw
                _ps = pad_side(parent, nets) if nets else None
                if slots[side][1] + span + 1.0 > edge_len + 2.0 and _ps and _ps in allowed:
                    alt = min(allowed, key=lambda s: slots[s][1])
                    if slots[alt][1] + span + 1.0 <= (ph if alt in "LR" else pw) + 2.0:
                        side = alt
                slots[side][0] = max(slots[side][0], depth + clearance + 0.4)
                slots[side][1] += span + 1.0
                if child in fp_of:
                    kid_side[child] = (parent, side)

    def ring_of(ref):
        r = ring.get(ref)
        if not r:
            return 0.0, 0.0, 0.0, 0.0
        return r["L"][0], r["T"][0], r["R"][0], r["B"][0]

    def register_rings(ref):
        """默认不登记环。环是“摆父器件时留出来的空地”，子器件在父器件落位的
        同一刻就搬进去了，不需要再把这块地标成占用——一标，旁边的兄弟器件
        （比如同样要贴 MCU 左边的复位电阻）就再也进不来，只能被甩到 15mm 外。"""
        if not REGISTER_RINGS:
            return
        if ref not in rect_of or ref.startswith("__ring_"):
            return
        px, py, pw2, ph2 = rect_of[ref]
        for sd, (depth, _span) in (ring.get(ref) or {}).items():
            if depth <= 0:
                continue
            if sd == "L":
                rect_of["__ring_%s_L" % ref] = (px - depth, py, depth, ph2)
            elif sd == "R":
                rect_of["__ring_%s_R" % ref] = (px + pw2, py, depth, ph2)
            elif sd == "T":
                rect_of["__ring_%s_T" % ref] = (px, py - depth, pw2, depth)
            else:
                rect_of["__ring_%s_B" % ref] = (px, py + ph2, pw2, depth)

    # ---- 簇：必须彼此挨着的几颗器件，作为一块整体去找位置 ----
    # 晶振是典型：Y1 要贴 MCU 的 OSC 脚，C8/C9 又要贴 Y1。如果让 Y1 先落位、
    # 电容再逐颗找空位，第一颗能贴住，第二颗只能往外一层——C9 就是这么跑到
    # 6.4mm 的。改成先把三颗的相对位置算好，再整体搬进去，间距就是设计值。
    def pad_offsets(ref):
        """焊盘相对本器件包围盒左上角的偏移，跟器件当前摆在哪无关"""
        x0, y0, _, _ = raw_bbox(fp_of[ref])
        out = []
        for pad in fp_of[ref].Pads():
            bb = pad.GetBoundingBox()
            out.append(
                (
                    str(pad.GetNumber()),
                    bb.GetX() / 1e6 - x0,
                    bb.GetY() / 1e6 - y0,
                    bb.GetWidth() / 1e6,
                    bb.GetHeight() / 1e6,
                )
            )
        return out

    pad_cache = {}

    def pad_off(ref):
        if ref not in pad_cache:
            pad_cache[ref] = pad_offsets(ref)
        return pad_cache[ref]

    def virtual_gap(a_ref, a_org, b_ref, b_org, nets):
        """两块“虚拟摆放”的器件之间，指定网络焊盘的最近间距"""
        best = None
        for numa, ax, ay, aw, ah in pad_off(a_ref):
            if (spec_of[a_ref].get("pads") or {}).get(numa) not in nets:
                continue
            for numb, bx2, by2, bw2, bh2 in pad_off(b_ref):
                if (spec_of[b_ref].get("pads") or {}).get(numb) not in nets:
                    continue
                gx = max(
                    a_org[0] + ax - (b_org[0] + bx2 + bw2),
                    b_org[0] + bx2 - (a_org[0] + ax + aw),
                    0.0,
                )
                gy = max(
                    a_org[1] + ay - (b_org[1] + by2 + bh2),
                    b_org[1] + by2 - (a_org[1] + ay + ah),
                    0.0,
                )
                g = math.hypot(gx, gy)
                if best is None or g < best:
                    best = g
        return best

    kid_meta = {}
    for _p, _items in kids_of.items():
        for _c, _mx, _n in _items:
            kid_meta.setdefault(_p, {})[_c] = (_mx, _n or set())

    cluster_roots = {r for r in kids_of if r in child_refs and r in fp_of}
    cluster_cache = {}

    def build_local(root, members, assign, gapv=0.7):
        """按 assign（每颗贴哪条边）算出相对 root 左上角的坐标"""
        rw, rh = size_mm(fp_of[root])
        out = []
        for side in "LTRB":
            group = [m for m, s in zip(members, assign) if s == side]
            if not group:
                continue
            if side in "LR":
                total = sum(size_mm(fp_of[m])[1] for m in group) + gapv * (len(group) - 1)
                cur = (rh - total) / 2
                for m in group:
                    w, h = size_mm(fp_of[m])
                    x = (-clearance - w) if side == "L" else (rw + clearance)
                    out.append((m, x, cur, w, h))
                    cur += h + gapv
            else:
                total = sum(size_mm(fp_of[m])[0] for m in group) + gapv * (len(group) - 1)
                cur = (rw - total) / 2
                for m in group:
                    w, h = size_mm(fp_of[m])
                    y = (-clearance - h) if side == "T" else (rh + clearance)
                    out.append((m, cur, y, w, h))
                    cur += w + gapv
        return out

    def cluster_layout(root):
        """挑一种“每颗贴哪条边”的组合，判据是：先满足距离上限，再取最紧的"""
        if root in cluster_cache:
            return cluster_cache[root]
        members = [m for m in kid_meta.get(root, {}) if m in fp_of and m not in attached_set]
        if not members:
            cluster_cache[root] = None
            return None
        _par, side = kid_side.get(root, (None, None))
        facing = {"L": "R", "R": "L", "T": "B", "B": "T"}.get(side)
        _blocked = keepout_sides(root)
        free = [s for s in "LTRB" if s != facing and s not in _blocked]
        best = None
        for assign in itertools.product(free, repeat=len(members)):
            # 同一条边最多两颗；三颗会排成长条，把整簇撑得没法塞进环里
            if any(assign.count(s) > 2 for s in free):
                continue
            rects = build_local(root, members, assign)
            worst_over = 0.0
            worst_gap = 0.0
            for m, dx, dy, w, h in rects:
                mx, nets = kid_meta[root][m]
                g = virtual_gap(m, (dx, dy), root, (0.0, 0.0), nets)
                if g is None:
                    g = 99.0
                worst_over = max(worst_over, g - mx)
                worst_gap = max(worst_gap, g)
            xs = [dx for _m, dx, _dy, w, _h in rects] + [0.0]
            ys = [dy for _m, _dx, dy, _w, h in rects] + [0.0]
            rw, rh = size_mm(fp_of[root])
            x1 = max([dx + w for _m, dx, _dy, w, _h in rects] + [rw])
            y1 = max([dy + h for _m, _dx, dy, _w, h in rects] + [rh])
            area = (x1 - min(xs)) * (y1 - min(ys))
            score = (round(max(worst_over, 0.0), 2), round(worst_gap, 2), round(area, 1))
            if best is None or score < best[0]:
                best = (score, rects, assign)
        cluster_cache[root] = (best[1], best[2])
        return cluster_cache[root]

    def anchor_rects(parent, nets, child=None):
        """父器件上、属于 nets 的焊盘（父器件当前坐标下的绝对矩形）"""
        pc = spec_of[parent]
        want = set(nets or [])
        if child is not None:
            shared = want & set((spec_of[child].get("pads") or {}).values())
            if shared:
                want = shared
        anchors = []
        for pad in fp_of[parent].Pads():
            if (pc.get("pads") or {}).get(str(pad.GetNumber())) not in want:
                continue
            bb = pad.GetBoundingBox()
            anchors.append((bb.GetX() / 1e6, bb.GetY() / 1e6, bb.GetWidth() / 1e6, bb.GetHeight() / 1e6))
        return anchors

    def edge_cands(prect, w, h, anchors):
        """贴着锚点焊盘所在的那条边，由近及远列候选位置"""
        bx, by, bw, bh = prect
        cxp, cyp = bx + bw / 2, by + bh / 2
        order = []
        for ax, ay, aw, ah in anchors:
            acx, acy = ax + aw / 2, ay + ah / 2
            if abs(acx - cxp) * bh >= abs(acy - cyp) * bw:
                s = "L" if acx < cxp else "R"
            else:
                s = "T" if acy < cyp else "B"
            if s not in order:
                order.append(s)
        for s in "LTRB":
            if s not in order:
                order.append(s)

        def edge_anchor(side):
            if side in "LR":
                ys = [ay + ah / 2 for ax, ay, aw, ah in anchors] or [cyp]
                return min(ys)
            xs = [ax + aw / 2 for ax, ay, aw, ah in anchors] or [cxp]
            return min(xs)

        cands = []
        for rank, side in enumerate(order):
            base = edge_anchor(side)
            for k in range(0, 25):
                for sign in ((0,) if k == 0 else (1, -1)):
                    d = sign * k * 0.5
                    if side == "L":
                        x, y = bx - clearance - w, base - h / 2 + d
                    elif side == "R":
                        x, y = bx + bw + clearance, base - h / 2 + d
                    elif side == "T":
                        x, y = base - w / 2 + d, by - clearance - h
                    else:
                        x, y = base - w / 2 + d, by + bh + clearance
                    cands.append((rank, abs(d), x, y))
        return sorted(cands)

    def attach_cluster(root, parent, mx, nets):
        """整簇一起搬：root 贴 parent，root 的子器件跟着走，间距在设计时就定了"""
        plan = cluster_layout(root)
        if not plan:
            return False
        rects, _assign = plan
        fa = fp_of[root]
        moves = [root] + [m for m, _dx, _dy, _w, _h in rects]
        keep = {r: fp_of[r].GetPosition() for r in moves}
        rw, rh = size_mm(fa)
        anchors = anchor_rects(parent, nets, root)
        for _, _, x, y in edge_cands(rect_of[parent], rw, rh, anchors):
            if not fits((x, y, rw, rh), ignore=root, allow_ring=parent):
                continue
            set_center(fa, x + rw / 2, y + rh / 2)
            if nets:
                g = pad_gap(spec_of[root], pad_rects(fa), spec_of[parent], pad_rects(fp_of[parent]), nets)
                if g is not None and g > mx:
                    continue
            ok = True
            for m, dx, dy, w, h in rects:
                mr = (x + dx, y + dy, w, h)
                if not fits(mr, ignore=m, allow_ring=parent):
                    ok = False
                    break
            if not ok:
                continue
            # 记录 root 的位置，再把子器件搬到设计好的相对位置
            rect_of[root] = (x, y, rw, rh)
            for m, dx, dy, w, h in rects:
                fm = fp_of[m]
                set_center(fm, x + dx + w / 2, y + dy + h / 2)
                rect_of[m] = (x + dx, y + dy, w, h)
            attached_set.add(root)
            attached_set.update(m for m, _a, _b, _c, _d in rects)
            register_rings(root)
            return True
        for r in moves:
            fp_of[r].SetPosition(keep[r])
        return False

    def attach_to_parent(child, parent, mx, nets):
        """把 child 摆到 parent 在 nets 上的焊盘旁边（≤mx），成功返回 True"""
        if child not in fp_of or parent not in fp_of or child in attached_set:
            return child in attached_set
        if child in cluster_roots and attach_cluster(child, parent, mx, nets):
            return True
        fa, fb = fp_of[child], fp_of[parent]
        keep_pos = fa.GetPosition()  # 试摆失败要退回原位，否则器件会留在半路的试探点上
        bx, by, bw, bh = rect_of[parent]
        w, h = size_mm(fa)
        pc = spec_of[parent]
        anchors = anchor_rects(parent, nets, child)

        # 不走“全板栅格瞎扫”，而是按边槽位落子：先看锚点焊盘在哪条边，
        # 再在离焊盘最近的位置贴上去，沿边小步挪。这样出来的位置可解释，
        # 也不会因为栅格刚好跨过窄缝就放弃。
        for _, _, x, y in edge_cands((bx, by, bw, bh), w, h, anchors):
            set_center(fa, x + w / 2, y + h / 2)
            rb = raw_bbox(fa)
            if not fits(rb, ignore=child, allow_ring=parent):
                continue
            # 子器件自己也带环（晶振要带两侧的负载电容）时，连它的环一起验，
            # 不然晶振塞进去了，电容却贴不上去。
            cl, ct, cr, cb = ring_of(child)
            blk = (rb[0] - cl, rb[1] - ct, rb[2] + cl + cr, rb[3] + ct + cb)
            if (cl or ct or cr or cb) and not fits(blk, ignore=child, allow_ring=parent):
                continue
            if nets:
                g = pad_gap(spec_of[child], pad_rects(fa), pc, pad_rects(fb), nets)
                if g is not None and g > mx:
                    continue
            rect_of[child] = rb
            attached_set.add(child)
            register_rings(child)
            # 子器件的子器件（电容贴晶振这种）现在就跟着落位，别再等后面抢位置
            for grand, gmx, gnets in kids_of.get(child, []):
                if grand in fp_of:
                    attach_to_parent(grand, child, gmx, gnets)
            return True
        fa.SetPosition(keep_pos)
        return False

    attached_set = set()
    x_cursor, y_cursor, row_h = margin, margin, 0.0
    for c, fp in sorted(bigs, key=lambda t: -(size_mm(t[1])[0] * size_mm(t[1])[1])):
        if c["ref"] in attached_set:
            continue  # 已经被父器件的环收走了，别再用货架位置盖回去
        w, h = size_mm(fp)
        hl, ht, hr, hb = ring_of(c["ref"])
        if x_cursor + hl + w + hr > margin + usable and x_cursor > margin:
            x_cursor, y_cursor, row_h = margin, y_cursor + row_h + row_gap, 0.0
        set_center(fp, x_cursor + hl + w / 2, y_cursor + ht + h / 2)
        rect_of[c["ref"]] = raw_bbox(fp)
        register_rings(c["ref"])
        x_cursor += hl + w + hr + gap
        row_h = max(row_h, ht + h + hb)
        # 父器件刚落地，立刻把该挨着的拉过来
        for child, mx, nets in kids_of.get(c["ref"], []):
            if child in fp_of:
                attach_to_parent(child, c["ref"], mx, nets)

    # 网络 -> 成员，用来判断「这个小器件是谁的」
    members = {}
    for c in spec["components"]:
        for net in set(c.get("pads", {}).values()):
            members.setdefault(net, set()).add(c["ref"])
    big_by_ref = {c["ref"]: fp for c, fp in bigs}
    big_c_by_ref = {c["ref"]: c for c, _ in bigs}

    # 环里没放下的（比如父器件那条边被别人的器件挡住），在这儿再试一次：
    # 这次允许围着父器件四条边找，仍然按“具体焊盘”的距离判定。
    for con in spec.get("constraints", []):
        if con.get("kind") != "near":
            continue
        a, b, mx = con["a"], con["b"], float(con.get("maxMm", 5))
        if a in fp_of and b in fp_of:
            attach_to_parent(a, b, mx, constraint_nets(con))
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
        if c["ref"] in attached_set:
            continue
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
        step = 0.5
        reach = 18.0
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
            if c["ref"] in attached_set:
                continue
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
                # 0.5mm 栅格会整格跨过窄缝（晶振和 QFP 之间只剩 0.4mm 那种），
                # 失败后改用 0.125mm 细栅格在焊盘附近再扫一遍。
                fine = []
                ay0 = min(a[1] for a in anchors)
                ay1 = max(a[1] + a[3] for a in anchors)
                ax0 = min(a[0] for a in anchors)
                ax1 = max(a[0] + a[2] for a in anchors)
                y = ay0 - 12.0
                while y < ay1 + 12.0:
                    x = ax0 - 12.0
                    while x < ax1 + 12.0:
                        fine.append((x, y))
                        x += 0.125
                    y += 0.125
                for dist, x, y in sorted(((anchor_gap(p), p[0], p[1]) for p in fine), key=lambda t: t[0]):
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
    spec_by_ref = {c["ref"]: c for c in spec["components"]}
    violations = []
    constraint_report = []

    def gap_of(r1, r2):
        dx = max(r1[0] - (r2[0] + r2[2]), r2[0] - (r1[0] + r1[2]), 0.0)
        dy = max(r1[1] - (r2[1] + r2[3]), r2[1] - (r1[1] + r1[3]), 0.0)
        return math.hypot(dx, dy)

    def near_gap(a, b, nets):
        """约束的实际距离：点名了网络就用焊盘距离，否则退回外框距离"""
        if a not in rect_of or b not in rect_of:
            return 999.0
        if nets:
            g = pad_gap(spec_by_ref.get(a, {}), pad_rects(fp_by_ref[a]),
                        spec_by_ref.get(b, {}), pad_rects(fp_by_ref[b]), nets)
            if g is not None:
                return g
        return gap_of(rect_of[a], rect_of[b])

    def move_near(a, b, max_mm, nets=None):
        """把 a 挪到 b 周围最近的**可用**空位，间距不超过 max_mm"""
        if a not in fp_by_ref or b not in fp_by_ref:
            return "器件不存在"
        fa = fp_by_ref[a]
        keep_pos = fa.GetPosition()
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
                if d <= max_mm + (4.0 if nets else 0.0):
                    cands.append((d, x, y))
                x += step
            y += step
        if not cands:
            return "约束半径内没有候选位置"
        cands.sort()
        for _, x, y in cands:
            set_center(fa, x + w / 2, y + h / 2)
            rb = raw_bbox(fa)
            if not fits(rb, ignore=a):
                continue
            if nets and pad_gap(spec_by_ref[a], pad_rects(fa), spec_by_ref[b],
                                pad_rects(fp_by_ref[b]), nets) is not None:
                if pad_gap(spec_by_ref[a], pad_rects(fa), spec_by_ref[b],
                           pad_rects(fp_by_ref[b]), nets) > max_mm:
                    continue
            rect_of[a] = rb
            return None
        fa.SetPosition(keep_pos)
        return "约束半径内所有位置都被占用"

    def move_to_edge(ref):
        if ref not in fp_by_ref:
            return "器件不存在"
        f = fp_by_ref[ref]
        r = rect_of[ref]
        w, h = size_mm(f)
        max_y = max(y + hh for _, y, _, hh in rect_of.values())
        max_x = max(x + ww for x, _, ww, _ in rect_of.values())
        # 已经在某条边上（≤2mm）就别挪：货架把连接器放在第一行/第一列时本来就在边上，
        # 再按“左边→上边→…”从零盲扫会把它甩到另一条边去、把板框撑大一圈
        # （天线净空把去耦赶到左列之后，J2 就这样从顶边被甩到了左下角，板高多出 10mm）。
        x0, y0, _, _ = r
        if min(x0, y0, max_x - (x0 + w), max_y - (y0 + h)) <= 2.0:
            return ""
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

    edge_pending = []
    for con in spec.get("constraints", []):
        if con.get("kind") == "near":
            a, b, mx = con["a"], con["b"], float(con.get("maxMm", 5))
            nets = constraint_nets(con)
            g = near_gap(a, b, nets)
            fixed = False
            if g > mx:
                why = move_near(a, b, mx, nets)
                g = near_gap(a, b, nets)
                if g > mx:
                    violations.append("%s 距 %s %.2fmm，超过 %.1fmm%s" % (a, b, g, mx, "（" + why + "）" if why else ""))
                else:
                    fixed = True
                    print("constraint_fix: %s -> near %s %.2fmm" % (a, b, g))
            else:
                print("constraint_ok: %s near %s %.2fmm" % (a, b, g))
            constraint_report.append({
                "kind": "near", "a": a, "b": b, "maxMm": mx, "nets": nets,
                "gapMm": round(g, 3), "ok": g <= mx, "moved": fixed,
            })
        elif con.get("kind") == "edge":
            # 板框是“内容 + 边距”反推出来的，此刻还没有最终尺寸，
            # 只能先把连接器贴到临时边界；真实“离板边多远”等板框定稿后再算。
            ref = con["ref"]
            if ref not in rect_of:
                violations.append("%s 不存在，无法贴边" % ref)
                constraint_report.append({"kind": "edge", "ref": ref, "ok": False})
                continue
            why = move_to_edge(ref)
            if why:
                violations.append("%s 未能贴边（%s）" % (ref, why))
            elif why is None:
                print("constraint_fix: %s -> edge" % ref)
            edge_pending.append({"ref": ref, "moved": why is None})

    real_rects = [r for k, r in rect_of.items() if not k.startswith("__ring_")]
    max_x = max(x + w for x, y, w, h in real_rects)
    max_y = max(y + h for x, y, w, h in real_rects)
    # 板框按实际内容收边，不再用预估板宽留一大片空铜
    board_w = max(20.0, max_x + margin)
    board_h = max(20.0, max_y + margin)

    finish = spec.get("finish") or {}
    mounting_holes = add_mounting_holes(board, board_w, board_h, finish, rect_of)
    mounting_rail = 0.0
    if not mounting_holes and finish.get("mountingHoles") and board_w >= 20.0 and board_h >= 20.0:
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

    # 分配网络
    for c, fp in placed:
        for pad in fp.Pads():
            name = c.get("pads", {}).get(pad.GetNumber())
            if name:
                pad.SetNet(ensure_net(board, name))

    # 最后兜一道：任何两个器件的肉身都不许压在一起。
    # 前面几步（贴边、扩安装边、角上让位）都是各自独立挪的，可能刚好挪出
    # 0.1~0.3mm 的压边；这里按“重叠浅的那个方向”把其中一个推开。
    def resolve_overlaps(rounds=12):
        fixed = 0
        for _ in range(rounds):
            moved = False
            refs = [k for k in rect_of if not k.startswith("__ring_")]
            for i, a in enumerate(refs):
                for b in refs[i + 1:]:
                    if a not in rect_of or b not in rect_of:
                        continue
                    ax, ay, aw, ah = rect_of[a]
                    bx, by, bw, bh = rect_of[b]
                    ox = min(ax + aw, bx + bw) - max(ax, bx)
                    oy = min(ay + ah, by + bh) - max(ay, by)
                    # 和 fits() 同一把尺子：正好隔 0.8mm（clearance）是合法的，
                    # 浮点误差会把它算成 1e-16mm 的重叠，然后被白白推开 0.2mm。
                    # 一推就连锁推 20 多颗（deoverlap_fixes: 25），整块板被撑大一圈。
                    if ox <= -clearance + 1e-6 or oy <= -clearance + 1e-6:
                        continue
                    if ox < oy:
                        push = ox + clearance + 0.2
                        if ax <= bx:
                            nx, ny = bx + push, by
                        else:
                            nx, ny = bx - push, by
                    else:
                        push = oy + clearance + 0.2
                        if ay <= by:
                            nx, ny = bx, by + push
                        else:
                            nx, ny = bx, by - push
                    f = fp_by_ref.get(b)
                    if f is None:
                        continue
                    nx = max(margin, nx)
                    ny = max(margin, ny)
                    set_center(f, nx + bw / 2, ny + bh / 2)
                    rect_of[b] = raw_bbox(f)
                    for k in [k for k in rect_of if k.startswith("__ring_%s_" % b)]:
                        del rect_of[k]
                    register_rings(b)
                    moved = True
                    fixed += 1
            if not moved:
                break
        return fixed

    # 以真实几何重新同步一遍：前面凡是“试摆失败”的器件，位置和记录可能不同步
    for ref, fp in fp_by_ref.items():
        rect_of[ref] = raw_bbox(fp)
    deoverlap = resolve_overlaps()
    for ref, fp in fp_by_ref.items():
        rect_of[ref] = raw_bbox(fp)
    if deoverlap:
        print("deoverlap_fixes:", deoverlap)
    real_rects = [r for k, r in rect_of.items() if not k.startswith("__ring_")]
    board_w = max(board_w, max(x + w for x, y, w, h in real_rects) + margin)
    board_h = max(board_h, max(y + h for x, y, w, h in real_rects) + margin)

    # 板框尺寸定稿之后，再把连接器按“垂直最近边”推回板边。
    #
    # 为什么非补这一步：贴边 → 加安装边 → 去重叠 是三步独立位移，
    # 每一步都可能把连接器推离板边。实测黄金路径上 USB-C 被推到离边 7mm——
    # 板子电气完全正常，但线插不进去，等于白做。约束必须在几何定稿后
    # 再确认一次，不能在“还没定尺寸”的时候就当它满足了。
    def snap_connectors(limit_mm=2.0):
        moved = []
        for item in edge_pending:
            ref = item["ref"]
            r = rect_of.get(ref)
            f = fp_by_ref.get(ref)
            if r is None or f is None:
                continue
            x, y, w, h = r
            gaps = {
                "left": x,
                "top": y,
                "right": board_w - (x + w),
                "bottom": board_h - (y + h),
            }
            side = min(gaps, key=gaps.get)
            if gaps[side] <= limit_mm:
                continue
            nx, ny = x, y
            if side == "left":
                nx = margin
            elif side == "right":
                nx = board_w - w - margin
            elif side == "top":
                ny = margin
            else:
                ny = board_h - h - margin
            set_center(f, nx + w / 2, ny + h / 2)
            rect_of[ref] = raw_bbox(f)
            moved.append("%s->%s(%.1fmm)" % (ref, side, gaps[side]))
        return moved

    snapped = snap_connectors()
    if snapped:
        resolve_overlaps(4)
        for ref, fp in fp_by_ref.items():
            rect_of[ref] = raw_bbox(fp)
        real_rects = [r for k, r in rect_of.items() if not k.startswith("__ring_")]
        board_w = max(board_w, max(x + w for x, y, w, h in real_rects) + margin)
        board_h = max(board_h, max(y + h for x, y, w, h in real_rects) + margin)
        print("snap_edge:", " ".join(snapped))

    # 天线禁布区（板内部分）写成 KiCad rule area：铺铜挖空 + DSN keepout + DRC 三处生效
    keepout_areas = add_keepout_areas(board, all_keepouts(), board_w, board_h)
    if keepout_areas:
        print("keepout_areas:", " ".join("%s@%s %.1fx%.1f" % (
            a["kind"], a["owner"], a["width"], a["height"]) for a in keepout_areas))

    # 板框在所有位移之后才画，避免“器件被推到框外”这种自相矛盾
    corner_r = add_rounded_outline(board, board_w, board_h, finish.get("cornerRadiusMm", 0))

    pcbnew.SaveBoard(pcb_path, board)

    layout = review_layout(board, rect_of, board_w, board_h, spec.get("powerNets", []))
    # 板框定稿后才知道“离板边”到底有多远，这里补算连接器的真实贴边距离。
    for item in edge_pending:
        ref = item["ref"]
        r = rect_of.get(ref)
        if r is None:
            continue
        x, y, w, h = r
        gap = min(x, y, board_w - (x + w), board_h - (y + h))
        ok = gap <= 2.0
        if not ok:
            violations.append("%s 距板边 %.2fmm，超过 2.0mm" % (ref, gap))
        constraint_report.append({
            "kind": "edge", "ref": ref, "edgeMm": round(gap, 3),
            "ok": ok, "moved": item["moved"],
        })
    layout["constraints"] = constraint_report
    layout["constraintNotes"] = spec.get("constraintNotes", [])
    # 禁布区复核：除了主人自己，任何器件的肉身都不许伸进禁布区
    keepout_hits = []
    for k in all_keepouts():
        for ref, r in rect_of.items():
            if ref.startswith("__ring_") or ref == k["owner"]:
                continue
            if rect_gap(k["rect"], r) <= 0.0:
                keepout_hits.append("%s 压进 %s 的 %s 禁布区" % (ref, k["owner"], k["kind"]))
    for h in keepout_hits:
        layout["violations"].append(h)
    layout["ok"] = not layout["violations"]
    layout["mechanical"] = {
        "mountingHoles": mounting_holes,
        "mountingRailMm": mounting_rail,
        "cornerRadiusMm": round(corner_r, 3),
        "gndPour": bool(finish.get("gndPour", True)),
        "keepouts": keepout_areas,
    }
    report_path = os.path.join(os.path.dirname(pcb_path), "pcb-layout-report.json")
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(layout, f, ensure_ascii=False, indent=2)

    cpl_path = os.path.join(os.path.dirname(pcb_path), "cpl-jlcpcb.csv")
    cpl = write_cpl(board, cpl_path)

    # 电源网 12mil：必须在导出 DSN 之前落到网络类里，否则 Freerouting 全按 0.12mm 布
    rules = tune_design_rules(board)
    netclass = apply_power_netclass(board, power_width_mm=float(spec.get("powerWidthMm", 0.32)))
    pcbnew.ExportSpecctraDSN(board, dsn_path)

    print("components:", len(placed))
    print("board_mm:", round(board_w, 1), "x", round(board_h, 1))
    print("cpl_smd:", cpl["smd"], "cpl_tht:", cpl["tht"])
    if netclass["nets"]:
        print("power_netclass: %s %s %.2fmm" % (
            netclass["netclass"], ",".join(netclass["nets"]), netclass["widthMm"]))
    layout["mechanical"]["powerNetclass"] = netclass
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
