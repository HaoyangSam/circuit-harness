import type { Issue } from "../ir/issues.js";
import type { DesignModel, ResolvedNet } from "../model.js";
import { getPart } from "../library/parts.js";
import { checkParams } from "./params.js";

/** 复位 / 使能类输入脚，浮空会导致上电行为不确定 */
const PULL_REQUIRED = /^(NRST|RESET|RST|BOOT0|BOOT1|EN|SHDN)$/i;

function makeAllocator(model: DesignModel) {
  const counters = new Map<string, number>();
  for (const c of model.components) {
    const m = /^([A-Z]{1,3})(\d+)$/.exec(c.ref);
    if (!m) continue;
    const prefix = m[1];
    counters.set(prefix, Math.max(counters.get(prefix) ?? 0, Number(m[2])));
  }
  return (prefix: string): string => {
    const next = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, next);
    return `${prefix}${next}`;
  };
}

function groundNet(model: DesignModel): ResolvedNet | undefined {
  return model.nets.find((n) => n.class === "ground");
}

function powerNets(model: DesignModel): ResolvedNet[] {
  return model.nets.filter((n) => n.class === "power" && n.nodes.length > 0);
}

/** 找出「该电源轨上是否有一颗电容另一脚接地」 */
function hasDecoupling(model: DesignModel, rail: ResolvedNet, gnd: ResolvedNet): boolean {
  for (const node of rail.nodes) {
    if (node.comp.part.kind !== "capacitor") continue;
    const otherPin = node.comp.part.pins.find((p) => p.num !== node.pin);
    if (!otherPin) continue;
    const otherNets = model.pinToNets.get(`${node.ref}:${otherPin.num}`) ?? [];
    if (otherNets.some((n) => n === gnd.name)) {
      return true;
    }
  }
  return false;
}

