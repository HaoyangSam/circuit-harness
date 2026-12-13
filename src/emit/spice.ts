import type { DesignModel, ResolvedComponent } from "../model.js";

/**
 * 把 Design IR 编译成 SPICE 网表。
 * 只对能确定行为的器件建模（R/C/L/D/LED），其余器件以注释形式保留，
 * 绝不用假设参数去"凑"一个能跑的仿真。
 */
export interface SpiceResult {
  netlist: string;
  /** 已建模的器件位号 */
  modeled: string[];
  /** 未建模的器件位号及原因 */
  skipped: Array<{ ref: string; mpn: string; reason: string }>;
}

/** "100nF" -> "100n"，SPICE 不认 F/H 后缀与 µ */
function spiceValue(v: string): string {
  const s = v.trim().replace(/µ/g, "u").replace(/μ/g, "u");
  const m = s.match(/^([\d.]+)\s*([pnuµmkKMG]?)(F|H|Ω|R|ohm)?$/i);
  if (!m) return s;
  const unit = (m[2] ?? "").toLowerCase();
  if (!unit) return m[1];
  const map: Record<string, string> = { p: "p", n: "n", u: "u", m: "m", k: "k", g: "meg", m2: "m" };
  return m[1] + (map[unit] ?? unit);
}

function nodeName(net: string): string {
  if (/^(gnd|ground|vss|0v)$/i.test(net)) return "0";
  const s = net.replace(/[^A-Za-z0-9_.]/g, "_");
  return /^[0-9]/.test(s) ? `N_${s}` : s;
}

export function emitSpiceNetlist(
  model: DesignModel,
  opts: { tran?: string; op?: boolean } = {},
): SpiceResult {
  const modeled: string[] = [];
  const skipped: SpiceResult["skipped"] = [];
  const body: string[] = [];

  const netOf = (ref: string, pin: string): string => {
    const nets = model.pinToNets.get(`${ref}:${pin}`);
    if (!nets || nets.length === 0) return `NC_${ref}_${pin}`;
    return nodeName(nets[0]);
  };

  const isGnd = (net: string) => nodeName(net) === "0";

  for (const c of model.components) {
    const kind = c.part.kind;
    if (kind === "resistor" || kind === "capacitor" || kind === "inductor") {
      const pins = c.part.pins;
      if (pins.length !== 2) {
        skipped.push({ ref: c.ref, mpn: c.part.mpn, reason: "引脚数不为 2" });
        continue;
      }
      const letter = kind === "resistor" ? "R" : kind === "capacitor" ? "C" : "L";
      const el = c.ref.startsWith(letter) ? c.ref : `${letter}_${c.ref}`;
      body.push(`${el} ${netOf(c.ref, pins[0].num)} ${netOf(c.ref, pins[1].num)} ${spiceValue(c.value)}`);
      modeled.push(c.ref);
      continue;
    }

    if (kind === "diode" || kind === "led") {
      // 引脚 1 = K（阴极），2 = A（阳极）；SPICE 顺序是 anode cathode
      const a = netOf(c.ref, "2");
      const k = netOf(c.ref, "1");
      body.push(`${c.ref.startsWith("D") ? c.ref : `D_${c.ref}`} ${a} ${k} ${kind === "led" ? "LEDMOD" : "DMOD"}`);
      modeled.push(c.ref);
      continue;
    }

    if (kind === "crystal") {
      skipped.push({ ref: c.ref, mpn: c.part.mpn, reason: "晶振需厂商等效模型，未建模" });
      continue;
    }

    skipped.push({ ref: c.ref, mpn: c.part.mpn, reason: "数字/电源 IC 未建模，仅保留连接关系" });
  }

  // 电源轨用理想电压源替代，保证模拟部分有确定的激励
  const sources: string[] = [];
  for (const [net, v] of model.railVoltage) {
    if (isGnd(net)) continue;
    sources.push(`V${nodeName(net)} ${nodeName(net)} 0 DC ${v}`);
  }

  const control: string[] = [];
  if (opts.op !== false) control.push(".op");
  if (opts.tran) control.push(`.tran ${opts.tran}`);

  const unmodeled = skipped.length
    ? skipped.map((s) => `* 未建模 ${s.ref} (${s.mpn})：${s.reason}`).join("\n")
    : "* 全部器件已建模";

  const netlist = [
    `* circuit-harness 生成的 SPICE 网表`,
    `* 设计：${model.design.meta.name}  rev ${model.design.meta.rev}`,
    `* 注意：电源轨按理想电压源处理，IC 未建模，仿真结论仅对模拟部分成立`,
    unmodeled,
    ``,
    `* --- 器件 ---`,
    ...body,
    ``,
    `* --- 激励 ---`,
    ...sources,
    ``,
    `* --- 模型 ---`,
    `.model DMOD D(Is=2.52e-9 N=1.752 Rs=0.568 Cjo=1.7e-12)`,
    `.model LEDMOD D(Is=1e-20 N=1.8 Rs=8 Cjo=30e-12 Eg=2.1)`,
    ``,
    `* --- 分析 ---`,
    ...control,
    `.end`,
    ``,
  ].join("\n");

  return { netlist, modeled, skipped };
}

/** 供检查器使用：有多少器件真正参与可仿真网表 */
export function spiceCoverage(model: DesignModel): { total: number; modeled: number } {
  const analogKinds = new Set(["resistor", "capacitor", "inductor", "diode", "led"]);
  const analog = model.components.filter((c: ResolvedComponent) => analogKinds.has(c.part.kind));
  return { total: model.components.length, modeled: analog.length };
}
