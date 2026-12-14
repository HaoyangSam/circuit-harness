import type { Issue } from "../ir/issues.js";
import type { DesignModel, ResolvedNet } from "../model.js";
import { allParts, getPart } from "../library/parts.js";
import { checkParams, parseOhm } from "./params.js";
import { checkBuses } from "../bus/check.js";
import { checkBoards } from "./boards.js";
import { checkReuse } from "../reuse/check.js";
import { boardOfSheet } from "../ir/schema.js";

/** 复位 / 使能类输入脚，浮空会导致上电行为不确定 */
const PULL_REQUIRED = /^(NRST|RESET|RST|BOOT0|BOOT1|EN|SHDN)$/i;

/** USB-C 受电端 Rd = 5.1k（±10%，实际 4.7k 也能被充电器接受） */
const RD_MIN = 4_590;
const RD_MAX = 5_610;

const I2C_PIN = /^(SDA|SCL)\d*$/i;
const I2C_NET = /(^|[^A-Z0-9_])(SDA|SCL)\d*([^A-Z0-9_]|$)/i;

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

function groundNet(model: DesignModel, board?: string): ResolvedNet | undefined {
  return model.nets.find((n) => n.class === "ground" && (!board || n.board === board));
}

function powerNets(model: DesignModel, board?: string): ResolvedNet[] {
  return model.nets.filter((n) => n.class === "power" && n.nodes.length > 0 && (!board || n.board === board));
}

/** 某个引脚（ref:pin）实际接到的网络；按 net id 比较，避免多板同名网络互相误判 */
function netsAtPin(model: DesignModel, ref: string, pin: string): ResolvedNet[] {
  return model.nets.filter((n) => n.nodes.some((nd) => nd.ref === ref && nd.pin === pin));
}

/** 找出「该电源轨上是否有一颗电容另一脚接地」 */
function hasDecoupling(model: DesignModel, rail: ResolvedNet, gnd: ResolvedNet): boolean {
  for (const node of rail.nodes) {
    if (node.comp.part.kind !== "capacitor") continue;
    const otherPin = node.comp.part.pins.find((p) => p.num !== node.pin);
    if (!otherPin) continue;
    const otherNets = netsAtPin(model, node.ref, otherPin.num);
    if (otherNets.some((n) => n.id === gnd.id)) {
      return true;
    }
  }
  return false;
}

/** 网络上对地电容的数量（按器件去重） */
function capsToGround(model: DesignModel, net: ResolvedNet, gnd: ResolvedNet): number {
  const seen = new Set<string>();
  for (const node of net.nodes) {
    if (node.comp.part.kind !== "capacitor" || seen.has(node.ref)) continue;
    const otherPin = node.comp.part.pins.find((p) => p.num !== node.pin);
    if (!otherPin) continue;
    const otherNets = netsAtPin(model, node.ref, otherPin.num);
    if (otherNets.some((n) => n.id === gnd.id)) seen.add(node.ref);
  }
  return seen.size;
}

/** 按名找网络；多板时必须指定板，否则同名网络会串板 */
function netOf(model: DesignModel, name: string, board?: string): ResolvedNet | undefined {
  return model.nets.find((n) => n.name === name && (!board || n.board === board));
}

/** 电阻另一端接到的网络（电阻按两端器件处理） */
function otherPinNet(model: DesignModel, ref: string, usedPin: string, net: ResolvedNet): ResolvedNet | undefined {
  const comp = model.byRef.get(ref);
  if (!comp) return undefined;
  for (const pin of comp.part.pins) {
    if (pin.num === usedPin) continue;
    const other = netsAtPin(model, ref, pin.num).find((n) => n.id !== net.id);
    if (other) return other;
  }
  return undefined;
}

interface Pull {
  ref: string;
  ohm?: number;
  /** 另一端所在网络 */
  to: ResolvedNet;
}

/** 某个网络上所有「另一端接到别处」的电阻 */
function pullsOnNet(model: DesignModel, net: ResolvedNet | undefined): Pull[] {
  if (!net) return [];
  const seen = new Set<string>();
  const out: Pull[] = [];
  for (const node of net.nodes) {
    if (node.comp.part.kind !== "resistor" || seen.has(node.ref)) continue;
    const to = otherPinNet(model, node.ref, node.pin, net);
    if (!to) continue;
    seen.add(node.ref);
    out.push({ ref: node.ref, ohm: parseOhm(node.comp.value, node.comp.part.attrs?.resistance), to });
  }
  return out;
}

