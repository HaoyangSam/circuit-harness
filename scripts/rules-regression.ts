import { readFileSync } from "node:fs";
import { buildDesign } from "../src/pipeline.js";

/**
 * 规则回归：每个正例必须 0 error 且不触发本轮新增规则；
 * 每个反例必须命中指定规则；能自动修的反例还要验证修完 0 error。
 */
interface Case {
  file: string;
  must: string[];
  forbid: string[];
  /** 正例要求 0 error */
  clean?: boolean;
  /** 反例修复后应回到 0 error */
  repairFixes?: boolean;
  /** 期望的页数（多页设计） */
  sheets?: number;
}

const cases: Case[] = [
  // 正例：现有示例 + 真实样本片段
  { file: "examples/led-indicator.json", must: [], forbid: ["ERC025", "ERC027", "ERC028", "ERC029", "ERC030"], clean: true },
  { file: "examples/stm32-min.json", must: [], forbid: ["ERC025", "ERC027", "ERC028", "ERC029", "ERC030"], clean: true },
  { file: "examples/usb-c-power.json", must: [], forbid: ["ERC027", "ERC028", "ERC029", "ERC030"], clean: true },
  { file: "examples/usb-c-24p.json", must: [], forbid: ["ERC027", "ERC028", "ERC029", "ERC030"], clean: true },
  { file: "examples/real/usb-c-sink.json", must: [], forbid: ["ERC025", "ERC027", "ERC028", "ERC029", "ERC030"], clean: true },
  { file: "examples/real/i2c-sensor.json", must: [], forbid: ["ERC025", "ERC027", "ERC028", "ERC029", "ERC030"], clean: true },
  { file: "examples/real/two-sheet.json", must: [], forbid: ["ERC025", "ERC027", "ERC028", "ERC029", "ERC030", "ERC031", "ERC032"], clean: true, sheets: 2 },
  { file: "examples/templates-stm32.json", must: [], forbid: ["ERC025", "ERC027", "ERC028", "ERC029", "ERC030", "ERC031", "ERC032"], clean: true },
  { file: "examples/bus-i2c-spi.json", must: [], forbid: ["ERC035", "ERC036", "ERC037", "ERC038"], clean: true },
  { file: "examples/boards-two.json", must: [], forbid: ["ERC035", "ERC036", "ERC037", "ERC038", "ERC039", "ERC040"], clean: true, sheets: 2 },
  { file: "examples/reuse-led.json", must: [], forbid: ["ERC041", "ERC042"], clean: true },

  // 反例：每条规则至少一条
  { file: "examples/negative/cc-missing.json", must: ["ERC027"], forbid: [], repairFixes: true },
  { file: "examples/negative/i2c-no-pullup.json", must: ["ERC028"], forbid: [], repairFixes: true },
  { file: "examples/negative/decoupling.json", must: ["ERC029"], forbid: [], repairFixes: true },
  { file: "examples/negative/crystal-mismatch.json", must: ["ERC025"], forbid: [] },
  { file: "examples/negative/vbus-unprotected.json", must: ["ERC030"], forbid: [] },
  { file: "examples/negative/sheet-class-conflict.json", must: ["ERC031"], forbid: [] },
  { file: "examples/negative/sheet-cross-ref.json", must: ["ERC032"], forbid: [] },
  { file: "examples/negative/bus-address-conflict.json", must: ["ERC035"], forbid: [] },
  { file: "examples/negative/bus-member-missing.json", must: ["ERC036"], forbid: [] },
  { file: "examples/negative/bus-level-mismatch.json", must: ["ERC037"], forbid: [] },
  { file: "examples/negative/bus-slow-pullup.json", must: ["ERC038"], forbid: [] },
  { file: "examples/negative/boards-link-missing.json", must: ["ERC039"], forbid: [] },
  { file: "examples/negative/boards-unlinked-net.json", must: ["ERC040"], forbid: [] },
  { file: "examples/negative/reuse-port-isolated.json", must: ["ERC041"], forbid: [] },
  { file: "examples/negative/reuse-port-unused.json", must: ["ERC042"], forbid: [] },
];

let failed = 0;
for (const c of cases) {
  const spec = JSON.parse(readFileSync(c.file, "utf8"));
  const result = buildDesign(spec, { repair: false });
  const codes = new Set(result.issuesAfter.map((i) => i.code));
  const errors = result.issuesAfter.filter((i) => i.severity === "error").length;

  const problems: string[] = [];
  for (const code of c.must) if (!codes.has(code)) problems.push(`缺少 ${code}`);
  for (const code of c.forbid) if (codes.has(code)) problems.push(`误报 ${code}`);
  if (c.clean && errors > 0) problems.push(`${errors} 个 error`);
  if (c.sheets !== undefined && result.sheets.length !== c.sheets) {
    problems.push(`页数 ${result.sheets.length}，期望 ${c.sheets}`);
  }
  if (c.repairFixes) {
    const fixed = buildDesign(spec, { repair: true });
    if (!fixed.repairs.length) problems.push("没有产生修复动作");
    const left = fixed.issuesAfter.filter((i) => i.severity === "error").length;
    if (left > 0) problems.push(`修复后仍有 ${left} 个 error`);
  }

  const ok = problems.length === 0;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${c.file}${ok ? "" : " -> " + problems.join("；")}`);
}

console.log(failed === 0 ? "\n全部符合预期" : `\n${failed} 个用例不符合预期`);
process.exitCode = failed === 0 ? 0 : 1;
