# -*- coding: utf-8 -*-
"""把 _samples 里的真实工程全部过一遍 DFM 规则，看哪些规则在真板上乱叫。

用法（在仓库根目录）：python tools\_real_rules.py
输出：每块板的 红灯/黄灯/提示 规则清单 + 全局命中统计。
"""
import glob
import json
import os
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
import pcb_dfm as D  # noqa: E402

RULES = json.loads((ROOT / "tools" / "dfm_rules.json").read_text(encoding="utf-8"))
meta = {r["id"]: r for r in (RULES["rules"] if isinstance(RULES, dict) else RULES)}

totals = {"blocker": Counter(), "warning": Counter(), "info": Counter()}
rows = []
for p in sorted(glob.glob(str(ROOT / "_samples" / "**" / "*.epro2"), recursive=True)):
    try:
        b = D.build_board(Path(p))
    except Exception as e:  # noqa: BLE001
        rows.append({"name": os.path.basename(p), "error": str(e)[:80]})
        continue
    findings = D.run_rules(b, meta)
    for f in findings:
        totals.setdefault(f["severity"], Counter())[f["rule"]] += 1
    rows.append({
        "name": os.path.basename(p).replace("ProPrj_", "").split("_2026")[0][:26],
        "size": f"{b.width * D.MIL_MM:.0f}x{b.height * D.MIL_MM:.0f}",
        "parts": len(b.components),
        "pads": len(b.pads),
        "tracks": len(b.tracks),
        "blocker": [f["rule"] for f in findings if f["severity"] == "blocker"],
        "warning": [f["rule"] for f in findings if f["severity"] == "warning"],
        "info": [f["rule"] for f in findings if f["severity"] == "info"],
    })

print(f"=== 逐板（{len(rows)} 份）")
for r in rows:
    print(json.dumps(r, ensure_ascii=False))

for level, title in (("blocker", "红灯（会拦出板）"), ("warning", "黄灯（要人确认）"), ("info", "提示（可选）")):
    c = totals.get(level) or Counter()
    print(f"\n=== {title}：共 {sum(c.values())} 次 / {len(c)} 条规则")
    for k, v in c.most_common():
        print(f"  {k:16s} {v} 块板")