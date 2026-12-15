import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { skipOrFail } from "./_gate.js";

/**
 * 网络连通性门禁回归（GEO-CONN-001 / GEO-ISLAND-001）。
 *
 * 这道门禁回答的是“这张网到底通没通”，只测“端点上有没有铜”是不够的：
 * 一根线一头戳在焊盘上、另一头掉在半空，端点检查一样能过。
 *
 * 用例是一对只差一个坐标的最小工程（tools/make_conn_fixture.py 现造）：
 * - conn-good：J1.1 —— 走线 —— R1.1，外加一段谁也不接的 5V 线头；
 * - conn-broken：同一根线终点垂直挪 40mil，5V 断成两坨。
 *
 * 好板必须 0 红灯、1 个孤岛提示；坏板必须报 GEO-CONN-001 且指出断成 2 坨。
 * 只有好板通过 = 门禁根本没在工作；只有坏板通过 = 门禁只会瞎报。
 */

let failed = 0;

function run(name: string, fn: () => string[]) {
  let problems: string[];
  try {
    problems = fn();
  } catch (e) {
    problems = [`抛出异常：${(e as Error).message}`];
  }
  const ok = problems.length === 0;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : " -> " + problems.join("；")}`);
}

function findPython(): string | null {
  for (const p of [
    "C:\\Program Files\\KiCad\\10.0\\bin\\python.exe",
    "C:\\Program Files\\KiCad\\9.0\\bin\\python.exe",
    "python",
    "python3",
  ]) {
    const probe = spawnSync(p, ["-c", "import sys;print(sys.version)"], { encoding: "utf8" });
    if (probe.status === 0) return p;
  }
  return null;
}

const py = findPython();
if (!py) {
  skipOrFail("几何连通性回归", "可用的 Python");
  process.exit(process.exitCode ?? 0);
}

const root = resolve(".");
const fixtureDir = join(root, "out", "_connfix");
rmSync(fixtureDir, { recursive: true, force: true });
mkdirSync(fixtureDir, { recursive: true });

interface GeomReport {
  ok: boolean;
  stats: { nets: number; connectedNets: number; brokenNets: number };
  blockers: { rule: string; count: number; items: any[] }[];
  warnings: { rule: string; count: number }[];
}

function gate(board: string, jsonOut: string): { code: number; report: GeomReport | null } {
  const r = spawnSync(py!, [
    join(root, "tools", "pcb_geom_check.py"),
    board,
    "--json",
    jsonOut,
  ], { encoding: "utf8" });
  let report: GeomReport | null = null;
  try {
    report = JSON.parse(readFileSync(jsonOut, "utf8")) as GeomReport;
  } catch {
    report = null;
  }
  return { code: r.status ?? 1, report };
}

run("连通性：能造出最小工程", () => {
  const r = spawnSync(py!, [join(root, "tools", "make_conn_fixture.py"), fixtureDir], {
    encoding: "utf8",
  });
  if (r.status !== 0) return [`生成失败：${r.stderr || r.stdout}`];
  return [];
});

run("连通性：接好的板放行", () => {
  const board = join(fixtureDir, "conn-good.epro2");
  const { code, report } = gate(board, join(fixtureDir, "good.json"));
  const problems: string[] = [];
  if (!report) return ["没有产出 geom.json"];
  if (code !== 0) problems.push(`退出码 ${code}，好板不该被拦`);
  if (!report.ok) problems.push("ok=false，好板被判成不可出板");
  if (report.blockers.length) {
    problems.push(`有 ${report.blockers.length} 条红灯：${report.blockers.map((b) => b.rule).join(",")}`);
  }
  if (report.stats.brokenNets !== 0) problems.push(`断开网络 ${report.stats.brokenNets} 个，期望 0`);
  if (report.stats.connectedNets !== report.stats.nets) {
    problems.push(`连通 ${report.stats.connectedNets}/${report.stats.nets}，没有全通`);
  }
  return problems;
});

run("连通性：孤岛线头单独点名", () => {
  const board = join(fixtureDir, "conn-island.epro2");
  const { code, report } = gate(board, join(fixtureDir, "island.json"));
  if (!report) return ["没有产出 geom.json"];
  const problems: string[] = [];
  if (code === 0) problems.push("退出码 0，带悬空线头的板被放行了");
  const island = report.warnings.find((w) => w.rule === "GEO-ISLAND-001");
  if (!island) problems.push("没有报出孤岛铜（GEO-ISLAND-001）");
  else if (island.count !== 1) problems.push(`孤岛计数 ${island.count}，期望 1`);
  if (report.stats.brokenNets !== 0) problems.push(`网络本身是通的，不该判断开（${report.stats.brokenNets}）`);
  return problems;
});

run("连通性：断线的板必须被拦，并说清断成几坨", () => {
  const board = join(fixtureDir, "conn-broken.epro2");
  const { code, report } = gate(board, join(fixtureDir, "broken.json"));
  if (!report) return ["没有产出 geom.json"];
  const problems: string[] = [];
  if (code === 0) problems.push("退出码 0，断线板被放行了");
  if (report.ok) problems.push("ok=true，断线板被判成可出板");
  const conn = report.blockers.find((b) => b.rule === "GEO-CONN-001");
  if (!conn) problems.push("没有报出 GEO-CONN-001");
  else {
    const item = (conn.items || [])[0] || {};
    if (item.net !== "5V") problems.push(`断开的网络写成 ${item.net}，期望 5V`);
    if (item.islands !== 2) problems.push(`断成 ${item.islands} 坨，期望 2`);
    const flat = JSON.stringify(item.parts || []);
    for (const ref of ["J1.1", "R1.1"]) {
      if (!flat.includes(ref)) problems.push(`断开详情里没有 ${ref}`);
    }
  }
  if (report.stats.brokenNets !== 1) problems.push(`断开网络 ${report.stats.brokenNets} 个，期望 1`);
  return problems;
});

console.log(failed === 0 ? "连通性门禁回归全部通过" : `连通性门禁回归失败 ${failed} 项`);
if (failed > 0) process.exitCode = 1;