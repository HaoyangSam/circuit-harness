import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname } from "node:path";
import { searchParts, type PartHit } from "../src/library/search.js";
import { allParts } from "../src/library/parts.js";
import { PROMPT_PART_LIMIT, systemPrompt, systemPromptFor } from "../src/agent/index.js";
import { activeProfile } from "../src/agent/config.js";
import { skipOrFail } from "./_gate.js";

/**
 * 提示词 / 检索评测。
 *
 * 两套用例，来源必须分开看：
 *   - examples/eval/cases.json：回归集（期望值来自 examples/ 里已跑通的设计）→ 门禁，平均召回 ≥ 90%。
 *   - examples/eval/holdout.json：独立 holdout（改写措辞、隐藏必需小件、相近型号陷阱、图片、多页）
 *     → 不当作回归门禁，但漏召回样本会落盘到 out/eval/misses.json，用来反过来改检索配置。
 *
 * 不需要真实模型的两项：器件检索召回率、提示词体积。
 * 需要真实模型才有的指标（合法率、语义正确率、轮数、token、耗时）：加 --generate 才跑；
 * 没配模型就明说测不了，不许拿 0 当通过。
 */

interface EvalCase {
  id: string;
  prompt: string;
  expect: string[];
  /** 多选一需求：每组里至少命中一个才算满足（比如「晶振负载电容 18pF 或 22pF」） */
  anyOf?: string[][];
  /** 选错料陷阱：最终设计里出现其中任一 id 即算语义错误 */
  forbid?: string[];
  images?: string[];
  minSheets?: number;
  source?: string;
  tags?: string[];
}

interface Suite {
  name: "regression" | "holdout";
  path: string;
  cases: EvalCase[];
}

interface CaseResult {
  suite: Suite["name"];
  id: string;
  prompt: string;
  recall: number;
  hit: string[];
  miss: string[];
  promptChars: number;
  tags: string[];
  topHits: string[];
}

type SuiteSelector = "regression" | "holdout" | "all";

const LIMIT = PROMPT_PART_LIMIT;
const MIN_MEAN_RECALL = 0.9;
const MIN_CASE_RECALL = 0.5;
const MISSES_PATH = "out/eval/misses.json";

function argValue(name: string): string | undefined {
  const flag = `--${name}=`;
  return process.argv.find((a) => a.startsWith(flag))?.slice(flag.length);
}

function parseSuite(): SuiteSelector {
  const raw = argValue("suite") ?? "all";
  if (raw !== "regression" && raw !== "holdout" && raw !== "all") {
    throw new Error(`--suite 只能是 regression / holdout / all，收到：${raw}`);
  }
  return raw;
}

function loadSuite(name: "regression" | "holdout"): Suite {
  const path = name === "regression" ? "examples/eval/cases.json" : "examples/eval/holdout.json";
  const raw = JSON.parse(readFileSync(path, "utf8")) as { cases: EvalCase[] };
  if (!raw.cases?.length) throw new Error(`${path} 里没有用例`);
  return { name, path, cases: raw.cases };
}

function loadSuites(selector: SuiteSelector): Suite[] {
  if (selector === "regression") return [loadSuite("regression")];
  if (selector === "holdout") return [loadSuite("holdout")];
  return [loadSuite("regression"), loadSuite("holdout")];
}