export function runChecks(model: DesignModel): Issue[] {
  const issues: Issue[] = [...model.issues];
  const alloc = makeAllocator(model);
  const gnd = groundNet(model);

  // --- ERC005 同一引脚挂了多个网络 ---
  for (const [key, netList] of model.pinToNets) {
    if (netList.length > 1) {
      const [ref, pin] = key.split(":");
      issues.push({
        code: "ERC005",
        severity: "error",
        title: "引脚被接到多个网络",
        detail: `${ref}.${pin} 同时属于网络 ${netList.join(" / ")}，会造成短路或连接歧义`,
        anchor: { ref, pin },
        hint: "每个引脚只能属于一个网络，请删除多余的连接",
      });
    }
  }

  // --- ERC007 电源脚未供电 ---
  for (const comp of model.components) {
    for (const pin of comp.part.pins) {
      if (pin.type !== "power_in") continue;
      if (model.pinToNets.has(`${comp.ref}:${pin.num}`)) continue;

      const isGnd = /^(vss|gnd|vssa)/i.test(pin.name);
      const target = isGnd ? gnd : powerNets(model).find((n) => (n.voltage ?? 0) <= (comp.part.attrs?.vmax ?? 99));
      issues.push({
        code: "ERC007",
        severity: "error",
        title: "电源引脚未连接",
        detail: `${comp.ref}(${comp.part.mpn}) 的 ${pin.num} 号脚 ${pin.name} 是电源引脚，但没有接入任何网络`,
        anchor: { ref: comp.ref, pin: pin.num },
        hint: target ? `建议接到 ${target.name}` : "需要先定义电源网络再连接",
        repair: target
          ? [{ kind: "connect_node", net: target.name, ref: comp.ref, pin: pin.num }]
          : undefined,
        repairLabel: target ? `把 ${comp.ref}.${pin.num} 接到 ${target.name}` : undefined,
      });
    }
  }

  // --- ERC009 空网络 / 单点网络 ---
  // 空网络可以直接删；但只有 1 个节点的网络不能删——删了等于把「悬空引脚」藏起来。
  for (const net of model.nets) {
    if (net.nodes.length === 0) {
      issues.push({
        code: "ERC009",
        severity: "warning",
        title: "空网络",
        detail: `网络 ${net.name} 没有任何连接点`,
        anchor: { net: net.name },
        hint: "删除这个空网络",
        repair: [{ kind: "drop_net", name: net.name }],
        repairLabel: `删除空网络 ${net.name}`,
      });
      continue;
    }
    if (net.nodes.length === 1) {
      const n = net.nodes[0];
      issues.push({
        code: "ERC009",
        severity: "error",
        title: "引脚悬空（网络只有一端）",
        detail: `${n.ref}.${n.pin} 接在网络 ${net.name} 上，但全网只有这一个连接点，等于没有接`,
        anchor: { ref: n.ref, pin: n.pin, net: net.name },
        hint: "把另一端接上（如接到排针/连接器），或去掉这个网络",
      });
    }
  }

  // --- ERC008 缺少地网络 ---
  if (!gnd) {
    issues.push({
      code: "ERC008",
      severity: "error",
      title: "没有地网络",
      detail: "整个设计里找不到 class=ground 的网络，任何电路都必须有参考地",
      anchor: {},
      hint: "新增一个名为 GND、class=ground 的网络，并把所有 VSS/GND 引脚接上去",
    });
  }

  // --- ERC010 去耦缺失 ---
  if (gnd) {
    for (const rail of powerNets(model)) {
      const consumers = rail.nodes.filter(
        (n) => n.comp.part.pins.find((p) => p.num === n.pin)?.type === "power_in",
      );
      if (consumers.length === 0) continue;
      if (hasDecoupling(model, rail, gnd)) continue;

      const ref = alloc("C");
      issues.push({
        code: "ERC010",
        severity: "warning",
        title: "电源轨缺少去耦电容",
        detail: `电源 ${rail.name} 上有 ${consumers.length} 个器件取电，但没有任何去耦电容接到 ${gnd.name}`,
        anchor: { net: rail.name },
        hint: "每个电源引脚附近放一颗 100nF",
        repair: [
          { kind: "add_component", ref, part: "C-0402-100N" },
          { kind: "connect_node", net: rail.name, ref, pin: "1" },
          { kind: "connect_node", net: gnd.name, ref, pin: "2" },
        ],
        repairLabel: `为 ${rail.name} 增加去耦电容 ${ref}`,
      });
    }
  }

  // --- ERC012 电压超过器件耐压 ---
  for (const net of model.nets) {
    const v = net.voltage ?? model.railVoltage.get(net.name);
    if (v === undefined) continue;
    for (const node of net.nodes) {
      const vmax = node.comp.part.attrs?.vmax;
      if (vmax !== undefined && v > vmax) {
        issues.push({
          code: "ERC012",
          severity: "error",
          title: "电压超过器件耐压",
          detail: `网络 ${net.name} 为 ${v}V，但 ${node.comp.ref}(${node.comp.part.mpn}) 耐压仅 ${vmax}V`,
          anchor: { ref: node.comp.ref, net: net.name },
          hint: "换用更高耐压的器件，或降低该轨电压",
        });
      }
    }
  }

  // --- ERC013 电源网络未标电压 ---
  for (const net of powerNets(model)) {
    if (net.voltage !== undefined) continue;
    if (model.railVoltage.has(net.name)) continue;
    issues.push({
      code: "ERC013",
      severity: "warning",
      title: "电源网络缺少电压标注",
      detail: `网络 ${net.name} 是电源轨，但没有电压信息，无法做耐压与电平校验`,
      anchor: { net: net.name },
      hint: "补上 voltage 字段",
    });
  }

  // --- ERC014 稳压器输入不足 ---
  for (const comp of model.components) {
    const vinMin = comp.part.attrs?.vinMin;
    if (vinMin === undefined) continue;
    const vinPin = comp.part.pins.find((p) => p.name === "VIN");
    if (!vinPin) continue;
    const nets = model.pinToNets.get(`${comp.ref}:${vinPin.num}`) ?? [];
    const net = model.nets.find((n) => n.name === nets[0]);
    const v = net?.voltage ?? (net ? model.railVoltage.get(net.name) : undefined);
    if (v !== undefined && v < vinMin) {
      issues.push({
        code: "ERC014",
        severity: "warning",
        title: "稳压器输入电压不足",
        detail: `${comp.ref} 需要至少 ${vinMin}V 输入，当前 ${net?.name} 只有 ${v}V，输出会不稳`,
        anchor: { ref: comp.ref, net: net?.name },
        hint: "提高输入电压或改用低压差 / 升压方案",
      });
    }
  }

  // --- ERC015 输出对输出 ---
  for (const net of model.nets) {
    const outputs = net.nodes.filter(
      (n) => n.comp.part.pins.find((p) => p.num === n.pin)?.type === "output",
    );
    if (outputs.length > 1) {
      issues.push({
        code: "ERC015",
        severity: "error",
        title: "多个输出直接并联",
        detail: `网络 ${net.name} 上有 ${outputs.length} 个输出脚：${outputs.map((o) => `${o.ref}.${o.pin}`).join(", ")}`,
        anchor: { net: net.name },
        hint: "加隔离电阻 / 二极管，或改成开漏结构",
      });
    }
  }

  // --- ERC017 复位 / 启动脚缺少上拉 ---
  const rail = powerNets(model)[0];
  for (const net of model.nets) {
    if (net.class !== "signal") continue;
    for (const node of net.nodes) {
      const pinDef = node.comp.part.pins.find((p) => p.num === node.pin);
      if (!pinDef || !PULL_REQUIRED.test(pinDef.name)) continue;
      const hasResistor = net.nodes.some((n) => n.comp.part.kind === "resistor");
      if (hasResistor || !rail) continue;
      const ref = alloc("R");
      issues.push({
        code: "ERC017",
        severity: "warning",
        title: "复位/启动脚缺少上拉",
        detail: `${node.comp.ref}.${pinDef.name}（${net.name}）没有上拉电阻，上电状态不确定`,
        anchor: { ref: node.comp.ref, pin: node.pin, net: net.name },
        hint: `从 ${rail.name} 经 10k 上拉`,
        repair: [
          { kind: "add_component", ref, part: "R-0402", value: "10k" },
          { kind: "connect_node", net: net.name, ref, pin: "2" },
          { kind: "connect_node", net: rail.name, ref, pin: "1" },
        ],
        repairLabel: `给 ${net.name} 加上拉电阻 ${ref} (10k)`,
      });
    }
  }

  // --- INFO 料号未核验 ---
  const unverified = model.components.filter((c) => !c.lcscVerified);
  if (unverified.length) {
    issues.push({
      code: "INF001",
      severity: "info",
      title: "料号未核验",
      detail: `${unverified.length} 个器件没有核验过的立创编号，BOM 里会标记为待核对`,
      anchor: {},
      hint: "接上立创商城 API 后可自动补全并核验库存与价格",
    });
  }

  // --- 参数校验：合法之后还要能用 ---
  issues.push(...checkParams(model));

  return issues;
}

export function summarize(issues: Issue[]) {
  return {
    total: issues.length,
    errors: issues.filter((i) => i.severity === "error").length,
    warnings: issues.filter((i) => i.severity === "warning").length,
    infos: issues.filter((i) => i.severity === "info").length,
  };
}
