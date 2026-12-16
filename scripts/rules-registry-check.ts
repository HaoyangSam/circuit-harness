/**
 * 规则注册表校验 + 覆盖度报表
 *
 * 做三件事：
 *   1. 静态扫描 src 下所有 `code: "ERCxxx"` 发射点，和 src/check/registry.ts 双向对账；
 *   2. 静态扫描 tools/*.py 里 `"GEO-xxx-001"` / `"DFM-xxx-001"` 的发射点，同样对账
 *      （几何和 DFM 规则是 Python 写的，不扫就等于注册表只覆盖了一半）；
 *   3. 打印覆盖度报表（哪些规则有正反例、哪些一条用例都没有）。
 *
 * `--doc` 会把报表写成 docs/RULES.md。
 * `--check` 除了做上面的对账，还核对 docs/RULES.md 是否与注册表同步（纳入 npm test 门禁）。
 */
import { existsSync, readFileSync, readdirSync, writeFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import {
  RULES,
  auditRegistry,
  coverageSummary,
  nextFreeRuleId,
  unusedGaps,
} from "../src/check/registry.js";

const CODE_RE = /\bcode:\s*"((?:ERC|LAY|DFM|GEO)\d{3})"/g;
/** Python 侧规则号形如 "GEO-CONN-001"，出现在 raise/report 的字符串里 */
const PY_CODE_RE = /"((?:GEO|DFM)-[A-Z]+-\d{3})"/g;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

function walkPy(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "__pycache__") continue;
      walkPy(p, out);
    } else if (p.endsWith(".py")) out.push(p);
  }
  return out;
}

const files = walk("src");
const emitted = new Set<string>();
const where = new Map<string, string[]>();
for (const f of files) {
  const text = readFileSync(f, "utf8");
  for (const m of text.matchAll(CODE_RE)) {
    const code = m[1];
    emitted.add(code);
    const rel = relative(".", f).replace(/\\/g, "/");
    const list = where.get(code) ?? [];
    if (!list.includes(rel)) list.push(rel);
    where.set(code, list);
  }
}

// Python 侧的发射点：同一个号在一个文件里出现多次只记一次
for (const f of walkPy("tools")) {
  const text = readFileSync(f, "utf8");
  for (const m of text.matchAll(PY_CODE_RE)) {
    const code = m[1];
    emitted.add(code);
    const rel = relative(".", f).replace(/\\/g, "/");
    const list = where.get(code) ?? [];
    if (!list.includes(rel)) list.push(rel);
    where.set(code, list);
  }
}

const problems = auditRegistry(emitted);
for (const p of problems) {
  console.log(`FAIL [${p.kind}] ${p.id} — ${p.detail}`);
}

const cov = coverageSummary();
console.log("");
console.log(`规则注册表：${cov.total} 个编号（已实现 ${cov.live} / 计划中 ${cov.planned}）`);
console.log(`源码发射点：${emitted.size} 个不同编号，分布在 ${new Set([...where.values()].flat()).size} 个文件`);
console.log(`有正反例 ${cov.byCases.both.length} 个 / 只有正例 ${cov.byCases.positive.length} 个 / 无用例 ${cov.byCases.none.length} 个`);
if (cov.gaps.length) {
  console.log(`\n没有专门用例的规则（按编号）：${cov.gaps.map((r) => r.id).join(" ")}`);
}
console.log(`\n下一个可用编号：${nextFreeRuleId("ERC")}`);
const gapsId = unusedGaps("ERC");
if (gapsId.length) console.log(`历史空洞（不建议回填）：${gapsId.join(" ")}`);

const wantDoc = process.argv.includes("--doc");
const wantCheck = process.argv.includes("--check");

/** docs/RULES.md 的完整文本（唯一渲染函数：--doc 写盘与 --check 比对共用，避免两份逻辑漂移） */
function renderRulesDoc(): string {
  const lines: string[] = [];
  lines.push("# 规则清单");
  lines.push("");
  lines.push("> 本文件由 `tsx scripts/rules-registry-check.ts --doc` 从 `src/check/registry.ts` 生成，不要手改。");
  lines.push("");
  lines.push(`共 ${cov.total} 个编号：已实现 ${cov.live}，计划中 ${cov.planned}。`);
  lines.push("");
  lines.push("## 已实现");
  lines.push("");
  lines.push("| 编号 | 规则 | 模块 | 回归 | 发射点 |");
  lines.push("| --- | --- | --- | --- | --- |");
  const moduleName: Record<string, string> = {
    circuit: "电路语义",
    board: "多板",
    params: "参数",
    bus: "总线",
    reuse: "复用块",
    geo: "几何",
    dfm: "可制造性",
  };
  const casesName: Record<string, string> = { both: "正反例", positive: "仅正例", none: "无" };
  for (const r of RULES.filter((x) => x.status === "live")) {
    const src = (where.get(r.id) ?? []).map((p) => "`" + p + "`").join(" ");
    lines.push(`| ${r.id} | ${r.title} | ${moduleName[r.module] ?? r.module} | ${casesName[r.cases]} | ${src || "（缺）"} |`);
  }
  const planned = RULES.filter((x) => x.status === "planned");
  if (planned.length) {
    lines.push("");
    lines.push("## 已占号、未实现");
    lines.push("");
    lines.push("| 编号 | 计划内容 | 备注 |");
    lines.push("| --- | --- | --- |");
    for (const r of planned) lines.push(`| ${r.id} | ${r.title} | ${r.note ?? ""} |`);
  }
  if (cov.gaps.length) {
    lines.push("");
    lines.push("## 待补用例");
    lines.push("");
    lines.push(cov.gaps.map((r) => `- **${r.id}** ${r.title}`).join("\n"));
  }
  return lines.join("\n") + "\n";
}

if (wantDoc) {
  writeFileSync("docs/RULES.md", renderRulesDoc(), "utf8");
  console.log("\n已写出 docs/RULES.md");
}

if (wantCheck) {
  const docPath = "docs/RULES.md";
  const expected = renderRulesDoc();
  const actual = existsSync(docPath) ? readFileSync(docPath, "utf8").replace(/\r\n/g, "\n") : "";
  if (actual !== expected) {
    console.log(`FAIL docs/RULES.md 已过期：注册表现在是 ${cov.total} 个编号（已实现 ${cov.live} / 计划中 ${cov.planned}）。`);
    console.log("     运行 `npm run rules:doc` 重新生成，别手改。");
    process.exitCode = 1;
  } else {
    console.log(`PASS docs/RULES.md 与注册表一致（${cov.total} 个编号 / 已实现 ${cov.live}）`);
  }
}

process.exitCode = problems.length === 0 && process.exitCode !== 1 ? 0 : 1;
