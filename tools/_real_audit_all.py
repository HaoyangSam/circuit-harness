# -*- coding: utf-8 -*-
"""把 _samples 下所有真实工程（含子目录）跑一遍两道门禁，输出一张对照表。

用法（仓库根目录）：python tools\\_real_audit_all.py
审计模式：红灯降级为待确认，只统计不拦出板。这些是别人的成品板，
用它们校准规则时不能因为“不符合我们的最佳实践”就判废。
"""
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PY = sys.executable


def boards() -> list[Path]:
    out: list[Path] = []
    for pat in ("**/*.epro2", "**/*.epru"):
        out.extend(p for p in (ROOT / "_samples").glob(pat) if p.is_file())
    # 同一工程既有 .epro2 又有解包后的 .epru 时只留一份（.epro2 优先）
    stems = {p.stem for p in out if p.suffix == ".epro2"}
    return sorted(p for p in out if not (p.suffix == ".epru" and p.stem in stems))


def run(cmd: list[str]) -> tuple[int, str]:
    r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", cwd=ROOT)
    return r.returncode, (r.stdout or "") + (r.stderr or "")


def parse_dfm(text: str) -> str:
    m = re.search(r"板子：([\d.]+×[\d.]+mm)，(\d+) 器件 / (\d+) 焊盘", text)
    s = re.search(r"结果：红灯 (\d+) 项，黄灯 (\d+) 项，提示 (\d+) 项", text)
    if not (m and s):
        return "解析失败"
    return f"{m.group(1)} {m.group(2)}件 {s.group(1)}/{s.group(2)}/{s.group(3)}"


def parse_geom(text: str) -> str:
    # 标题里本身可能带括号（如“走线端点悬空（没碰到…）”），所以贪婪取本行最后一个（N 处）
    tags = re.findall(r"\[待确认\] (GEO-[A-Z]+-\d+).*（(\d+) 处）", text)
    if not tags:
        return "干净"
    return " ".join(f"{t.replace('GEO-', '')}x{n}" for t, n in tags)


def width(s: str) -> int:
    """终端显示宽度：中文算 2 格，不然表格会歪。"""
    import unicodedata

    return sum(2 if unicodedata.east_asian_width(ch) in "WF" else 1 for ch in s)


def pad(s: str, n: int) -> str:
    return s + " " * max(0, n - width(s))


def main() -> int:
    rows, fails = [], []
    for p in boards():
        rel = str(p.relative_to(ROOT)).replace("\\", "/").replace("_samples/", "")
        dc, dout = run([PY, "tools/pcb_dfm.py", str(p), "--audit"])
        gc, gout = run([PY, "tools/pcb_geom_check.py", str(p), "--audit"])
        if dc != 0 or gc != 0:
            fails.append(rel)
        rows.append((rel, parse_dfm(dout), parse_geom(gout)))

    name_w = max([34] + [width(r[0]) for r in rows])
    print(pad("工程", name_w) + "  " + pad("尺寸 / 器件 / 红黄提", 30) + "几何待确认")
    print("-" * (name_w + 32 + 46))
    for rel, dfm, geom in rows:
        print(pad(rel, name_w) + "  " + pad(dfm, 30) + geom)
    print("-" * (name_w + 32 + 46))
    print(f"共 {len(rows)} 份；脚本异常：{fails or '无'}")
    return 0 if not fails else 1


if __name__ == "__main__":
    raise SystemExit(main())
