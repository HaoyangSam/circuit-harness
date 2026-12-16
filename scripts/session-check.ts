import { existsSync, rmSync } from "node:fs";
import { openSession } from "../src/agent/session.js";
import { widenHits } from "../src/agent/index.js";
import { buildDesign } from "../src/pipeline.js";

/** 小回归：会话目录并发防碰撞 + Issue.partId 结构化字段 */

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? `：${detail}` : ""}`);
  if (!ok) failures.push(name);
}

// 1) 同一事件循环里连续开两个同需求会话：不能写进同一个目录
{
  const root = "out/_session-check";
  if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  const a = openSession({ prompt: "同一个需求", model: "test" }, root);
  const b = openSession({ prompt: "同一个需求", model: "test" }, root);
  a.finish({ ok: true, id: "a" });
  b.finish({ ok: true, id: "b" });
  check("同秒同需求连续 openSession 生成不同目录", a.dir !== b.dir, `${a.dir} / ${b.dir}`);
  check("两个会话目录的 meta.json 都存在", existsSync(`${a.dir}/meta.json`) && existsSync(`${b.dir}/meta.json`));
  check("先写的结果没被后一个会话覆盖", existsSync(`${a.dir}/result.json`) && existsSync(`${b.dir}/result.json`));
  rmSync(root, { recursive: true, force: true });
}

// 2) ERC002 必须带结构化 partId；widenHits 优先读 partId（文案变了也不失效）
{
  const built = buildDesign(
    {
      meta: { name: "partid-check", rev: 1, targets: ["lceda"] },
      requirements: { title: "partId", summary: "", rails: [], interfaces: [], notes: [] },
      components: [{ ref: "U1", part: "NO-SUCH-PART-123", value: "bad" }],
      nets: [],
    },
    { repair: false },
  );
  const issue = built.issuesBefore.find((i) => i.code === "ERC002");
  check("ERC002 带结构化 partId", issue?.partId === "NO-SUCH-PART-123", JSON.stringify(issue));
  const widened = widenHits([], [{ ...issue!, partId: "STM32F103C8T6", detail: "文案已经改掉了，没有 part 引号" }]);
  check("widenHits 优先使用 partId（不依赖 detail 文案）", widened.some((h) => h.part.id === "STM32F103C8T6"), JSON.stringify(widened.map((h) => h.part.id).slice(0, 5)));
  const fallback = widenHits([], [{ ...issue!, partId: undefined, detail: 'part "STM32F103C8T6" 未命中本地器件库' }]);
  check("widenHits 保留旧 detail 正则兜底", fallback.some((h) => h.part.id === "STM32F103C8T6"), JSON.stringify(fallback.map((h) => h.part.id).slice(0, 5)));
}

console.log(failures.length ? `\n小回归失败 ${failures.length} 项：${failures.join(" / ")}` : "\n小回归全部通过");
if (failures.length) process.exit(1);