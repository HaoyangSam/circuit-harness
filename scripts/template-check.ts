import { normalizeDesign } from "../src/ir/schema.js";
import { getPart } from "../src/library/parts.js";
import { TEMPLATES } from "../src/templates/builtin.js";

/**
 * 模板层回归：
 * 1. 每个内置模板单独展开都要通过 schema，且引脚全部落在料号上；
 * 2. 模板声明的外部网络必须与设计里同名网络合并；
 * 3. 用错模板/选项/位号时必须给出可读报错，而不是静默生成错电路。
 */

const base = (templates: unknown[]) => ({
  meta: { name: "模板冒烟", rev: 1 },
  requirements: { title: "模板冒烟" },
  templates,
});

let bad = 0;
const pass = (msg: string) => console.log(`PASS ${msg}`);
const fail = (msg: string) => {
  bad++;
  console.log(`FAIL ${msg}`);
};

for (const t of TEMPLATES) {
  try {
    const d = normalizeDesign(base([{ template: t.id }]));
    if (!d.components.length) throw new Error("没有展开出器件");
    if (d.templates.length) throw new Error("展开后 templates 没有清空");

    const byRef = new Map(d.components.map((c) => [c.ref, c]));
    if (byRef.size !== d.components.length) throw new Error("位号重复");
    for (const c of d.components) {
      if (!getPart(c.part)) throw new Error(`位号 ${c.ref} 的 part ${c.part} 不在库里`);
    }
    for (const n of d.nets) {
      for (const nd of n.nodes) {
        const c = byRef.get(nd.ref);
        if (!c) throw new Error(`网络 ${n.name} 引用了不存在的位号 ${nd.ref}`);
        const part = getPart(c.part)!;
        if (!part.pins.some((p) => p.num === nd.pin)) {
          throw new Error(`网络 ${n.name} 引用了 ${nd.ref} 不存在的引脚 ${nd.pin}`);
        }
      }
    }
    pass(`${t.id} → ${d.components.map((c) => `${c.ref}:${c.part}`).join(" ")}`);
  } catch (e) {
    fail(`${t.id} 展开失败：${(e as Error).message}`);
  }
}

// 外部网络与设计同名网络合并，且模板不会重复写顶层器件
try {
  const d = normalizeDesign({
    ...base([{ template: "swd", refs: { j: "J9" } }]),
    components: [{ ref: "U1", part: "STM32F103C8T6" }],
    nets: [{ name: "SWDIO", class: "signal", nodes: [{ ref: "U1", pin: "34" }] }],
  });
  const swdio = d.nets.find((n) => n.name === "SWDIO");
  const refs = swdio?.nodes.map((n) => `${n.ref}.${n.pin}`) ?? [];
  if (!swdio || swdio.nodes.length !== 2 || !refs.includes("J9.2")) {
    throw new Error(`SWDIO 节点不对：${refs.join(" ")}`);
  }
  const gnd = d.nets.find((n) => n.name === "GND");
  if (!gnd) throw new Error("模板的 GND 网络没有落进设计");
  pass(`外部网络合并 → SWDIO = ${refs.join(" + ")}`);
} catch (e) {
  fail(`外部网络合并：${(e as Error).message}`);
}

const negatives: Array<{ name: string; design: unknown; expect: RegExp }> = [
  { name: "未知模板", design: base([{ template: "buck" }]), expect: /未知模板/ },
  { name: "选项名写错", design: base([{ template: "ldo", options: { vin: "5V", voutRial: "3V3" } }]), expect: /没有选项/ },
  {
    name: "位号被占用",
    design: { ...base([{ template: "swd", refs: { j: "U1" } }]), components: [{ ref: "U1", part: "STM32F103C8T6" }] },
    expect: /已被占用/,
  },
  {
    name: "多页未指定 sheet",
    design: {
      ...base([{ template: "swd" }]),
      sheets: [
        { id: "a", name: "A" },
        { id: "b", name: "B" },
      ],
    },
    expect: /sheet/,
  },
  { name: "库里没有 9V 输出的稳压器", design: base([{ template: "ldo", options: { vout: 9 } }]), expect: /稳压器/ },
  { name: "选项类型不对", design: base([{ template: "crystal", options: { mhz: "八兆" } }]), expect: /需要数字/ },
];

for (const n of negatives) {
  try {
    normalizeDesign(n.design);
    fail(`${n.name}：没有报错`);
  } catch (e) {
    const msg = (e as Error).message;
    if (n.expect.test(msg)) pass(`${n.name} → ${msg.split("\n")[0].slice(0, 90)}`);
    else fail(`${n.name}：报错信息不对（${msg}）`);
  }
}

console.log(bad === 0 ? "\n模板全部符合预期" : `\n${bad} 项不符合预期`);
process.exitCode = bad === 0 ? 0 : 1;
