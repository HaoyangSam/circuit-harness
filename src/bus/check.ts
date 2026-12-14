import type { Issue } from "../ir/issues.js";
import type { DesignModel, ResolvedNet } from "../model.js";
import type { Bus, BusMember, I2cBus, SpiBus, UartBus } from "../ir/bus.js";
import { I2C_ADDR_MAX, I2C_ADDR_MIN } from "../ir/bus.js";
import { boardOfSheet } from "../ir/schema.js";
import { parseOhm } from "../check/params.js";

/**
 * 总线对象的语义检查：ERC035 地址 / ERC036 接线 / ERC037 电平 / ERC038 上拉与上升时间。
 * 只做静态核算，数据不足时不下结论（不装查过）。
 * 多板时同名网络不合并，所以所有查找都限定在总线所在的那块板上。
 */

function boardOfBus(model: DesignModel, sheet: string | undefined): string {
  return sheet ? (boardOfSheet(model.design, sheet) ?? "main") : "main";
}

function netOf(model: DesignModel, board: string, name: string): ResolvedNet | undefined {
  return model.nets.find((n) => n.name === name && n.board === board);
}

function voltageOf(model: DesignModel, board: string, name: string | undefined): number | undefined {
  if (!name) return undefined;
  const net = netOf(model, board, name);
  if (net?.voltage !== undefined) return net.voltage;
  const rail = model.railVoltage.get(name);
  if (rail !== undefined) return rail;
  // 从网名推断（3V3 / 5V），与 check/params.ts 保持一致
  const v33 = /(\d+)V(\d+)/i.exec(name);
  if (v33) return Number(`${v33[1]}.${v33[2]}`);
  const plain = /(\d+(?:\.\d+)?)V\b/i.exec(name);
  if (plain) return Number(plain[1]);
  return undefined;
}

function isOn(model: DesignModel, board: string, ref: string, netName: string): boolean {
  return Boolean(netOf(model, board, netName)?.nodes.some((n) => n.ref === ref));
}

interface PullInfo {
  ref: string;
  ohm?: number;
}

/** 线上另一端接电源类网络的电阻 */
function pullsToPower(model: DesignModel, net: ResolvedNet | undefined): PullInfo[] {
  if (!net) return [];
  const seen = new Set<string>();
  const out: PullInfo[] = [];
  for (const node of net.nodes) {
    if (node.comp.part.kind !== "resistor" || seen.has(node.ref)) continue;
    const other = node.comp.part.pins.find((p) => p.num !== node.pin);
    if (!other) continue;
    const otherNets = model.pinToNets.get(`${node.ref}:${other.num}`) ?? [];
    if (!otherNets.some((n) => netOf(model, net.board, n)?.class === "power")) continue;
    seen.add(node.ref);
    out.push({ ref: node.ref, ohm: parseOhm(node.comp.value, node.comp.part.attrs?.resistance) });
  }
  return out;
}

/** 7 位地址：60 或 "0x3C"，其余写法返回 undefined */
function parseAddress(value: number | string): number | undefined {
  if (typeof value === "number") return Number.isInteger(value) ? value : undefined;
  const text = value.trim().toLowerCase();
  const hex = /^0x([0-9a-f]+)$/.exec(text);
  if (hex) return parseInt(hex[1], 16);
  if (/^\d+$/.test(text)) return Number(text);
  return undefined;
}

function fmtOhm(ohm: number): string {
  if (ohm >= 1e6) return `${Number((ohm / 1e6).toFixed(2))}MΩ`;
  if (ohm >= 1e3) return `${Number((ohm / 1e3).toFixed(1))}kΩ`;
  return `${Number(ohm.toFixed(0))}Ω`;
}

function missingNet(label: string, name: string): Issue {
  return {
    code: "ERC036",
    severity: "error",
    title: "总线网络不存在",
    detail: `${label} 声明的网络 ${name} 在设计里找不到`,
    anchor: { net: name },
    hint: "先在 nets 里定义该网络并接线，或修正总线里的网络名",
  };
}