/** 优先用库里真实阻值的电阻，找不到再退回通用 0402 + value 覆盖 */
function resistorPart(ohm: number): string {
  return allParts().find((p) => p.kind === "resistor" && p.attrs?.resistance === ohm)?.id ?? "R-0402";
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
      const target = isGnd
        ? groundNet(model, comp.board)
        : powerNets(model, comp.board).find((n) => (n.voltage ?? 0) <= (comp.part.attrs?.vmax ?? 99));
      issues.push({
        code: "ERC007",
        severity: "error",
        title: "电源引脚未连接",
        detail: `${comp.ref}(${comp.part.mpn}) 的 ${pin.num} 号脚 ${pin.name} 是电源引脚，但没有接入任何网络`,
        anchor: { ref: comp.ref, pin: pin.num, board: comp.board, sheet: comp.sheet },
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
        anchor: { net: net.name, board: net.board, sheet: net.sheets[0] },
        hint: "删除这个空网络",
        repair: [{ kind: "drop_net", name: net.name, board: net.board }],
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
        anchor: { ref: n.ref, pin: n.pin, net: net.name, board: net.board, sheet: n.sheet },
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
  for (const rail of powerNets(model)) {
    const railGnd = groundNet(model, rail.board);
    if (!railGnd) continue;
    const consumers = rail.nodes.filter(
      (n) => n.comp.part.pins.find((p) => p.num === n.pin)?.type === "power_in",
    );
    if (consumers.length === 0) continue;
    if (hasDecoupling(model, rail, railGnd)) continue;

    const ref = alloc("C");
    issues.push({
      code: "ERC010",
      severity: "warning",
      title: "电源轨缺少去耦电容",
      detail: `电源 ${rail.name} 上有 ${consumers.length} 个器件取电，但没有任何去耦电容接到 ${railGnd.name}`,
      anchor: { net: rail.name, board: rail.board, sheet: rail.sheets[0] },
      hint: "每个电源引脚附近放一颗 100nF",
      repair: [
        { kind: "add_component", ref, part: "C-0402-100N" },
        { kind: "connect_node", net: rail.name, ref, pin: "1" },
        { kind: "connect_node", net: railGnd.name, ref, pin: "2" },
      ],
      repairLabel: `为 ${rail.name} 增加去耦电容 ${ref}`,
    });
  }

  // --- ERC029 电源脚去耦不足（每个有源器件的电源脚就近一颗） ---
  for (const rail of powerNets(model)) {
    const railGnd = groundNet(model, rail.board);
    if (!railGnd) continue;
    const active = rail.nodes.filter((n) => {
      if (n.comp.part.kind !== "ic" && n.comp.part.kind !== "regulator") return false;
      const pin = n.comp.part.pins.find((p) => p.num === n.pin);
      return pin?.type === "power_in" && !/^(GND|VSS|VSSA|AGND|DGND|PGND|EP|PAD)/i.test(pin.name);
    });
    if (!active.length) continue;
    const caps = capsToGround(model, rail, railGnd);
    if (caps >= active.length) continue;

    const deficit = active.length - caps;
    let repair: Issue["repair"];
    const added: string[] = [];
    if (deficit <= 3) {
      repair = [];
      for (let i = 0; i < deficit; i++) {
        const ref = alloc("C");
        added.push(ref);
        repair.push({ kind: "add_component", ref, part: "C-0402-100N" });
        repair.push({ kind: "connect_node", net: rail.name, ref, pin: "1" });
        repair.push({ kind: "connect_node", net: railGnd.name, ref, pin: "2" });
      }
    }
    issues.push({
      code: "ERC029",
      severity: "warning",
      title: "电源脚去耦不足",
      detail: `${rail.name} 上有 ${active.length} 个有源器件电源脚，但只有 ${caps} 颗对地电容；每个电源脚应就近一颗 100nF`,
      anchor: { net: rail.name, board: rail.board, sheet: rail.sheets[0] },
      hint: "每个 VDD/VCC 脚配一颗 100nF，整条轨再并一颗 10uF",
      repair,
      repairLabel: repair ? `为 ${rail.name} 补 ${deficit} 颗 100nF（${added.join("、")}）` : undefined,
    });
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
          anchor: { ref: node.comp.ref, net: net.name, board: net.board },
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
      anchor: { net: net.name, board: net.board },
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
    const net = model.nets.find((n) => n.name === nets[0] && n.board === comp.board);
    const v = net?.voltage ?? (net ? model.railVoltage.get(net.name) : undefined);
    if (v !== undefined && v < vinMin) {
      issues.push({
        code: "ERC014",
        severity: "warning",
        title: "稳压器输入电压不足",
        detail: `${comp.ref} 需要至少 ${vinMin}V 输入，当前 ${net?.name} 只有 ${v}V，输出会不稳`,
        anchor: { ref: comp.ref, net: net?.name, board: comp.board, sheet: comp.sheet },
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
        anchor: { net: net.name, board: net.board },
        hint: "加隔离电阻 / 二极管，或改成开漏结构",
      });
    }
  }

  // --- ERC017 复位 / 启动脚缺少上拉 ---
  for (const net of model.nets) {
    if (net.class !== "signal") continue;
    const rail = powerNets(model, net.board)[0];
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
        anchor: { ref: node.comp.ref, pin: node.pin, net: net.name, board: net.board, sheet: net.sheets[0] },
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

  // --- ERC027 USB-C 受电口缺少 CC 下拉（Rd 5.1k） ---
  for (const comp of model.components) {
    if (comp.part.kind !== "connector") continue;
    const tag = `${comp.part.id} ${comp.part.mpn}`;
    if (!/usb[-_ ]?c|type[-_ ]?c/i.test(tag)) continue;

    const ccPins = comp.part.pins.filter((p) => /^CC\d*$/i.test(p.name));
    if (!ccPins.length) continue;
    const compGnd = groundNet(model, comp.board);

    for (const pin of ccPins) {
      const netName = (model.pinToNets.get(`${comp.ref}:${pin.num}`) ?? [])[0];
      if (!netName) {
        issues.push({
          code: "ERC027",
          severity: "error",
          title: "USB-C CC 脚悬空",
          detail: `${comp.ref}(${comp.part.mpn}) 的 ${pin.name}(${pin.num}) 没有接任何网络，Type-C 充电器不会识别到设备`,
          anchor: { ref: comp.ref, pin: pin.num, board: comp.board, sheet: comp.sheet },
          hint: "受电设备每个 CC 脚各接一只 5.1kΩ 到 GND（4.7k 也可用）",
        });
        continue;
      }

      const ccNet = netOf(model, netName, comp.board);
      const pulls = pullsOnNet(model, ccNet);
      // 有电阻上拉到电源轨 → 这是供电端（Rp），不按受电端规则查
      if (pulls.some((p) => p.to.class === "power")) continue;
      // CC 直接接到 PD / CC 控制器（如 LDR6023）时，由芯片负责，不要求分立 Rd
      const byController = (ccNet?.nodes ?? []).some((n) => {
        if (n.ref === comp.ref) return false;
        return /^CC\d*$/i.test(n.comp.part.pins.find((p) => p.num === n.pin)?.name ?? "");
      });
      if (byController) continue;

      const rd = pulls.find((p) => p.to.class === "ground");
      if (!rd) {
        let repair: Issue["repair"];
        let ref = "";
        if (compGnd) {
          ref = alloc("R");
          repair = [
            { kind: "add_component", ref, part: resistorPart(5_100), value: "5.1k" },
            { kind: "connect_node", net: netName, ref, pin: "1" },
            { kind: "connect_node", net: compGnd.name, ref, pin: "2" },
          ];
        }
        issues.push({
          code: "ERC027",
          severity: "error",
          title: "USB-C 缺少 CC 下拉（5.1k）",
          detail: `${comp.ref} 的 ${pin.name}（网络 ${netName}）没有下拉到地，充电器会认为没有设备，VBUS 不上电`,
          anchor: { ref: comp.ref, pin: pin.num, net: netName, board: comp.board, sheet: comp.sheet },
          hint: "每个 CC 脚各接一只 5.1kΩ 到 GND，两只不能共用一颗",
          repair,
          repairLabel: repair ? `给 ${netName} 增加 5.1k 下拉 ${ref}` : undefined,
        });
      } else if (rd.ohm !== undefined && (rd.ohm < RD_MIN || rd.ohm > RD_MAX)) {
        const shown = rd.ohm >= 1000 ? `${(rd.ohm / 1000).toFixed(1)}kΩ` : `${rd.ohm}Ω`;
        issues.push({
          code: "ERC027",
          severity: "warning",
          title: "USB-C CC 下拉阻值偏离 5.1k",
          detail: `${comp.ref} 的 ${pin.name} 经 ${rd.ref}(${shown}) 下拉，偏离规范值 5.1kΩ（4.7k~5.6k 可接受）`,
          anchor: { ref: rd.ref, net: netName },
          hint: "把下拉电阻改为 5.1kΩ",
        });
      }
    }
  }

  // --- ERC028 I2C 总线缺少上拉 ---
  // 声明了 pullup:false 的总线，说明上拉在别处（比如总线另一端的板上），不再重复告警
  const noPull = new Set<string>();
  for (const bus of model.design.buses) {
    if (bus.type !== "i2c" || bus.pullup !== false) continue;
    const board = bus.sheet ? boardOfSheet(model.design, bus.sheet) : "main";
    if (!board) continue;
    noPull.add(`${board}:${bus.sda}`);
    noPull.add(`${board}:${bus.scl}`);
  }
  for (const net of model.nets) {
    if (net.class === "power" || net.class === "ground") continue;
    if (net.nodes.length < 2) continue;
    if (noPull.has(`${net.board}:${net.name}`)) continue;

    const pinNamed = net.nodes.some((n) =>
      I2C_PIN.test(n.comp.part.pins.find((p) => p.num === n.pin)?.name ?? ""),
    );
    if (!pinNamed && !I2C_NET.test(net.name)) continue;

    // 上拉必须接到本板的电源轨，不能借用别的板的同名网络
    const i2cRail =
      model.nets.find((n) => n.class === "power" && n.voltage === 3.3 && n.board === net.board) ??
      powerNets(model, net.board)[0];

    const ups = pullsOnNet(model, net).filter((p) => p.to.class === "power");
    if (ups.length) {
      const odd = ups.find((p) => p.ohm !== undefined && (p.ohm < 1_000 || p.ohm > 10_000));
      if (odd) {
        const shown = (odd.ohm ?? 0) >= 1000 ? `${((odd.ohm ?? 0) / 1000).toFixed(1)}kΩ` : `${odd.ohm}Ω`;
        issues.push({
          code: "ERC028",
          severity: "warning",
          title: "I2C 上拉阻值不合适",
          detail: `${net.name} 的上拉 ${odd.ref} 为 ${shown}，常规范围 1k~10k（3.3V 总线多用 4.7k）`,
          anchor: { ref: odd.ref, net: net.name, board: net.board },
          hint: "改为 4.7kΩ 左右，兼顾上升沿与灌电流",
        });
      }
      continue;
    }

    let repair: Issue["repair"];
    let ref = "";
    if (i2cRail && i2cRail.name !== net.name) {
      ref = alloc("R");
      repair = [
        { kind: "add_component", ref, part: resistorPart(4_700), value: "4.7k" },
        { kind: "connect_node", net: net.name, ref, pin: "2" },
        { kind: "connect_node", net: i2cRail.name, ref, pin: "1" },
      ];
    }
    issues.push({
      code: "ERC028",
      severity: "warning",
      title: "I2C 总线缺少上拉",
      detail: `${net.name} 上没有接到电源的电阻，I2C 是开漏输出，缺上拉无法拉高`,
      anchor: { net: net.name, board: net.board, sheet: net.sheets[0] },
      hint: i2cRail ? `从 ${i2cRail.name} 经 4.7k 上拉` : "先定义一个电源轨，再补上拉电阻",
      repair,
      repairLabel: repair ? `给 ${net.name} 增加 4.7k 上拉 ${ref}` : undefined,
    });
  }

  // --- ERC030 USB-C VBUS 缺少保护 ---
  for (const comp of model.components) {
    if (comp.part.kind !== "connector") continue;
    if (!/usb[-_ ]?c|type[-_ ]?c/i.test(`${comp.part.id} ${comp.part.mpn}`)) continue;

    const seen = new Set<string>();
    for (const pin of comp.part.pins.filter((p) => /^VBUS$/i.test(p.name))) {
      for (const netName of model.pinToNets.get(`${comp.ref}:${pin.num}`) ?? []) {
        if (seen.has(netName)) continue;
        seen.add(netName);
        const net = netOf(model, netName, comp.board);
        if (!net) continue;
        const protectedNet = net.nodes.some((n) => {
          const part = n.comp.part;
          return part.kind === "diode" || /tvs|esd|smf|tpd|压敏/i.test(`${part.mpn} ${part.desc ?? ""}`);
        });
        if (protectedNet) continue;
        issues.push({
          code: "ERC030",
          severity: "warning",
          title: "USB-C VBUS 缺少保护",
          detail: `${comp.ref} 的 VBUS（${netName}）上没有 TVS/ESD 或防反接二极管，插拔浪涌和静电会直接打到后级`,
          anchor: { ref: comp.ref, net: netName, board: comp.board, sheet: comp.sheet },
          hint: "在 VBUS 入口加 TVS（如 SMF5.0A）或肖特基防反接",
        });
      }
    }
  }

  // --- ERC035~038 总线对象（I2C / SPI / UART）---
  issues.push(...checkBuses(model));

  // --- ERC039~040 多板（板间连接 / 跨板同名网络）---
  issues.push(...checkBoards(model));

  // --- ERC041~042 复用块（端口悬空 / 块内端口没接线）---
  issues.push(...checkReuse(model));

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
