import type { Issue } from "../ir/issues.js";
import type { DesignModel, ResolvedComponent } from "../model.js";

/**
 * 参数校验层：检查「合法」之外还要「能用」。
 * 全部是确定性计算，不依赖任何模型；数据不足时不下结论。
 */

/** 焊盘/走线的杂散电容估值，用于晶振负载电容核算 */
const C_STRAY = 3e-12;

function pinNet(model: DesignModel, ref: string, pin: string): string | undefined {
  return model.pinToNets.get(`${ref}:${pin}`)?.[0];
}

/** 从网络名推断电压：3V3 -> 3.3，5V -> 5，VBAT 之类推不出就返回 undefined */
function voltageFromName(name: string): number | undefined {
  const v33 = /(\d+)V(\d+)/i.exec(name);
  if (v33) return Number(`${v33[1]}.${v33[2]}`);
  const plain = /(\d+(?:\.\d+)?)V\b/i.exec(name);
  if (plain) return Number(plain[1]);
  return undefined;
}

function netVoltage(model: DesignModel, net: string | undefined): number | undefined {
  if (!net) return undefined;
  const n = model.nets.find((x) => x.name === net);
  // 依次尝试：网络自带电压 → requirements 声明的电源轨 → 从名字推断
  return n?.voltage ?? model.railVoltage.get(net) ?? voltageFromName(net);
}

export function parseOhm(v: string | undefined, fallback?: number): number | undefined {
  if (!v) return fallback;
  const m = /^([\d.]+)\s*([kKmMrR]?)/.exec(v.trim());
  if (!m) return fallback;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (unit === "k") return n * 1e3;
  if (unit === "m") return n * 1e6;
  return n;
}

function parseFarad(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const m = /^([\d.]+)\s*([pnuµm]?)/.exec(v.trim().replace(/μ|µ/g, "u"));
  if (!m) return undefined;
  const n = Number(m[1]);
  const u = m[2];
  if (u === "p") return n * 1e-12;
  if (u === "n") return n * 1e-9;
  if (u === "u") return n * 1e-6;
  if (u === "m") return n * 1e-3;
  return n;
}

function compsOnNet(model: DesignModel, net: string, kind: string): ResolvedComponent[] {
  const seen = new Set<string>();
  const out: ResolvedComponent[] = [];
  for (const n of model.nets) {
    if (n.name !== net) continue;
    for (const node of n.nodes) {
      if (node.comp.part.kind !== kind) continue;
      if (seen.has(node.ref)) continue;
      seen.add(node.ref);
      out.push(node.comp);
    }
  }
  return out;
}

/** 电阻另一端所在的网络 */
function otherNet(model: DesignModel, ref: string, net: string): string | undefined {
  for (const pin of ["1", "2"]) {
    if (pinNet(model, ref, pin) !== net) return pinNet(model, ref, pin);
  }
  return undefined;
}