/** ERC037：成员工作电平与总线电平、器件耐压 */
function checkLevels(
  model: DesignModel,
  board: string,
  label: string,
  members: BusMember[],
  reference: number | undefined,
  issues: Issue[],
): void {
  const declared = members
    .map((m) => ({ ref: m.ref, v: voltageOf(model, board, m.vdd) }))
    .filter((x): x is { ref: string; v: number } => x.v !== undefined);

  if (reference !== undefined) {
    for (const d of declared) {
      if (Math.abs(d.v - reference) > 0.2) {
        issues.push({
          code: "ERC037",
          severity: "warning",
          title: "总线成员电平与总线不一致",
          detail: `${d.ref} 标称工作电压 ${d.v}V，${label} 的电源轨是 ${reference}V，直接相连会有电平/灌电流风险`,
          anchor: { ref: d.ref },
          hint: "统一供电电压，或加电平转换（如 TXS0102）",
        });
      }
    }
  } else if (declared.length > 1) {
    const values = declared.map((d) => d.v);
    const max = Math.max(...values);
    const min = Math.min(...values);
    if (max - min > 0.2) {
      const list = declared.map((d) => `${d.ref} ${d.v}V`).join("、");
      issues.push({
        code: "ERC037",
        severity: "warning",
        title: "总线成员电平不一致",
        detail: `${label} 的成员工作电压不一致：${list}`,
        anchor: { ref: declared[0].ref },
        hint: "统一供电电压，或加电平转换",
      });
    }
  }

  const busV = reference ?? (declared.length ? Math.max(...declared.map((d) => d.v)) : undefined);
  if (busV === undefined) return;
  for (const m of members) {
    const comp = model.byRef.get(m.ref);
    const vmax = comp?.part.attrs?.vmax;
    if (vmax === undefined || busV <= vmax) continue;
    issues.push({
      code: "ERC037",
      severity: "warning",
      title: "总线成员耐压不足",
      detail: `${m.ref}(${comp!.part.mpn}) 耐压 ${vmax}V，低于总线电平 ${busV}V`,
      anchor: { ref: m.ref },
      hint: "换更高耐压的器件，或降低总线电平",
    });
  }
}

