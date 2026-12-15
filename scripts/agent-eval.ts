import { readFileSync } from "node:fs";
import { searchParts, type PartHit } from "../src/library/search.js";
import { allParts } from "../src/library/parts.js";
import { PROMPT_PART_LIMIT, systemPrompt, systemPromptFor } from "../src/agent/index.js";
import { activeProfile } from "../src/agent/config.js";
import { skipOrFail } from "./_gate.js";

/**
 * 提示词 / 检索评测。
 *
 * 这个脚本回答两个不需要真实模型就能回答的问题：
 *   1. 器件检索的召回率：需求里真会用到的器件，有多少进了候选（40 个里）？
 *   2. 提示词体积：按需检索 vs 整库塞进去，差多少。
 * 需要真实模型才能回答的问题（合法率、轮数、耗时、token）只有在配置了模型时才跑，
 * 没配置就明说测不了，不许拿 0 当通过。
 */

interface EvalCase {
  id: string;
  prompt: string;
  expect: string[];
  source?: string;
}

interface CaseResult {
  id: string;
  recall: number;
  hit: string[];
  miss: string[];
  promptChars: number;
}

const LIMIT = PROMPT_PART_LIMIT;
const MIN_MEAN_RECALL = 0.9;
const MIN_CASE_RECALL = 0.5;

function loadCases(): EvalCase[] {
  const raw = JSON.parse(readFileSync("examples/eval/cases.json", "utf8")) as { cases: EvalCase[] };
  if (!raw.cases?.length) throw new Error("examples/eval/cases.json 里没有用例");
  return raw.cases;
}

function runCase(c: EvalCase): CaseResult {
  const hits: PartHit[] = searchParts(c.prompt, { limit: LIMIT });
  const ids = new Set(hits.map((h) => h.part.id));
  const hit = c.expect.filter((id) => ids.has(id));
  const miss = c.expect.filter((id) => !ids.has(id));
  const built = systemPromptFor(c.prompt);
  return { id: c.id, recall: hit.length / c.expect.length, hit, miss, promptChars: built.text.length };
}

function pct(n: number): string {
  return `${(n * 100).toFixed(1)}%`;
}

/** 粗估 token：CJK 1 字 1 token，其余 4 字符 1 token。只看量级，不当账单。 */
function estTokens(s: string): number {
  let cjk = 0;
  for (const ch of s) if (ch.charCodeAt(0) > 0x2e7f) cjk++;
  return Math.round(cjk + (s.length - cjk) / 4);
}

/**
 * 一次 N 轮收敛的输入侧成本：每轮都要重发系统提示词 + 需求 + 上一版 JSON + 错误回灌。
 * 这是「整库塞提示词」真正的代价——不是贵一次，是每轮都贵。
 */
function inputCost(sysChars: number, designChars: number, rounds: number, promptChars: number): number {
  let total = 0;
  for (let r = 1; r <= rounds; r++) {
    total += sysChars + promptChars; // 系统提示词 + 用户需求
    total += (r - 1) * (designChars + 400); // 前几轮回灌的上一版 JSON 与报错
  }
  return estTokens("x".repeat(total));
}

/** 从设计 JSON 里递归抠出所有 part id（顶层 / 分页 / 多板 / 复用块都算） */
function usedParts(node: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(node)) {
    for (const x of node) usedParts(x, out);
  } else if (node && typeof node === "object") {
    const rec = node as Record<string, unknown>;
    if (typeof rec.part === "string") out.add(rec.part);
    for (const v of Object.values(rec)) usedParts(v, out);
  }
  return out;
}

