/**
 * 发布门禁（CI / 发版硬门槛）：
 *   1. 工具链版本门禁：Node / KiCad / Freerouting 必须与 tools/toolchain.json 一致；
 *   2. STRICT=1 重跑完整测试链：任何 SKIP 都算失败；
 *   3. 黄金路径 PCB 回归：真跑 Freerouting + KiCad DRC + 制造包 + .epro2/DFM/几何，
 *      钉住 docs/GOLDEN_PATH.md 的数字。
 *
 * 开发机上缺 KiCad 时跑 npm test 会看到 SKIP 提示；发版前、CI 里必须跑本命令。
 */
import { spawnSync } from "node:child_process";

const env = { ...process.env, STRICT: "1" };
const steps: Array<{ name: string; args: string[] }> = [
  { name: "工具链版本门禁", args: ["run", "test:toolchain", "--silent"] },
  { name: "全量测试（SKIP 即失败）", args: ["run", "test", "--silent"] },
  { name: "黄金路径 PCB 回归", args: ["run", "test:golden-pcb", "--silent"] },
];

for (const step of steps) {
  console.log(`\n=== ${step.name} ===`);
  const r = spawnSync("npm", step.args, { stdio: "inherit", shell: true, env });
  if (r.error) {
    console.error(`跑不起${step.name}：`, r.error.message);
    process.exit(1);
  }
  if (r.status !== 0) {
    console.error(`\n${step.name}未通过，发布门禁失败。`);
    process.exit(r.status ?? 1);
  }
}

console.log("\n发布门禁全部通过（固定工具链 + 全量测试 + 黄金路径 PCB）");