function checkI2c(model: DesignModel, bus: I2cBus, label: string, issues: Issue[]): void {
  const board = boardOfBus(model, bus.sheet);
  if (bus.sda === bus.scl) {
    issues.push({
      code: "ERC036",
      severity: "error",
      title: "I2C 的 SDA / SCL 不能是同一个网络",
      detail: `${label} 把 sda 和 scl 都写成了 ${bus.sda}`,
      anchor: { net: bus.sda },
      hint: "分别指定两条信号线",
    });
  }

  for (const line of [bus.sda, bus.scl]) {
    if (!netOf(model, board, line)) issues.push(missingNet(label, line));
  }

  // ERC036 接线：成员必须接到两条信号线上
  for (const m of bus.members) {
    if (!model.byRef.has(m.ref)) {
      issues.push({
        code: "ERC036",
        severity: "error",
        title: "总线成员不在设计里",
        detail: `${label} 的成员 ${m.ref} 没有对应的元器件`,
        anchor: { ref: m.ref },
        hint: "修正成员位号，或先把该器件加进 components",
      });
      continue;
    }
    const onSda = isOn(model, board, m.ref, bus.sda);
    const onScl = isOn(model, board, m.ref, bus.scl);
    if (!onSda && !onScl) {
      issues.push({
        code: "ERC036",
        severity: "error",
        title: "总线成员没有接入信号线",
        detail: `${m.ref} 既不在 ${bus.sda} 也不在 ${bus.scl} 上`,
        anchor: { ref: m.ref },
        hint: `把 ${m.ref} 的 SDA / SCL 引脚接到 ${bus.sda} / ${bus.scl}`,
      });
    } else if (!onSda) {
      issues.push({
        code: "ERC036",
        severity: "error",
        title: "总线成员缺少一条信号线",
        detail: `${m.ref} 已接 ${bus.scl}，但没有接到 ${bus.sda}`,
        anchor: { ref: m.ref, net: bus.scl },
        hint: `把 ${m.ref} 的 SDA 引脚接到 ${bus.sda}`,
      });
    } else if (!onScl) {
      issues.push({
        code: "ERC036",
        severity: "error",
        title: "总线成员缺少一条信号线",
        detail: `${m.ref} 已接 ${bus.sda}，但没有接到 ${bus.scl}`,
        anchor: { ref: m.ref, net: bus.sda },
        hint: `把 ${m.ref} 的 SCL 引脚接到 ${bus.scl}`,
      });
    }
  }

  // ERC035 地址
  const byAddr = new Map<number, string[]>();
  for (const m of bus.members) {
    if (m.address === undefined) continue;
    const addr = parseAddress(m.address);
    if (addr === undefined) {
      issues.push({
        code: "ERC035",
        severity: "warning",
        title: "I2C 地址写法无法解析",
        detail: `${m.ref} 的地址 ${JSON.stringify(m.address)} 既不是整数也不是 0xNN`,
        anchor: { ref: m.ref },
        hint: "用 7 位地址，例如 60 或 \"0x3C\"",
      });
      continue;
    }
    if (addr < I2C_ADDR_MIN || addr > I2C_ADDR_MAX) {
      issues.push({
        code: "ERC035",
        severity: "warning",
        title: "I2C 地址超出 7 位范围",
        detail: `${m.ref} 的地址 0x${addr.toString(16)} 不在 0x08~0x77 之间，多半写成了 8 位读/写地址`,
        anchor: { ref: m.ref },
        hint: "换成 7 位地址（0x08~0x77）",
      });
    }
    const list = byAddr.get(addr) ?? [];
    list.push(m.ref);
    byAddr.set(addr, list);
  }
  for (const [addr, refs] of byAddr) {
    if (refs.length < 2) continue;
    issues.push({
      code: "ERC035",
      severity: "error",
      title: "I2C 地址冲突",
      detail: `${label} 上 ${refs.join(" 和 ")} 都用了地址 0x${addr.toString(16)}，通信时会互相应答`,
      anchor: { ref: refs[0], net: bus.sda },
      hint: "改其中一个器件的地址（跳线/寄存器），或换用另一条 I2C 总线",
    });
  }

  // ERC037 电平
  checkLevels(model, board, label, bus.members, voltageOf(model, board, bus.rail), issues);

  // ERC038 上拉与上升时间
  if (bus.pullup === false) return;
  const cap = 15e-12 + 10e-12 * Math.max(bus.members.length, 2);
  const limit = bus.speed <= 100_000 ? 1000 : bus.speed <= 400_000 ? 300 : 120;

  for (const line of [bus.sda, bus.scl]) {
    const pulls = pullsToPower(model, netOf(model, board, line));
    const ohms = pulls.map((p) => p.ohm).filter((x): x is number => x !== undefined);
    if (!ohms.length) {
      issues.push({
        code: "ERC038",
        severity: "warning",
        title: "I2C 总线缺少上拉",
        detail: `${line} 上没有接到 ${bus.rail} 的电阻，开漏总线无法拉高`,
        anchor: { net: line },
        hint: `从 ${bus.rail} 经 ${fmtOhm(bus.pullup)} 上拉（或确认器件内部已有上拉）`,
      });
      continue;
    }
    const ohm = Math.min(...ohms);
    const tr = 0.8473 * ohm * cap;
    if (tr * 1e9 > limit) {
      issues.push({
        code: "ERC038",
        severity: "warning",
        title: "I2C 上升时间超出速率要求",
        detail: `${line} 用 ${fmtOhm(ohm)} 上拉，按总线电容约 ${(cap * 1e12).toFixed(0)}pF 估算上升时间约 ${(tr * 1e9).toFixed(0)}ns，超过 ${(bus.speed / 1000).toFixed(0)}kHz 的 ${limit}ns 限值`,
        anchor: { ref: pulls[0].ref, net: line },
        hint: "减小上拉阻值（400kHz 常用 2.2k~4.7k）",
      });
    }
  }
}

