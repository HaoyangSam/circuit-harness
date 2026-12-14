import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error('用法: npm run geom -- "path\\to\\board.epro2" [--json out\\geom.json]');
  process.exit(2);
}

function findPython(): string {
  for (const p of [
    "C:\\Program Files\\KiCad\\10.0\\bin\\python.exe",
    "C:\\Program Files\\KiCad\\9.0\\bin\\python.exe",
    "python",
  ]) {
    const probe = spawnSync(p, ["-c", "import sys;print(sys.version)"], { encoding: "utf8" });
    if (probe.status === 0) return p;
  }
  return "python";
}

const py = findPython();
const r = spawnSync(py, [resolve("tools", "pcb_geom_check.py"), ...args], {
  stdio: "inherit",
  cwd: resolve("."),
});
process.exit(r.status ?? 1);