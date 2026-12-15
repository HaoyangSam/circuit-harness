/**
 * 门禁收尾播报：把本次 `npm test` 里所有 SKIP 集中报出来。
 *
 * 目的只有一个：让「绿」诚实。缺 KiCad 的机器上，PCB 布局、制造包、
 * 几何连通性这三组用例是没跑的，summary 里必须看得见，不能伪装成全过。
 *
 * STRICT=1（npm run test:full / CI）时，只要有一条 SKIP 就以非零退出。
 */
import { existsSync, readFileSync } from "node:fs";
import { resetSkips, isStrict } from "./_gate.js";

const FILE = "out/_gate/skips.json";

interface SkipEntry {
  name: string;
  reason: string;
  at: string;
}

let list: SkipEntry[] = [];
if (existsSync(FILE)) {
  try {
    const parsed = JSON.parse(readFileSync(FILE, "utf8"));
    if (Array.isArray(parsed)) list = parsed as SkipEntry[];
  } catch {
    list = [];
  }
}

console.log("");
if (list.length === 0) {
  console.log("门禁完整：本机所有用例都真跑了，没有跳过");
} else {
  console.log("=".repeat(64));
  console.log(`注意：本次有 ${list.length} 组用例没跑（不是通过，是没验证）`);
  for (const s of list) console.log(`  - ${s.name}：缺 ${s.reason}`);
  console.log("  STRICT=1 或 npm run test:full 时这些会算失败。");
  console.log("=".repeat(64));
  if (isStrict()) {
    console.log("当前是发布门禁模式，跳过算失败。");
    process.exitCode = 1;
  }
}

resetSkips();
