import { readFileSync } from "node:fs";
import { normalizeDesign } from "../src/ir/schema.js";
import { guardRepair } from "../src/check/repair.js";

const design = normalizeDesign(JSON.parse(readFileSync("examples/stm32-min.json", "utf8")));

// 找一个真的没接的 U1 引脚
const used = new Set(design.nets.flatMap((n) => n.nodes.map((x) => `${x.ref}.${x.pin}`)));
const u1 = design.components.find((c) => c.ref === "U1")!;
const freePin = u1.part
  ? (u1.part as string)
  : "";
void freePin;
const free = (() => {
  for (let i = 2; i <= 48; i++) if (!used.has(`U1.${i}`)) return String(i);
  return "2";
})();
console.log(`未连接引脚: U1.${free}\n`);

const cases: Array<[string, Parameters<typeof guardRepair>[1], boolean]> = [
  ["删除有连接的网络", { kind: "drop_net", name: "GND" }, false],
  ["删除空网络", { kind: "drop_net", name: "NOBODY" }, false],
  ["抢走已连接的引脚", { kind: "connect_node", net: "GND", ref: "U1", pin: "24" }, false],
  ["接上未连接的引脚", { kind: "connect_node", net: "GND", ref: "U1", pin: free }, true],
  ["替换成引脚更少的器件", { kind: "replace_part", ref: "U1", part: "R-0402" }, false],
  ["重复添加位号", { kind: "add_component", ref: "R1", part: "C-0402-100N" }, false],
  ["添加不存在的器件", { kind: "add_component", ref: "C99", part: "NOPE" }, false],
  ["给已连接网络改类别", { kind: "set_net_class", name: "GND", cls: "signal" }, false],
];

let bad = 0;
for (const [name, action, expectAllowed] of cases) {
  const reason = guardRepair(design, action);
  const allowed = reason === null;
  const ok = allowed === expectAllowed;
  if (!ok) bad++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} -> ${allowed ? "允许" : "拒绝：" + reason}`);
}
console.log(bad === 0 ? "\n全部符合预期" : `\n${bad} 条不符合预期`);
process.exitCode = bad === 0 ? 0 : 1;
