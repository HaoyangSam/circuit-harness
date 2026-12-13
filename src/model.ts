import type { Design, IRNet, NetClass } from "./ir/schema.js";
import type { Issue } from "./ir/issues.js";
import { getPart, suggestParts, type PartDef } from "./library/parts.js";
import { getBinding, isValidCnum } from "./library/lcsc.js";
import { buildSymbol, type SymbolGeom } from "./library/symbols.js";

export interface ResolvedComponent {
  ref: string;
  part: PartDef;
  value: string;
  sheet: string;
  footprint: string;
  symbol: SymbolGeom;
  /** 立创编号，来自 data/lcsc.json 的核验结果 */
  lcsc: string | null;
  lcscVerified: boolean;
  stock?: number;
  price?: number;
  /** 立创商城上的封装名，用于导入后核对与绑定 */
  lcscFootprint?: string;
  /** 立创商城上的厂家名 */
  lcscManufacturer?: string;
}

export interface ResolvedNode {
  ref: string;
  pin: string;
  comp: ResolvedComponent;
}

export interface ResolvedNet {
  name: string;
  class: NetClass;
  voltage?: number;
  nodes: ResolvedNode[];
}

export interface DesignModel {
  design: Design;
  components: ResolvedComponent[];
  byRef: Map<string, ResolvedComponent>;
  nets: ResolvedNet[];
  /** "ref:pin" -> 网络名列表（正常应只有一个） */
  pinToNets: Map<string, string[]>;
  /** 电源轨电压，来自 requirements */
  railVoltage: Map<string, number>;
  issues: Issue[];
}

export function resolveDesign(design: Design): DesignModel {
  const issues: Issue[] = [];
  const components: ResolvedComponent[] = [];
  const byRef = new Map<string, ResolvedComponent>();

  for (const c of design.components) {
    if (byRef.has(c.ref)) {
      issues.push({
        code: "ERC001",
        severity: "error",
        title: "位号重复",
        detail: `位号 ${c.ref} 定义了多次`,
        anchor: { ref: c.ref },
        hint: "删除重复定义，或把其中一个改成新位号",
      });
      continue;
    }
    const part = getPart(c.part);
    if (!part) {
      const cands = suggestParts(c.part);
      issues.push({
        code: "ERC002",
        severity: "error",
        title: "器件不在库中",
        detail: `part "${c.part}" 未命中本地器件库`,
        anchor: { ref: c.ref },
        hint: cands.length ? `可改用：${cands.join(" / ")}` : "请从器件库中选择已有 part id",
      });
      continue;
    }
    const binding = getBinding(part.id);
    const lcsc = binding && isValidCnum(binding.lcsc) ? binding.lcsc : part.lcsc;
    const rc: ResolvedComponent = {
      ref: c.ref,
      part,
      value: c.value ?? part.value ?? "",
      sheet: c.sheet ?? "root",
      footprint: c.footprint ?? part.footprint,
      symbol: buildSymbol(part),
      lcsc,
      lcscVerified: Boolean(binding?.verified && lcsc),
      stock: binding?.stock,
      price: binding?.price,
      lcscFootprint: binding?.footprint,
      lcscManufacturer: binding?.manufacturer,
    };
    components.push(rc);
    byRef.set(c.ref, rc);
  }

  const nets: ResolvedNet[] = [];
  const pinToNets = new Map<string, string[]>();
  const netNames = new Set<string>();

  for (const n of design.nets) {
    if (netNames.has(n.name)) {
      issues.push({
        code: "ERC016",
        severity: "error",
        title: "网络名重复",
        detail: `网络 ${n.name} 定义了多次，会被合并或覆盖`,
        anchor: { net: n.name },
        hint: "合并为一个网络，或重命名",
      });
    }
    netNames.add(n.name);

    const nodes: ResolvedNode[] = [];
    for (const node of n.nodes) {
      const comp = byRef.get(node.ref);
      if (!comp) {
        issues.push({
          code: "ERC003",
          severity: "error",
          title: "网络引用了不存在的位号",
          detail: `网络 ${n.name} 引用了 ${node.ref}，但该位号未定义`,
          anchor: { ref: node.ref, net: n.name },
          hint: "检查位号拼写，或先补上该元器件",
        });
        continue;
      }
      const pinDef = comp.part.pins.find((p) => p.num === node.pin);
      if (!pinDef) {
        const pinNums = comp.part.pins.map((p) => p.num);
        issues.push({
          code: "ERC004",
          severity: "error",
          title: "引脚号不存在",
          detail: `${comp.ref}(${comp.part.mpn}) 没有引脚 ${node.pin}，有效引脚：${pinNums.slice(0, 12).join(",")}${pinNums.length > 12 ? "…" : ""}`,
          anchor: { ref: comp.ref, pin: node.pin, net: n.name },
          hint: "按有效引脚号重新连接",
        });
        continue;
      }
      nodes.push({ ref: node.ref, pin: node.pin, comp });
      const k = `${node.ref}:${node.pin}`;
      const list = pinToNets.get(k) ?? [];
      list.push(n.name);
      pinToNets.set(k, list);
    }
    nets.push({ name: n.name, class: n.class, voltage: n.voltage, nodes });
  }

  const railVoltage = new Map<string, number>();
  for (const r of design.requirements.rails) railVoltage.set(r.name, r.voltage);

  return { design, components, byRef, nets, pinToNets, railVoltage, issues };
}

export function findNet(model: DesignModel, name: string): ResolvedNet | undefined {
  return model.nets.find((n) => n.name === name);
}

export function nodePinType(model: DesignModel, ref: string, pin: string) {
  return model.byRef.get(ref)?.part.pins.find((p) => p.num === pin)?.type;
}

export function netNamesOf(design: Design): IRNet[] {
  return design.nets;
}
