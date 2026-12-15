/**
 * 门禁的环境缺失处理（SKIP 的唯一出口）
 *
 * 背景：以前三个需要 KiCad 的脚本在缺环境的机器上打印 SKIP 然后 exit 0。
 * 结果 `npm test` 全绿，但 PCB 布局、制造包、几何连通性这三块根本没跑——
 * 「绿」代表的是「没测」，而不是「通过」。这是最危险的一种绿。
 *
 * 现在的规矩：
 *   - 快速层（默认 `npm test`）：允许 SKIP，但每个 SKIP 都记进
 *     `out/_gate/skips.json`，由 `scripts/gate-summary.ts` 在最后统一播报；
 *   - 发布门禁（`STRICT=1 npm test` 或 `npm run test:full`）：SKIP 直接算失败。
 *
 * 换句话说：本机没装 KiCad 时，开发阶段你仍然能跑快速层，但每次都会看到
 * 「有 3 组用例没跑」，不可能再误以为全过了。
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";

const SKIP_FILE = "out/_gate/skips.json";

export function isStrict(): boolean {
  return process.env.STRICT === "1" || process.env.STRICT === "true";
}

/** 记录一条跳过。返回 true 表示调用方应当停止后续用例。 */
export function skipOrFail(name: string, reason: string): true {
  const strict = isStrict();
  if (strict) {
    console.log(`FAIL ${name}：本机缺 ${reason}，而当前是发布门禁（STRICT=1），跳过算失败`);
    process.exitCode = 1;
    record({ name, reason, strict: true });
    return true;
  }
  console.log(`SKIP ${name}：本机缺 ${reason}（记入未跑清单；STRICT=1 时算失败）`);
  record({ name, reason, strict: false });
  return true;
}

function record(entry: { name: string; reason: string; strict: boolean }) {
  mkdirSync(dirname(SKIP_FILE), { recursive: true });
  let list: unknown[] = [];
  if (existsSync(SKIP_FILE)) {
    try {
      const parsed = JSON.parse(readFileSync(SKIP_FILE, "utf8"));
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }
  list.push({ ...entry, at: new Date().toISOString() });
  writeFileSync(SKIP_FILE, JSON.stringify(list, null, 2), "utf8");
}

/** 清空未跑清单，由 `npm test` 开头的 pretest 调用 */
export function resetSkips(): void {
  mkdirSync(dirname(SKIP_FILE), { recursive: true });
  writeFileSync(SKIP_FILE, "[]", "utf8");
}
