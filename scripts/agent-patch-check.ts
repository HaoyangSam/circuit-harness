import { readFileSync } from "node:fs";
import { applyPatches, canPatch, compactDesign } from "../src/ir/patch.js";
import { normalizeDesign } from "../src/ir/schema.js";
import { buildDesign } from "../src/pipeline.js";

/**
 * 补丁引擎回归。
 *
 * 补丁是「模型只输出差异」的地基，一旦应用错位（改错位号、把引脚接进两个网络、
 * 删除器件却留下悬空节点），后面的校验会把责任推给模型，而真正错的是这里。
 * 所以这一层用纯函数断言钉死：不联网、不调模型、秒级。
 */

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? `：${detail}` : ""}`);
  if (!ok) failures.push(name);
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const base = () => clone(JSON.parse(readFileSync("examples/stm32-min.json", "utf8")) as Record<string, unknown>);

/** 用真实校验器判断这份设计有没有 error，避免「补丁应用成功但设计是坏的」被当成通过 */
function errorCodes(design: unknown): string[] {
  const built = buildDesign(normalizeDesign(design), { repair: true });
  return built.issuesAfter.filter((i) => i.severity === "error").map((i) => i.code);
}

console.log("补丁引擎回归");

// 1. setPart 改限流电阻：把 10R 改成 220R 之后，LED 电流应回到合规范围
const withBadLed = () => {
  const d = base();
  const r2 = (d.components as Array<Record<string, unknown>>).find((c) => c.ref === "R2");
  if (r2) r2.value = "10R"; // 3.3V 经 10R → 约 130mA，远超 20mA 额定
  return d;
};
{
  const design = withBadLed();
  const before = errorCodes(design);
  check("原始设计确实有 ERC020（否则这条用例没意义）", before.includes("ERC020"), before.join(","));
  const r = applyPatches(design, [{ op: "setPart", ref: "R2", value: "220R" }]);
  check("setPart 无报错", r.errors.length === 0, r.errors.join("；"));
  const after = errorCodes(r.design);
  check("改完 0 error", after.length === 0, after.join(","));
  const comp = (r.design as { components: Array<{ ref: string; value?: string }> }).components.find((c) => c.ref === "R2");
  check("R2 的值真的变成 220R", comp?.value === "220R", String(comp?.value));
  check("原设计对象没被就地修改", (design as { components: Array<{ ref: string; value?: string }> }).components.find((c) => c.ref === "R2")?.value === "10R");
}

// 2. connect / disconnect 与幂等
{
  const design = base();
  const r1 = applyPatches(design, [{ op: "connect", net: "3V3", ref: "U1", pin: "24" }]);
  check("重复 connect 不报错但也不重复加", r1.log.some((l) => l.includes("已存在")), r1.log.join("；"));
  const nodes = ((r1.design as { nets: Array<{ name: string; nodes: Array<{ ref: string; pin: string }> }> }).nets.find(
    (n) => n.name === "3V3",
  )?.nodes ?? []).filter((n) => n.ref === "U1" && n.pin === "24");
  check("3V3 里 U1.24 只有一份", nodes.length === 1, String(nodes.length));

  const r2 = applyPatches(design, [{ op: "disconnect", net: "3V3", ref: "U1", pin: "24" }]);
  const after = ((r2.design as { nets: Array<{ name: string; nodes: Array<{ ref: string; pin: string }> }> }).nets.find(
    (n) => n.name === "3V3",
  )?.nodes ?? []).filter((n) => n.ref === "U1" && n.pin === "24");
  check("disconnect 真的删掉了节点", after.length === 0);

  const r3 = applyPatches(design, [{ op: "disconnect", net: "3V3", ref: "U1", pin: "24" }]);
  check("删不存在的节点不报错", r3.errors.length === 0, r3.errors.join("；"));
}

// 3. 一个引脚不能进两个网络
{
  const r = applyPatches(base(), [{ op: "connect", net: "GND", ref: "U1", pin: "24" }]);
  check("跨网络抢占引脚被拦", r.errors.some((e) => e.includes("已在网络 3V3")), r.errors.join("；"));
}

// 4. removeComponent 要连带清掉网络里的悬空节点
{
  const r = applyPatches(base(), [{ op: "removeComponent", ref: "Y1" }]);
  check("removeComponent 无报错", r.errors.length === 0, r.errors.join("；"));
  const left = (r.design as { nets: Array<{ nodes: Array<{ ref: string }> }> }).nets.some((n) =>
    n.nodes.some((x) => x.ref === "Y1"),
  );
  check("Y1 的节点被一起清掉", !left);
}

// 5. addComponent / addNet / setNet / removeNet
{
  const r = applyPatches(base(), [
    { op: "addComponent", ref: "TP1", part: "HDR-1X02", value: "TEST" },
    { op: "addNet", net: "TP", netClass: "signal" },
    { op: "connect", net: "TP", ref: "TP1", pin: "1" },
    { op: "setNet", net: "TP", netClass: "power", voltage: 3.3 },
  ]);
  check("组合补丁无报错", r.errors.length === 0, r.errors.join("；"));
  const net = (r.design as { nets: Array<{ name: string; class?: string; voltage?: number }> }).nets.find((n) => n.name === "TP");
  check("新网络属性生效", net?.class === "power" && net?.voltage === 3.3, JSON.stringify(net));
  const r2 = applyPatches(r.design, [{ op: "removeNet", net: "TP" }]);
  check("removeNet 生效", !(r2.design as { nets: Array<{ name: string }> }).nets.some((n) => n.name === "TP"));
}

// 6. 非法输入要指名道姓
{
  const cases: Array<[string, unknown, string]> = [
    ["未知 op", [{ op: "moveEverything" }], "op 不认识"],
    ["空补丁", [], "补丁是空的"],
    ["补丁不是数组", { op: "setPart" }, "必须是数组"],
    ["位号不存在", [{ op: "setPart", ref: "R99", value: "1k" }], "没有位号 R99"],
    ["网络不存在", [{ op: "connect", net: "NOPE", ref: "U1", pin: "1" }], "没有网络 NOPE"],
    ["addNet 撞名", [{ op: "addNet", net: "3V3" }], "已存在"],
    ["setPart 空动作", [{ op: "setPart", ref: "R2" }], "至少给一个"],
  ];
  for (const [name, patches, expect] of cases) {
    const r = applyPatches(base(), patches);
    check(`非法输入：${name}`, r.errors.some((e) => e.includes(expect)), r.errors.join("；"));
  }
}

// 7. 结构不支持就别硬来
{
  const boards = JSON.parse(readFileSync("examples/boards-two.json", "utf8"));
  const tpl = JSON.parse(readFileSync("examples/templates-stm32.json", "utf8"));
  const sheeted = { ...base(), sheets: [{ id: "s1", name: "页1", components: [], nets: [] }] };
  check("多板设计拒绝补丁", !canPatch(boards).ok, String(canPatch(boards).reason));
  check("用模板的设计拒绝补丁", !canPatch(tpl).ok, String(canPatch(tpl).reason));
  check("分页设计拒绝补丁", !canPatch(sheeted).ok, String(canPatch(sheeted).reason));
  check("扁平设计允许补丁", canPatch(base()).ok);
}

// 8. 紧凑视图必须比整份 JSON 小得多（补丁轮靠它替代整份 JSON）
{
  const design = base();
  const full = JSON.stringify(design).length;
  const compact = compactDesign(design).length;
  check("紧凑视图 ≤ 整份 JSON 的 60%", compact <= full * 0.6, `${compact} / ${full}`);
  check("紧凑视图包含位号与网络", compactDesign(design).includes("R2=") && compactDesign(design).includes("3V3"));
  console.log(`  · 尺寸：整份 ${full} 字符 → 紧凑 ${compact} 字符（${((compact / full) * 100).toFixed(1)}%）`);
}

// 9. 单点修复的补丁体积 vs 整份重写
{
  const design = base();
  const patch = JSON.stringify({ patches: [{ op: "setPart", ref: "R2", value: "220R" }] });
  const full = JSON.stringify(design);
  console.log(`  · 改一个值：补丁 ${patch.length} 字符 vs 整份 ${full.length} 字符（${(patch.length / full.length * 100).toFixed(1)}%）`);
  check("单点补丁不到整份的 5%", patch.length < full.length * 0.05, `${patch.length} / ${full.length}`);
}

console.log(failures.length ? `\n补丁引擎回归失败 ${failures.length} 项：${failures.join(" / ")}` : "\n补丁引擎回归全部通过");
if (failures.length) process.exit(1);