function checkSpi(model: DesignModel, bus: SpiBus, label: string, issues: Issue[]): void {
  const board = boardOfBus(model, bus.sheet);
  for (const line of [bus.sck, bus.mosi, bus.miso]) {
    if (!netOf(model, board, line)) issues.push(missingNet(label, line));
  }
  for (const cs of bus.cs) {
    if (!netOf(model, board, cs)) issues.push(missingNet(label, cs));
  }

  for (const m of bus.members) {
    if (!model.byRef.has(m.ref)) {
      issues.push({
        code: "ERC036",
        severity: "error",
        title: "总线成员不在设计里",
        detail: `${label} 的成员 ${m.ref} 没有对应的元器件`,
        anchor: { ref: m.ref },
        hint: "修正成员位号，或先把该器件加进 components",
      });
      continue;
    }
    if (!isOn(model, board, m.ref, bus.sck)) {
      issues.push({
        code: "ERC036",
        severity: "error",
        title: "SPI 成员没有接时钟",
        detail: `${m.ref} 不在 ${bus.sck} 上`,
        anchor: { ref: m.ref },
        hint: `把 ${m.ref} 的 SCK 引脚接到 ${bus.sck}`,
      });
    }
    if (!isOn(model, board, m.ref, bus.mosi) && !isOn(model, board, m.ref, bus.miso)) {
      issues.push({
        code: "ERC036",
        severity: "error",
        title: "SPI 成员没有接数据线",
        detail: `${m.ref} 既不在 ${bus.mosi} 也不在 ${bus.miso} 上`,
        anchor: { ref: m.ref },
        hint: `把 ${m.ref} 的 MOSI / MISO 接到 ${bus.mosi} / ${bus.miso}`,
      });
    }
    if (m.cs) {
      if (!netOf(model, board, m.cs)) issues.push(missingNet(label, m.cs));
      else if (!isOn(model, board, m.ref, m.cs)) {
        issues.push({
          code: "ERC036",
          severity: "error",
          title: "SPI 成员没有接片选",
          detail: `${m.ref} 指定了片选 ${m.cs}，但该器件不在这个网络上`,
          anchor: { ref: m.ref, net: m.cs },
          hint: `把 ${m.ref} 的 CS 引脚接到 ${m.cs}`,
        });
      }
    }
  }

  checkLevels(model, board, label, bus.members, undefined, issues);
}

function checkUart(model: DesignModel, bus: UartBus, label: string, issues: Issue[]): void {
  const board = boardOfBus(model, bus.sheet);
  if (bus.tx === bus.rx) {
    issues.push({
      code: "ERC036",
      severity: "error",
      title: "UART 的 TX / RX 不能是同一个网络",
      detail: `${label} 把 tx 和 rx 都写成了 ${bus.tx}`,
      anchor: { net: bus.tx },
      hint: "分别指定收发两条线",
    });
  }
  for (const line of [bus.tx, bus.rx]) {
    if (!netOf(model, board, line)) issues.push(missingNet(label, line));
  }

  for (const m of bus.members) {
    if (!model.byRef.has(m.ref)) {
      issues.push({
        code: "ERC036",
        severity: "error",
        title: "总线成员不在设计里",
        detail: `${label} 的成员 ${m.ref} 没有对应的元器件`,
        anchor: { ref: m.ref },
        hint: "修正成员位号，或先把该器件加进 components",
      });
      continue;
    }
    if (!isOn(model, board, m.ref, bus.tx) && !isOn(model, board, m.ref, bus.rx)) {
      issues.push({
        code: "ERC036",
        severity: "error",
        title: "UART 成员没有接入",
        detail: `${m.ref} 既不在 ${bus.tx} 也不在 ${bus.rx} 上`,
        anchor: { ref: m.ref },
        hint: `把 ${m.ref} 的 TX / RX 接到 ${bus.tx} / ${bus.rx}`,
      });
    }
  }

  checkLevels(model, board, label, bus.members, undefined, issues);
}

export function checkBuses(model: DesignModel): Issue[] {
  const issues: Issue[] = [];
  for (const bus of model.design.buses) {
    const label = `总线 ${bus.id ?? bus.type.toUpperCase()}`;
    if (bus.type === "i2c") checkI2c(model, bus, label, issues);
    else if (bus.type === "spi") checkSpi(model, bus, label, issues);
    else checkUart(model, bus, label, issues);
  }
  return issues;
}
