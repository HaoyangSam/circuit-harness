import { BusSchema, type Bus } from "../ir/bus.js";
import { makeRefAllocator, rawContainers, type RawContainer } from "../ir/containers.js";
import { allParts, getPart, type PartDef } from "../library/parts.js";

/**
 * 把 buses 声明展开成需要的实物连接。
 *
 * 当前只做一件有确定性答案的事：给 I2C 的两条线各补一颗到 rail 的上拉。
 * - rail 不存在、线不存在、线上已有到电源的电阻 → 跳过（缺什么交给 checkBuses 报）；
 * - 幂等：重复调用不会重复加电阻；
 * - SPI / UART 不自动加串联电阻：串阻要拆网络，属于设计决策，不擅自改。
 *
 * buses 本身保留在 IR 里（声明式语义），不像 templates 那样清空。
 */

export class BusError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BusError";
  }
}

interface RawNode {
  ref: string;
  pin: string;
}

function asNodes(net: Record<string, unknown>): RawNode[] {
  if (!Array.isArray(net.nodes)) net.nodes = [];
  return net.nodes as RawNode[];
}

function index(containers: RawContainer[]) {
  const partIdByRef = new Map<string, string>();
  const pinNet = new Map<string, string>();
  const classOf = new Map<string, string>();
  for (const c of containers) {
    for (const comp of c.components) {
      partIdByRef.set(String(comp.ref ?? ""), String(comp.part ?? ""));
    }
    for (const n of c.nets) {
      const name = String(n.name ?? "");
      if (!classOf.has(name)) classOf.set(name, typeof n.class === "string" ? n.class : "signal");
      for (const node of asNodes(n)) pinNet.set(`${node.ref}:${node.pin}`, name);
    }
  }
  return { partIdByRef, pinNet, classOf };
}

function hasNet(containers: RawContainer[], name: string): boolean {
  return containers.some((c) => c.nets.some((n) => String(n.name) === name));
}

function findNetContainer(
  containers: RawContainer[],
  sheet: string | undefined,
  name: string,
): RawContainer | undefined {
  const order = sheet
    ? [...containers.filter((c) => c.id === sheet), ...containers.filter((c) => c.id !== sheet)]
    : containers;
  return order.find((c) => c.nets.some((n) => String(n.name) === name));
}

/** 线上是否已有「另一端接电源类网络」的电阻 */
function hasPullToPower(containers: RawContainer[], line: string): boolean {
  const { partIdByRef, pinNet, classOf } = index(containers);
  for (const c of containers) {
    for (const n of c.nets) {
      if (String(n.name) !== line) continue;
      for (const node of asNodes(n)) {
        const part = getPart(partIdByRef.get(node.ref) ?? "");
        if (!part || part.kind !== "resistor") continue;
        const other = part.pins.find((p) => p.num !== node.pin);
        if (!other) continue;
        const otherNet = pinNet.get(`${node.ref}:${other.num}`);
        if (otherNet && classOf.get(otherNet) === "power") return true;
      }
    }
  }
  return false;
}

function fmtOhm(ohm: number): string {
  if (ohm >= 1e6) return `${Number((ohm / 1e6).toFixed(2))}M`;
  if (ohm >= 1e3) return `${Number((ohm / 1e3).toFixed(2))}k`;
  return `${Number(ohm.toFixed(2))}`;
}

/** 按对数距离挑最接近的电阻，同阻值时优先 0402 */
function resistorFor(ohm: number): { part: PartDef; value: string } {
  const cands = allParts()
    .filter((p) => p.kind === "resistor" && p.attrs?.resistance)
    .sort((a, b) => Number(!/0402/.test(a.id)) - Number(!/0402/.test(b.id)));
  if (!cands.length) throw new BusError("器件库里没有带阻值的电阻，无法自动补上拉");
  let best = cands[0];
  let bestScore = Math.abs(Math.log(best.attrs!.resistance! / ohm));
  for (const p of cands) {
    const score = Math.abs(Math.log(p.attrs!.resistance! / ohm));
    if (score < bestScore) {
      best = p;
      bestScore = score;
    }
  }
  return { part: best, value: fmtOhm(best.attrs!.resistance!) };
}

function addPullup(
  containers: RawContainer[],
  holder: RawContainer,
  line: string,
  rail: string,
  ohm: number,
  alloc: (prefix: string) => string,
): void {
  const { part, value } = resistorFor(ohm);
  const [a, b] = part.pins;
  if (!a || !b) throw new BusError(`电阻 ${part.id} 少于两个引脚，不能当上拉用`);
  const ref = alloc("R");
  holder.components.push({ ref, part: part.id, value });

  const lineNet = holder.nets.find((n) => String(n.name) === line)!;
  asNodes(lineNet).push({ ref, pin: b.num });

  const railNet = holder.nets.find((n) => String(n.name) === rail);
  if (railNet) {
    asNodes(railNet).push({ ref, pin: a.num });
    return;
  }
  // 上拉跨页：在本页补一个同名电源网标，靠同名网络合并接到别页的电源轨
  const voltage = containers
    .flatMap((c) => c.nets)
    .filter((n) => String(n.name) === rail && typeof n.voltage === "number")
    .map((n) => n.voltage as number)[0];
  holder.nets.push({
    name: rail,
    class: "power",
    ...(voltage !== undefined ? { voltage } : {}),
    nodes: [{ ref, pin: a.num }],
  });
}

export function expandBuses(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const raw = input as Record<string, unknown>;
  const list = raw.buses;
  if (!Array.isArray(list) || list.length === 0) return raw;

  const buses: Bus[] = list.map((item, i) => {
    const parsed = BusSchema.safeParse(item);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((x) => `${x.path.join(".") || "(根)"}: ${x.message}`).join("；");
      throw new BusError(`第 ${i + 1} 个 buses 声明不合法：${detail}`);
    }
    return parsed.data;
  });

  const { containers, multi, boards } = rawContainers(raw);
  const { alloc } = makeRefAllocator(containers);

  for (const bus of buses) {
    if (multi && bus.sheet && !containers.some((c) => c.id === bus.sheet)) {
      throw new BusError(
        `总线 ${bus.id ?? bus.type} 指定的 sheet "${bus.sheet}" 不存在，可用：${containers.map((c) => c.id).join(" / ")}`,
      );
    }
    // 多板时同名网络不再跨板合并，必须用 sheet 指明补上拉的板
    if (boards && !bus.sheet) {
      throw new BusError(
        `总线 ${bus.id ?? bus.type} 用在多板设计里，必须写 "sheet" 指明在哪一页补上拉（可用：${containers
          .map((c) => c.id)
          .join(" / ")}）`,
      );
    }
    if (bus.type !== "i2c" || bus.pullup === false) continue;
    // 多板时同名网络不跨板合并：所有查找都限制在 bus.sheet 所属的板内
    const sheetContainer = bus.sheet ? containers.find((c) => c.id === bus.sheet) : undefined;
    const scope = sheetContainer ? containers.filter((c) => c.board === sheetContainer.board) : containers;
    if (!hasNet(scope, bus.rail)) continue;

    for (const line of [bus.sda, bus.scl]) {
      if (line === bus.rail) continue;
      const holder = findNetContainer(scope, bus.sheet, line);
      if (!holder) continue;
      if (hasPullToPower(scope, line)) continue;
      addPullup(scope, holder, line, bus.rail, bus.pullup, alloc);
    }
  }

  return raw;
}