function runCase(suite: Suite["name"], c: EvalCase): CaseResult {
  const hits: PartHit[] = searchParts(c.prompt, { limit: LIMIT });
  const ids = new Set(hits.map((h) => h.part.id));
  const hit = c.expect.filter((id) => ids.has(id));
  const miss = c.expect.filter((id) => !ids.has(id));
  const built = systemPromptFor(c.prompt);
  return {
    suite,
    id: c.id,
    prompt: c.prompt,
    recall: hit.length / c.expect.length,
    hit,
    miss,
    promptChars: built.text.length,
    tags: c.tags ?? [],
    topHits: hits.slice(0, 8).map((h) => h.part.id),
  };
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

/** 顶层多板取各板 sheets 数，顶层多页取 sheets 数，扁平设计算 1 页 */
function sheetCount(node: unknown): number {
  if (!node || typeof node !== "object") return 1;
  const rec = node as Record<string, unknown>;
  if (Array.isArray(rec.boards) && rec.boards.length) {
    return rec.boards.reduce((n, b) => n + sheetCount(b), 0);
  }
  if (Array.isArray(rec.sheets) && rec.sheets.length) return rec.sheets.length;
  return 1;
}

function imageMime(path: string): string {
  const ext = extname(path).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  return "image/png";
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function recallBlock(suite: Suite, results: CaseResult[]): { mean: number; worst: number } {
  const meanRaw = results.reduce((s, r) => s + r.recall, 0) / results.length;
  const mean = Math.round(meanRaw * 10000) / 10000;
  const worst = Math.min(...results.map((r) => r.recall));
  const label = suite.name === "regression" ? "回归集" : "独立 holdout";
  console.log(`\n检索召回 · ${label}（${results.length} 条用例，候选 ${LIMIT} 个 / 库内 ${allParts().length} 个）`);
  for (const r of results) {
    const flag = r.recall >= 1 ? "  " : r.recall < MIN_CASE_RECALL ? "！ " : "· ";
    console.log(
      `${flag}${r.id.padEnd(22)} ${pct(r.recall).padStart(6)}  提示词 ${String(r.promptChars).padStart(5)} 字符${
        r.miss.length ? `  漏: ${r.miss.join(", ")}` : ""
      }`,
    );
  }
  if (suite.name === "regression") {
    console.log(`平均召回 ${pct(mean)}（门槛 ${pct(MIN_MEAN_RECALL)}，单条不低于 ${pct(MIN_CASE_RECALL)}）`);
  } else {
    console.log(`平均召回 ${pct(mean)}（holdout 不设门禁；漏召回样本写入 ${MISSES_PATH} 反哺检索）`);
  }
  return { mean, worst };
}

async function main(): Promise<void> {
  const suiteSelector = parseSuite();
  const suites = loadSuites(suiteSelector);
  const cases = suites.flatMap((s) => s.cases);
  const allIds = new Set(allParts().map((p) => p.id));

  // 期望值本身要先自洽：写错的 part id 会让召回率永远上不去，必须当场报出来
  const bad: string[] = [];
  for (const s of suites) {
    for (const c of s.cases) {
      for (const id of c.expect) if (!allIds.has(id)) bad.push(`${c.id}: expect ${id}`);
      for (const group of c.anyOf ?? []) {
        for (const id of group) if (!allIds.has(id)) bad.push(`${c.id}: anyOf ${id}`);
      }
      for (const id of c.forbid ?? []) if (!allIds.has(id)) bad.push(`${c.id}: forbid ${id}`);
      const overlap = (c.forbid ?? []).filter((id) => c.expect.includes(id));
      for (const id of overlap) bad.push(`${c.id}: 同一器件同时出现在 expect 与 forbid：${id}`);
      for (const img of c.images ?? []) if (!existsSync(img)) bad.push(`${c.id}: 图片不存在 ${img}`);
      const tags = c.tags ?? [];
      if (tags.includes("image-input") && !(c.images?.length)) bad.push(`${c.id}: 标了 image-input 但没给 images`);
    }
  }
  if (bad.length) {
    console.error(`评测用例自身不一致（先把用例改对）：\n  ${bad.join("\n  ")}`);
    process.exit(1);
  }

  const allResults: CaseResult[] = [];
  const recallSummary: Record<string, { mean: number; worst: number; cases: number }> = {};
  for (const suite of suites) {
    const results = suite.cases.map((c) => runCase(suite.name, c));
    allResults.push(...results);
    recallSummary[suite.name] = { ...recallBlock(suite, results), cases: results.length };
  }

  // 漏召回样本落盘：按用例保留需求原文、漏掉的 id、实际候选头部与 tags，方便直接改进检索规则
  const misses = allResults
    .filter((r) => r.miss.length > 0)
    .map((r) => ({
      suite: r.suite,
      id: r.id,
      prompt: r.prompt,
      miss: r.miss,
      topHits: r.topHits,
      tags: r.tags,
    }));
  writeJson(MISSES_PATH, { generatedAt: new Date().toISOString(), misses });

  const baseline = systemPrompt().length;
  const avgPrompt = Math.round(allResults.reduce((s, r) => s + r.promptChars, 0) / allResults.length);
  console.log(`\n提示词体积：整库 ${baseline} 字符 → 按需检索 ${avgPrompt} 字符（${pct(avgPrompt / baseline)}），省 ${baseline - avgPrompt} 字符/次`);

  // 单次生成的输入侧成本：按 4 轮收敛算，用真实设计 JSON 体积
  const design = readFileSync("examples/stm32-min.json", "utf8");
  const designChars = JSON.stringify(JSON.parse(design)).length;
  const rounds = 4;
  const oldCost = inputCost(baseline, designChars, rounds, 400);
  const newCost = inputCost(avgPrompt, designChars, rounds, 400);
  console.log(
    `4 轮收敛的输入侧估算：旧 ${oldCost} tokens → 新 ${newCost} tokens（${pct(newCost / oldCost)}），省 ${oldCost - newCost} tokens/次`,
  );

  // 生成侧指标默认不跑：它要真调模型、花钱、耗时间，属于「发布前 / 夜间跑一次」的东西
  const wantGenerate = process.argv.includes("--generate");
  if (!wantGenerate) {
    console.log("\n生成质量指标（合法率 / 语义正确率 / 轮数 / 耗时 / token）：默认不跑，要跑加 --generate。");
    console.log("  没配模型时会记为 SKIP（STRICT=1 算失败），不会假装测过。");
    const regression = recallSummary.regression;
    if (regression && (regression.mean < MIN_MEAN_RECALL || regression.worst < MIN_CASE_RECALL)) {
      console.error(`\n回归集检索召回不达标（均值 ${pct(regression.mean)}，最差 ${pct(regression.worst)}）。`);
      process.exit(1);
    }
    return;
  }

  const profile = activeProfile();
  if (!profile) {
    console.log("\n生成质量指标：未配置模型，未测。");
    skipOrFail("agent-eval 生成侧", "真实模型（data/models.json 或 CIRCUIT_API_KEY 都没有）");
    return;
  }

  const only = argValue("only");
  const limitArg = Number(argValue("limit") ?? "");
  const suiteOf = new Map<string, Suite["name"]>();
  for (const s of suites) for (const c of s.cases) suiteOf.set(c.id, s.name);
  let picked = only ? cases.filter((c) => only.split(",").includes(c.id)) : cases;
  if (Number.isFinite(limitArg) && limitArg > 0) picked = picked.slice(0, limitArg);

  const { generateConverged } = await import("../src/agent/index.js");
  console.log(`\n生成质量（${profile.model}，${picked.length} 条）：`);
  const rows: Array<{
    id: string;
    suite: string;
    ok: boolean;
    rounds: number;
    tokens: number;
    ms: number;
    expectRate: number;
    semanticScore: number;
    semanticOk: boolean;
    missingExpect: string[];
    forbidHits: string[];
    sheets: number;
    sheetOk: boolean;
    error?: string;
  }> = [];
  const generationMisses: Array<Record<string, unknown>> = [];

  for (const c of picked) {
    const t0 = Date.now();
    try {
      const images = (c.images ?? []).map((p) => ({
        type: "image" as const,
        mime: imageMime(p),
        data: readFileSync(p).toString("base64"),
      }));
      const g = await generateConverged(c.prompt, {
        maxRounds: 4,
        session: false,
        images: images.length ? images : undefined,
      });
      const tokens = (g.stats?.inputTokens ?? 0) + (g.stats?.outputTokens ?? 0);
      const used = usedParts(g.design);
      const groups: string[][] = [...c.expect.map((id) => [id]), ...(c.anyOf ?? [])];
      const satisfied = groups.filter((group) => group.some((id) => used.has(id)));
      const missingExpect = groups.filter((group) => !group.some((id) => used.has(id))).map((g) => g[0]);
      const expectRate = groups.length ? satisfied.length / groups.length : 1;
      const forbidList = c.forbid ?? [];
      const forbidHits = forbidList.filter((id) => used.has(id));
      const sheets = sheetCount(g.design);
      const sheetOk = !c.minSheets || sheets >= c.minSheets;
      const totalChecks = groups.length + forbidList.length + (c.minSheets ? 1 : 0);
      const passedChecks = satisfied.length + (forbidList.length - forbidHits.length) + (c.minSheets ? Number(sheetOk) : 0);
      const semanticScore = totalChecks ? passedChecks / totalChecks : 1;
      const semanticOk = g.ok && expectRate === 1 && forbidHits.length === 0 && sheetOk;
      const suite = suiteOf.get(c.id) ?? "unknown";
      rows.push({
        id: c.id,
        suite,
        ok: g.ok,
        rounds: g.rounds,
        tokens,
        ms: g.elapsedMs,
        expectRate,
        semanticScore,
        semanticOk,
        missingExpect,
        forbidHits,
        sheets,
        sheetOk,
      });
      if (!semanticOk) {
        generationMisses.push({
          suite,
          id: c.id,
          ok: g.ok,
          missingExpect,
          forbidHits,
          sheets,
          minSheets: c.minSheets,
          used: [...used],
        });
      }
      console.log(
        `  ${g.ok ? " " : "!"} ${c.id.padEnd(22)} ${g.ok ? "通过" : "未通过"}  轮 ${g.rounds}  期望用料 ${pct(expectRate)}  语义 ${semanticOk ? "正确" : "错误"}  token ${tokens}  ${(g.elapsedMs / 1000).toFixed(1)}s${
          missingExpect.length ? `  缺: ${missingExpect.join(",")}` : ""
        }${forbidHits.length ? `  错料: ${forbidHits.join(",")}` : ""}${sheetOk ? "" : `  页数 ${sheets}/${c.minSheets}`}`
      );
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const suite = suiteOf.get(c.id) ?? "unknown";
      rows.push({
        id: c.id,
        suite,
        ok: false,
        rounds: 0,
        tokens: 0,
        ms: Date.now() - t0,
        expectRate: 0,
        semanticScore: 0,
        semanticOk: false,
        missingExpect: c.expect,
        forbidHits: [],
        sheets: 0,
        sheetOk: false,
        error: message,
      });
      generationMisses.push({ suite, id: c.id, error: message });
      console.log(`  ! ${c.id.padEnd(22)} 异常：${message}`);
    }
  }

  const summarize = (subset: typeof rows) => {
    const n = subset.length || 1;
    return {
      cases: subset.length,
      legalRate: subset.filter((r) => r.ok).length / n,
      semanticCorrectRate: subset.filter((r) => r.semanticOk).length / n,
      avgSemanticScore: subset.reduce((s, r) => s + r.semanticScore, 0) / n,
      avgExpectRate: subset.reduce((s, r) => s + r.expectRate, 0) / n,
      forbidViolations: subset.reduce((s, r) => s + r.forbidHits.length, 0),
      avgRounds: subset.reduce((s, r) => s + r.rounds, 0) / n,
      avgTokens: Math.round(subset.reduce((s, r) => s + r.tokens, 0) / n),
      avgMs: Math.round(subset.reduce((s, r) => s + r.ms, 0) / n),
    };
  };
  const overall = summarize(rows);
  console.log(
    `\n汇总：合法率 ${pct(overall.legalRate)}，语义正确率 ${pct(overall.semanticCorrectRate)}，需求项通过 ${pct(overall.avgSemanticScore)}，错料 ${overall.forbidViolations} 次，平均轮数 ${overall.avgRounds.toFixed(2)}，平均 token ${overall.avgTokens}，平均耗时 ${(overall.avgMs / 1000).toFixed(1)}s`,
  );
  for (const suiteName of ["regression", "holdout"] as const) {
    const subset = rows.filter((r) => r.suite === suiteName);
    if (!subset.length) continue;
    const s = summarize(subset);
    console.log(
      `  ${suiteName === "regression" ? "回归集" : "holdout"}（${s.cases} 条）：合法率 ${pct(s.legalRate)}，语义正确率 ${pct(s.semanticCorrectRate)}，需求项通过 ${pct(s.avgSemanticScore)}，错料 ${s.forbidViolations} 次，平均轮数 ${s.avgRounds.toFixed(2)}，平均 token ${s.avgTokens}，平均耗时 ${(s.avgMs / 1000).toFixed(1)}s`,
    );
  }
  console.log("  合法率只看「过没过校验」，语义正确率看「型号/参数/页数是否真符合需求」——两项都得看。");
  console.log("  这些数字是「当前模型 + 当前提示词」的实测，换模型或改提示词后应重跑对比，别拿旧数字当结论。");

  const outPath = argValue("out") ?? "out/eval/last-run.json";
  writeJson(outPath, {
    generatedAt: new Date().toISOString(),
    model: profile.model,
    suiteSelector,
    recall: recallSummary,
    summary: overall,
    bySuite: {
      regression: summarize(rows.filter((r) => r.suite === "regression")),
      holdout: summarize(rows.filter((r) => r.suite === "holdout")),
    },
    rows,
    semanticMisses: generationMisses,
  });
  console.log(`  本次运行明细写入 ${outPath}。`);

  const regression = recallSummary.regression;
  if (regression && (regression.mean < MIN_MEAN_RECALL || regression.worst < MIN_CASE_RECALL)) {
    console.error(`\n回归集检索召回不达标（均值 ${pct(regression.mean)}，最差 ${pct(regression.worst)}）。`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});