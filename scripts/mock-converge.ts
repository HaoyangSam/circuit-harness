import { readFileSync, readdirSync } from "node:fs";
import { generateConverged } from "../src/agent/index.js";

/**
 * 收敛链路回归（假模型，不花钱）：
 *   - 第 1 轮给一份电流超标的坏设计，第 2 轮**只给一条补丁**，验证「整份出稿 → 补丁修复」这条链路；
 *   - 补丁轮的回灌不能粘整份 JSON，只给紧凑视图 + 错误清单；
 *   - 会话目录要落盘：meta / 每轮原始输出 / 最终结果。
 */

const failures: string[] = [];
const check = (name: string, ok: boolean, detail = ""): void => {
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? `：${detail}` : ""}`);
  if (!ok) failures.push(name);
};

const base = JSON.parse(readFileSync("examples/stm32-min.json", "utf8"));
const bad = JSON.parse(JSON.stringify(base));
bad.components.find((c: { ref: string }) => c.ref === "R2").value = "10";
const good = JSON.parse(JSON.stringify(base));
const patchReply = JSON.stringify({ patches: [{ op: "setPart", ref: "R2", value: "220R" }] });

const bodies: string[] = [];
let calls = 0;
(globalThis as unknown as { fetch: unknown }).fetch = async (_url: string, init: { body: string }) => {
  calls++;
  bodies.push(String(init.body));
  const content = calls === 1 ? JSON.stringify(bad) : patchReply;
  return new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 100, completion_tokens: 50 } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};
process.env.CIRCUIT_API_KEY = "mock-key";
process.env.CIRCUIT_MODEL = "mock-model";
process.env.CIRCUIT_PROVIDER = "openai";

const r = await generateConverged("做个 STM32 最小系统，带 LED 和 SWD", {
  maxRounds: 3,
  onRound: (x) => {
    const errs = x.errors.filter((e) => e.severity === "error");
    console.log(`  round ${x.round}: ${errs.length} error, repaired ${x.repaired}`);
  },
});

check("两轮收敛", r.ok && r.rounds === 2, `ok=${r.ok} rounds=${r.rounds}`);
check("模型只被调用两次", calls === 2, String(calls));
check("第二轮走的是补丁模式", r.mode === "patch", String(r.mode));
check("补丁条数记账", r.patches === 1, String(r.patches));
const finalR2 = (r.design as { components: Array<{ ref: string; value?: string }> }).components.find((c) => c.ref === "R2");
check("补丁真的落到最终设计上", finalR2?.value === "220R", String(finalR2?.value));
check("token 记账接通", (r.stats?.inputTokens ?? 0) > 0 && (r.stats?.outputTokens ?? 0) > 0, JSON.stringify(r.stats));
check("记录耗时", r.elapsedMs !== undefined && r.elapsedMs >= 0, String(r.elapsedMs));
check("候选取自检索而非全库", r.candidates > 0 && r.candidates <= 40, String(r.candidates));

// 第二轮请求体里不该再出现整份设计 JSON：补丁轮靠紧凑视图
const secondBody = bodies[1] ?? "";
const designJson = JSON.stringify(good);
const occurrences = secondBody.split(designJson).length - 1;
check("补丁轮不再重发整份设计 JSON", occurrences === 0, `出现 ${occurrences} 次`);
check("补丁轮带上了补丁指令", secondBody.includes("只输出补丁"));
const feedbackText = secondBody.match(/"content":"当前设计[^"]*"/)?.[0] ?? "";
check("补丁轮回灌给的是紧凑视图", feedbackText.length > 0 && feedbackText.length < 2000, `${feedbackText.length} 字符`);
check("紧凑视图包含位号", feedbackText.includes("R2="));
// 紧凑视图必须反映「当前真实的坏值」，否则模型会照着旧值乱改
check("紧凑视图带的是当前值而不是目标值", feedbackText.includes("R2=R-0402(10)"), feedbackText.slice(0, 200));
console.log(`  · 补丁本身 ${patchReply.length} 字符 vs 整份设计 ${designJson.length} 字符；第二轮请求比第一轮多 ${bodies[1].length - bodies[0].length} 字符`);

// 会话落盘
const dir = r.sessionDir ?? "";
const files = dir ? readdirSync(dir) : [];
check("会话目录存在", Boolean(dir), dir);
check("落了 meta.json", files.includes("meta.json"), files.join(","));
check("落了每轮原始输出", files.includes("round-01.json") && files.includes("round-02.json"), files.join(","));
check("落了最终结果", files.includes("result.json"), files.join(","));
if (files.includes("round-01.json")) {
  const round1 = JSON.parse(readFileSync(`${dir}/round-01.json`, "utf8")) as { errors?: Array<{ code: string }> };
  check("第 1 轮记下了报错", round1.errors?.some((e) => e.code === "ERC020") === true, JSON.stringify(round1.errors?.map((e) => e.code)));
}

console.log(failures.length ? `\n收敛链路回归失败 ${failures.length} 项` : "\n收敛链路回归全部通过");
if (failures.length) process.exit(1);
