import type { Design, IRNet, NetClass } from "./ir/schema.js";
import { designSheets } from "./ir/schema.js";
import type { Issue } from "./ir/issues.js";
import { getPart, suggestParts, type PartDef } from "./library/parts.js";
import { getBinding, isValidCnum } from "./library/lcsc.js";
import { buildSymbol, type SymbolGeom } from "./library/symbols.js";

export interface ResolvedComponent {
  ref: string;
  part: PartDef;
  value: string;
  sheet: string;
  /** 所属板 id；单板设计固定为 "main" */
  board: string;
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
  /** 节点所在页（多页时用于按页裁切走线） */
  sheet: string;
}

export interface ResolvedNet {
  /** 全局唯一 key：全局网是 global:名称，页内网是 local:页:名称（多板还会带 board: 前缀） */
  id: string;
  /** 显示名，也就是网标文字 */
  name: string;
  class: NetClass;
  voltage?: number;
  /** 只在本页有效 */
  local: boolean;
  /** 所属板 id；不同板的同名网络互不合并 */
  board: string;
  /** 出现过的页 */
  sheets: string[];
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

/** 一页的模型切片：器件只保留本页，网络只保留本页节点 */
export interface SheetModel {
  id: string;
  board: string;
  name: string;
  title?: string;
  model: DesignModel;
}

export function resolveDesign(design: Design): DesignModel {
  const issues: Issue[] = [];
  const components: ResolvedComponent[] = [];
  const byRef = new Map<string, ResolvedComponent>();
  const sheets = designSheets(design);

  for (const sheet of sheets) {
    for (const c of sheet.components) {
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
          partId: c.part,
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
        sheet: sheet.id,
        board: sheet.board,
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
  }

  // 同名全局网络跨页合并；local:true 的网只在本页存在
  const nets: ResolvedNet[] = [];
  const netByKey = new Map<string, ResolvedNet>();
  const pinToNets = new Map<string, string[]>();

  for (const sheet of sheets) {
    for (const n of sheet.nets) {
      const isLocal = n.local === true;
      // 多板时同名网络不能跨板合并；单板保持原有 key，避免影响既有产物
      const scope = sheet.board === "main" ? "" : `board:${sheet.board}:`;
      const key = isLocal ? `${scope}local:${sheet.id}:${n.name}` : `${scope}global:${n.name}`;
      let rn = netByKey.get(key);

      if (!rn) {
        rn = {
          id: key,
          name: n.name,
          class: n.class,
          voltage: n.voltage,
          local: isLocal,
          board: sheet.board,
          sheets: [],
          nodes: [],
        };
        netByKey.set(key, rn);
        nets.push(rn);
      } else {
        if (rn.sheets.includes(sheet.id)) {
          issues.push({
            code: "ERC016",
            severity: "error",
            title: "网络名重复",
            detail: `页 ${sheet.id} 里网络 ${n.name} 定义了多次，会被合并或覆盖`,
            anchor: { net: n.name },
            hint: "合并为一个网络，或重命名",
          });
        }
        if (rn.class !== n.class) {
          issues.push({
            code: "ERC031",
            severity: "error",
            title: "跨页同名网络类别冲突",
            detail: `网络 ${n.name} 在 ${rn.sheets.join(" / ")} 与 ${sheet.id} 分别标成 ${rn.class} / ${n.class}`,
            anchor: { net: n.name },
            hint: "同名网络跨页会自动合并，类别必须一致；只在本页用的网络请加 \"local\": true",
          });
        } else if (
          rn.voltage !== undefined &&
          n.voltage !== undefined &&
          rn.voltage !== n.voltage
        ) {
          issues.push({
            code: "ERC031",
            severity: "error",
            title: "跨页同名网络电压冲突",
            detail: `网络 ${n.name} 在 ${rn.sheets.join(" / ")} 是 ${rn.voltage}V，在 ${sheet.id} 是 ${n.voltage}V`,
            anchor: { net: n.name },
            hint: "统一电压标注，或用 \"local\": true 拆成两个页内网络",
          });
        }
        if (rn.voltage === undefined) rn.voltage = n.voltage;
      }
      if (!rn.sheets.includes(sheet.id)) rn.sheets.push(sheet.id);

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
        if (comp.sheet !== sheet.id) {
          issues.push({
            code: "ERC032",
            severity: "error",
            title: "跨页引用了别页的器件",
            detail: `页 ${sheet.id} 的网络 ${n.name} 引用了页 ${comp.sheet} 的 ${node.ref}`,
            anchor: { ref: node.ref, net: n.name },
            hint: "把这条连接写在器件所在页，再用同名全局网络跨页连接",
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
        rn.nodes.push({ ref: node.ref, pin: node.pin, comp, sheet: sheet.id });
        const k = `${node.ref}:${node.pin}`;
        const list = pinToNets.get(k) ?? [];
        list.push(n.name);
        pinToNets.set(k, list);
      }
    }
  }

  const railVoltage = new Map<string, number>();
  for (const r of design.requirements.rails) railVoltage.set(r.name, r.voltage);

  return { design, components, byRef, nets, pinToNets, railVoltage, issues };
}

/** 把扁平模型按页切开，供布局 / 渲染 / 导出按页使用 */
export function buildSheetModels(model: DesignModel): SheetModel[] {
  return designSheets(model.design).map((view) => {
    const components = model.components.filter((c) => c.sheet === view.id);
    const nets = model.nets
      .filter((n) => n.sheets.includes(view.id))
      .map((n) => ({ ...n, nodes: n.nodes.filter((nd) => nd.sheet === view.id) }));
    return {
      id: view.id,
      board: view.board,
      name: view.name,
      title: view.title,
      model: {
        design: model.design,
        components,
        byRef: new Map(components.map((c) => [c.ref, c])),
        nets,
        pinToNets: model.pinToNets,
        railVoltage: model.railVoltage,
        issues: [],
      },
    };
  });
}

/** 单块板的模型切片：给按板拆分的 BOM / 网表 / 导出用 */
export function modelForBoard(model: DesignModel, board: string): DesignModel {
  const components = model.components.filter((c) => c.board === board);
  const refs = new Set(components.map((c) => c.ref));
  const nets = model.nets
    .filter((n) => n.board === board)
    .map((n) => ({ ...n, nodes: n.nodes.filter((nd) => refs.has(nd.ref)) }));
  const pinToNets = new Map<string, string[]>();
  for (const [key, list] of model.pinToNets) {
    if (refs.has(key.slice(0, key.indexOf(":")))) pinToNets.set(key, list);
  }
  return {
    design: model.design,
    components,
    byRef: new Map(components.map((c) => [c.ref, c])),
    nets,
    pinToNets,
    railVoltage: model.railVoltage,
    issues: model.issues,
  };
}

export function findNet(model: DesignModel, name: string): ResolvedNet | undefined {
  return model.nets.find((n) => n.name === name);
}

export function nodePinType(model: DesignModel, ref: string, pin: string) {
  return model.byRef.get(ref)?.part.pins.find((p) => p.num === pin)?.type;
}

export function netNamesOf(design: Design): IRNet[] {
  return designSheets(design).flatMap((s) => s.nets);
}