async function main(): Promise<void> {
  const cases = loadCases();
  const allIds = new Set(allParts().map((p) => p.id));

  // 期望值本身要先自洽：写错的 part id 会让召回率永远上不去，必须当场报出来
  const bad: string[] = [];
  for (const c of cases) for (const id of c.expect) if (!allIds.has(id)) bad.push(`${c.id}: ${id}`);
  if (bad.length) {
    console.error(`评测用例里的 part id 在库里不存在（先把用例改对）：\n  ${bad.join("\n  ")}`);
    process.exit(1);
  }

  const results = cases.map(runCase);
  const meanRaw = results.reduce((s, r) => s + r.recall, 0) / results.length;
  const mean = Math.round(meanRaw * 10000) / 10000;

  console.log(`检索召回（${results.length} 条用例，候选 ${LIMIT} 个 / 库内 ${allIds.size} 个）`);
  for (const r of results) {
    const flag = r.recall >= 1 ? "  " : r.recall < MIN_CASE_RECALL ? "！ " : "· ";
    console.log(`${flag}${r.id.padEnd(22)} ${pct(r.recall).padStart(6)}  提示词 ${String(r.promptChars).padStart(5)} 字符${r.miss.length ? `  漏: ${r.miss.join(", ")}` : ""}`);
  }

  const baseline = systemPrompt().length;
  const avgPrompt = Math.round(results.reduce((s, r) => s + r.promptChars, 0) / results.length);
  console.log(`\n平均召回 ${pct(mean)}（门槛 ${pct(MIN_MEAN_RECALL)}，单条不低于 ${pct(MIN_CASE_RECALL)}）`);
  console.log(`提示词体积：整库 ${baseline} 字符 → 按需检索 ${avgPrompt} 字符（${pct(avgPrompt / baseline)}），省 ${baseline - avgPrompt} 字符/次`);

  // 单次生成的输入侧成本：按 4 轮收敛算，用真实设计 JSON 体积
  const design = readFileSync("examples/stm32-min.json", "utf8");
  const designChars = JSON.stringify(JSON.parse(design)).length;
  const rounds = 4;
  const oldCost = inputCost(baseline, designChars, rounds, 400);
  const newCost = inputCost(avgPrompt, designChars, rounds, 400);
  console.log(
    `4 轮收敛的输入侧估算：旧 ${oldCost} tokens → 新 ${newCost} tokens（${pct(newCost / oldCost)}），省 ${oldCost - newCost} tokens/次`,
  );

  // 生成侧指标默认不跑：它要真调模型、花钱、耗时间，属于「发布前手动跑一次」的东西
  const wantGenerate = process.argv.includes("--generate");
  if (!wantGenerate) {
    console.log("\n生成质量指标（合法率 / 轮数 / 耗时 / token）：默认不跑，要跑加 --generate。");
    console.log("  没配模型时会记为 SKIP（STRICT=1 算失败），不会假装测过。");
    return;
  }

  const profile = activeProfile();
  if (!profile) {
    console.log("\n生成质量指标：未配置模型，未测。");
    skipOrFail("agent-eval 生成侧", "真实模型（data/models.json 或 CIRCUIT_API_KEY 都没有）");
    return;
  }

  const only = process.argv.find((a) => a.startsWith("--only="))?.slice("--only=".length);
  const limitArg = Number(process.argv.find((a) => a.startsWith("--limit="))?.slice("--limit=".length) ?? "");
  let picked = only ? cases.filter((c) => only.split(",").includes(c.id)) : cases;
  if (Number.isFinite(limitArg) && limitArg > 0) picked = picked.slice(0, limitArg);

  const { generateConverged } = await import("../src/agent/index.js");
  console.log(`\n生成质量（${profile.model}，${picked.length} 条）：`);
  const rows: Array<{ id: string; ok: boolean; rounds: number; tokens: number; ms: number; useRate: number }> = [];
  for (const c of picked) {
    const t0 = Date.now();
    try {
      const g = await generateConverged(c.prompt, { maxRounds: 4, session: false });
      const tokens = (g.stats?.inputTokens ?? 0) + (g.stats?.outputTokens ?? 0);
      const used = usedParts(g.design);
      const useRate = c.expect.filter((id) => used.has(id)).length / c.expect.length;
      rows.push({ id: c.id, ok: g.ok, rounds: g.rounds, tokens, ms: g.elapsedMs, useRate });
      console.log(
        `  ${g.ok ? " " : "!"} ${c.id.padEnd(22)} ${g.ok ? "通过" : "未通过"}  轮 ${g.rounds}  用料 ${pct(useRate)}  token ${tokens}  ${(g.elapsedMs / 1000).toFixed(1)}s`,
      );
    } catch (e) {
      rows.push({ id: c.id, ok: false, rounds: 0, tokens: 0, ms: Date.now() - t0, useRate: 0 });
      console.log(`  ! ${c.id.padEnd(22)} 异常：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const n = rows.length || 1;
  const okRate = rows.filter((r) => r.ok).length / n;
  const avgUse = rows.reduce((s, r) => s + r.useRate, 0) / n;
  const avgRounds = rows.reduce((s, r) => s + r.rounds, 0) / n;
  const avgTokens = Math.round(rows.reduce((s, r) => s + r.tokens, 0) / n);
  const avgMs = Math.round(rows.reduce((s, r) => s + r.ms, 0) / n);
  console.log(
    `\n汇总：合法率 ${pct(okRate)}，用料符合 ${pct(avgUse)}，平均轮数 ${avgRounds.toFixed(2)}，平均 token ${avgTokens}，平均耗时 ${(avgMs / 1000).toFixed(1)}s`,
  );
  console.log("  合法率只看「过没过校验」，用料符合才说明它真的按需求选了件（两项都得看）。");
  console.log("  这些数字是「当前模型 + 当前提示词」的实测，换模型或改提示词后应重跑对比，别拿旧数字当结论。");

  if (mean < MIN_MEAN_RECALL) {
    console.error(`\n平均召回 ${pct(mean)} 低于门槛 ${pct(MIN_MEAN_RECALL)}：候选里没有该用的器件，模型只能自造型号。`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
