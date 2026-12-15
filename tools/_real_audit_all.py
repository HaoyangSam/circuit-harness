# -*- coding: utf-8 -*-
"""13 份真实工程按“审计模式”跑两个门禁，确认不会误判成废板。"""
import subprocess, sys
from pathlib import Path

ROOT = Path(".").resolve()
samples = sorted((ROOT / "_samples").glob("*.epro2"))
py = sys.executable
bad = []
for p in samples:
    d = subprocess.run([py, "tools/pcb_dfm.py", str(p), "--audit"], capture_output=True, text=True, encoding="utf-8")
    g = subprocess.run([py, "tools/pcb_geom_check.py", str(p), "--audit"], capture_output=True, text=True, encoding="utf-8")
    ok = d.returncode == 0 and g.returncode == 0
    if not ok:
        bad.append(p.name)
    first = [l for l in (d.stdout + g.stdout).splitlines() if l.startswith("结论")]
    print(("PASS " if ok else "FAIL ") + p.name[:46], "|", " ".join(x[:40] for x in first))
print("\n审计模式失败:", bad or "无")