export function checkParams(model: DesignModel): Issue[] {
  const issues: Issue[] = [];

  // 数据不足时不能装作查过了。这里把每处「跳过检查」的原因按规则聚合成 info，
  // 让「0 error」和「没查」在报告里能区分开。
  const skipped = new Map<string, { code: string; title: string; hint: string; refs: string[] }>();
  function note(code: string, title: string, hint: string, ref: string) {
    const key = `${code}|${title}`;
    const e = skipped.get(key) ?? { code, title, hint, refs: [] };
    if (!e.refs.includes(ref)) e.refs.push(ref);
    skipped.set(key, e);
  }

  // --- ERC020 LED 限流电流 ---
  for (const led of model.components.filter((c) => c.part.kind === "led")) {
    const anode = pinNet(model, led.ref, "2");
    const cathode = pinNet(model, led.ref, "1");
    if (!anode || !cathode) {
      note("ERC020", "LED 限流电流", "LED 未接成完整回路，无法计算电流", led.ref);
      continue;
    }

    const vf = led.part.attrs?.vf ?? 2.0;
    const imax = led.part.attrs?.imax ?? 0.02;

    const resistors = compsOnNet(model, anode, "resistor");
    if (resistors.length === 0) {
      note("ERC020", "LED 限流电流", "LED 阳极侧没有串联限流电阻", led.ref);
      continue;
    }

    const r = resistors[0];
    const ohm = parseOhm(r.value, r.part.attrs?.resistance);
    const supplyNet = otherNet(model, r.ref, anode);
    const supply = netVoltage(model, supplyNet);
    if (!ohm || supply === undefined) {
      note(
        "ERC020",
        "LED 限流电流",
        `供电网络 ${supplyNet ?? "(未接)"} 的电压推不出来，请在 networks 里补 voltage`,
        led.ref,
      );
      continue;
    }

    const current = (supply - vf) / ohm;
    if (current > imax * 1.2) {
      issues.push({
        code: "ERC020",
        severity: "error",
        title: "LED 限流电阻偏小，电流超额定",
        detail: `${led.ref} 经 ${r.ref}(${r.value}) 接 ${supplyNet}(${supply}V)，按 Vf=${vf}V 计算电流约 ${(current * 1000).toFixed(1)}mA，超过额定 ${(imax * 1000).toFixed(0)}mA`,
        anchor: { ref: r.ref },
        hint: `把 ${r.ref} 改到 ${Math.ceil((supply - vf) / imax / 100) * 100}Ω 以上`,
      });
    } else if (current < 0.001) {
      issues.push({
        code: "ERC020",
        severity: "warning",
        title: "LED 电流过小，可能不亮",
        detail: `${led.ref} 经 ${r.ref}(${r.value}) 接 ${supplyNet}(${supply}V)，电流仅 ${(current * 1000).toFixed(2)}mA`,
        anchor: { ref: r.ref },
        hint: `把 ${r.ref} 降到 ${Math.round(((supply - vf) / 0.005) / 10) * 10}Ω 左右可得到 5mA`,
      });
    }
  }

  // --- ERC021/022 电容耐压与降额 ---
  for (const cap of model.components.filter((c) => c.part.kind === "capacitor")) {
    const vmax = cap.part.attrs?.vmax;
    if (!vmax) {
      note("ERC021", "电容耐压", "器件没有额定电压参数", cap.ref);
      continue;
    }
    const nets = ["1", "2"].map((p) => pinNet(model, cap.ref, p)).filter(Boolean) as string[];
    const applied = Math.max(...nets.map((n) => netVoltage(model, n) ?? 0));
    if (applied <= 0) {
      note("ERC021", "电容耐压", "两端网络电压都推不出来", cap.ref);
      continue;
    }

    if (applied > vmax) {
      issues.push({
        code: "ERC021",
        severity: "error",
        title: "电容耐压不足",
        detail: `${cap.ref}(${cap.value}) 额定 ${vmax}V，实际承受 ${applied}V`,
        anchor: { ref: cap.ref },
        hint: "更换更高耐压的同容值电容",
      });
    } else if (applied * 1.5 > vmax) {
      issues.push({
        code: "ERC022",
        severity: "warning",
        title: "电容降额不足",
        detail: `${cap.ref}(${cap.value}) 额定 ${vmax}V，承受 ${applied}V，降额后仅剩 ${(vmax / applied).toFixed(2)} 倍余量（建议 ≥1.5）`,
        anchor: { ref: cap.ref },
        hint: "陶瓷电容在直流偏压下容值会衰减，建议留 1.5 倍以上余量",
      });
    }
  }

  // --- ERC023/024 稳压器输入与压差 ---
  for (const reg of model.components.filter((c) => c.part.kind === "regulator")) {
    // 先按引脚名找 VIN/VOUT（SOT-23-5 的 LDO 脚号和 SOT-223 不一样），找不到再退回 AMS1117 的 3/2
    const pinByName = (want: RegExp, fallback: string) =>
      reg.part.pins.find((p) => want.test(p.name.toUpperCase()))?.num ?? fallback;
    const vinNet = pinNet(model, reg.ref, pinByName(/^(VIN|IN)$/, "3"));
    const voutNet = pinNet(model, reg.ref, pinByName(/^(VOUT|OUT)$/, "2"));
    const vin = netVoltage(model, vinNet);
    const vout = netVoltage(model, voutNet) ?? reg.part.attrs?.vout;
    if (vin === undefined) {
      note(
        "ERC023",
        "稳压器输入与压差",
        `输入网络 ${vinNet ?? "(未接)"} 的电压推不出来，请在 networks 里补 voltage`,
        reg.ref,
      );
      continue;
    }

    const vinMin = reg.part.attrs?.vinMin;
    if (vinMin && vin < vinMin) {
      issues.push({
        code: "ERC023",
        severity: "error",
        title: "稳压器输入电压不足",
        detail: `${reg.ref} 输入 ${vinNet}(${vin}V) 低于最小输入 ${vinMin}V`,
        anchor: { ref: reg.ref },
        hint: "提高输入电压或改用低压差器件",
      });
    }
    if (vout !== undefined && vin - vout < 1.0) {
      issues.push({
        code: "ERC024",
        severity: "warning",
        title: "稳压器压差偏小",
        detail: `${reg.ref} 输入 ${vin}V、输出 ${vout}V，压差仅 ${(vin - vout).toFixed(2)}V，接近线性稳压器的 dropout`,
        anchor: { ref: reg.ref },
        hint: "AMS1117 类器件需要 ≥1.1V 压差，否则输出会跌落",
      });
    }
  }

  // --- ERC025 晶振负载电容匹配 ---
  for (const xtal of model.components.filter((c) => c.part.kind === "crystal")) {
    const target = xtal.part.attrs?.cl;
    if (!target) {
      note("ERC025", "晶振负载电容", "器件没有标称负载电容 CL，无法核算", xtal.ref);
      continue;
    }
    const sides = ["1", "3"].map((p) => pinNet(model, xtal.ref, p)).filter(Boolean) as string[];
    if (sides.length !== 2) {
      note("ERC025", "晶振负载电容", "两端没有分别接到有效网络", xtal.ref);
      continue;
    }

    const caps: number[] = [];
    for (const net of sides) {
      for (const cap of compsOnNet(model, net, "capacitor")) {
        const other = otherNet(model, cap.ref, net);
        const gnd = other ? model.nets.find((n) => n.name === other)?.class === "ground" : false;
        if (!gnd) continue;
        const f = parseFarad(cap.value) ?? cap.part.attrs?.capacitance;
        if (f) caps.push(f);
      }
    }
    if (caps.length !== 2) {
      note("ERC025", "晶振负载电容", "没有找到两脚各自对地的负载电容", xtal.ref);
      continue;
    }

    const clEff = (caps[0] * caps[1]) / (caps[0] + caps[1]) + C_STRAY;
    const dev = Math.abs(clEff - target) / target;
    if (dev > 0.3) {
      const ideal = 2 * (target - C_STRAY);
      issues.push({
        code: "ERC025",
        severity: "warning",
        title: "晶振负载电容与规格不匹配",
        detail: `${xtal.ref} 标称 CL=${(target * 1e12).toFixed(0)}pF，两只 ${(caps[0] * 1e12).toFixed(0)}pF 并联后等效 CL≈${(clEff * 1e12).toFixed(1)}pF（含 ${(C_STRAY * 1e12).toFixed(0)}pF 杂散），偏差 ${(dev * 100).toFixed(0)}%`,
        anchor: { ref: xtal.ref },
        hint: `建议两只都改为 ${(ideal * 1e12).toFixed(0)}pF 左右（标准值取最接近的）`,
      });
    }
  }

  // --- ERC026 电阻功率 ---
  for (const r of model.components.filter((c) => c.part.kind === "resistor")) {
    const pmax = r.part.attrs?.pmax;
    const ohm = parseOhm(r.value, r.part.attrs?.resistance);
    if (!pmax || !ohm) continue;
    const [a, b] = ["1", "2"].map((p) => pinNet(model, r.ref, p));
    const va = netVoltage(model, a);
    const vb = netVoltage(model, b);
    const grounded = [a, b].some((n) => (n ? model.nets.find((x) => x.name === n)?.class === "ground" : false));
    if (va === undefined || vb === undefined || !grounded) {
      note("ERC026", "电阻功率", "两端电压推不出来或没有接地端", r.ref);
      continue;
    }

    const p = ((va - vb) * (va - vb)) / ohm;
    if (p > pmax) {
      issues.push({
        code: "ERC026",
        severity: "error",
        title: "电阻功率超标",
        detail: `${r.ref}(${r.value}) 两端压差 ${Math.abs(va - vb).toFixed(2)}V，耗散 ${(p * 1000).toFixed(1)}mW，超过额定 ${(pmax * 1000).toFixed(0)}mW`,
        anchor: { ref: r.ref },
        hint: "换更大封装或提高阻值",
      });
    }
  }

  for (const s of skipped.values()) {
    issues.push({
      code: s.code,
      severity: "info",
      title: `未校验：${s.title}`,
      detail: `数据不足，这几项没有检查（不代表通过）：${s.refs.join("、")}`,
      anchor: { ref: s.refs[0] },
      hint: s.hint,
    });
  }

  return issues;
}
