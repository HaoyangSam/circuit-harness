import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findKicadPython } from "../src/backends/kicad.js";

/**
 * 通用 PCB DFM 检查入口。
 *
 * 用法：
 *   npm run dfm -- <file.epro2|file.epru> [--json out/report.json]
 *
 * 退出码：0 = 无 blocker；1 = 有 blocker 或检查器异常。
 * 这里不绑定任何具体工程，任何立创 EDA 的 .epro2/.epru 都可以直接跑。
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
if (args.length === 0) {
  console.error("用法: npm run dfm -- <file.epro2|file.epru> [--json out/report.json]");
  process.exit(2);
}

const python =
  process.env.KICAD_PYTHON ||
  findKicadPython() ||
  (process.platform === "win32" ? "python" : "python3");

const r = spawnSync(python, [join(root, "tools", "pcb_dfm.py"), ...args], {
  cwd: root,
  stdio: "inherit",
});

if (r.error) {
  console.error(`无法启动 Python 检查器 (${python}): ${r.error.message}`);
  process.exit(1);
}
process.exit(r.status ?? 1);
