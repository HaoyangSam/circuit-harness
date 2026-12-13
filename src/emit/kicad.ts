import { randomUUID } from "node:crypto";
import type { DesignModel } from "../model.js";
import type { SchematicLayout } from "../layout/schematic.js";
import { STUB } from "../layout/schematic.js";
import { PIN_LEN } from "../library/symbols.js";

/** 1 个布局像素 = 0.0635mm，正好让 20px 网格 = 1.27mm（50mil），贴合 KiCad 栅格 */
export const MM_PER_PX = 0.0635;

const mm = (v: number) => Number((v * MM_PER_PX).toFixed(3));
const uid = () => randomUUID();

function effects(size = 1.27, extra = "") {
  return `(effects (font (size ${size} ${size}))${extra})`;
}

function pinAngle(side: string): number {
  if (side === "left") return 0;
  if (side === "right") return 180;
  if (side === "top") return 270;
  return 90;
}

/** 同一个器件可能有横放/竖放两种符号，分别建库条目，避免实例与引脚几何错位 */
function libKey(lc: { comp: DesignModel["components"][number]; geom: { w: number; h: number } }): string {
  const vertical = lc.geom.h > lc.geom.w && lc.comp.part.pins.length === 2;
  return vertical ? `${lc.comp.part.id}_V` : lc.comp.part.id;
}

function libSymbol(layout: SchematicLayout, prefix = "harness:"): string {
  const seen = new Set<string>();
  const out: string[] = [];

  for (const lc of layout.components) {
    const key = libKey(lc);
    if (seen.has(key)) continue;
    seen.add(key);

    const g = lc.geom;
    const name = `${prefix}${key}`;
    const w = mm(g.w);
    const h = mm(g.h);
    const refPrefix = /^([A-Z]{1,3})/.exec(lc.ref)?.[1] ?? "U";

    const pins = g.pins
      .map((p) => {
        const px = mm(p.x);
        // 库坐标 Y 轴向上，因此取负
        const py = -mm(p.y);
        const type =
          p.type === "power_in"
            ? "power_in"
            : p.type === "power_out"
              ? "power_out"
              : p.type === "input"
                ? "input"
                : p.type === "output"
                  ? "output"
                  : p.type === "bidirectional"
                    ? "bidirectional"
                    : "passive";
        return `      (pin ${type} line (at ${px} ${py} ${pinAngle(p.side)}) (length ${mm(PIN_LEN)}) (name "${p.name}" ${effects(1.0)}) (number "${p.num}" ${effects(1.0)}))`;
      })
      .join("\n");

    out.push(`    (symbol "${name}" (pin_names (offset 0.762)) (in_bom yes) (on_board yes)
      (property "Reference" "${refPrefix}" (at 0 ${h / 2 + 2} 0) ${effects()})
      (property "Value" "${lc.comp.part.mpn}" (at 0 ${-h / 2 - 2} 0) ${effects()})
      (property "Footprint" "${lc.comp.footprint}" (at 0 0 0) ${effects(1.27, " hide")})
      (property "Datasheet" "~" (at 0 0 0) ${effects(1.27, " hide")})
      (symbol "${key}_0_1"
        (rectangle (start ${-w / 2} ${-h / 2}) (end ${w / 2} ${h / 2}) (stroke (width 0.254) (type default)) (fill (type background)))
      )
      (symbol "${key}_1_1"
${pins}
      )
    )`);
  }
  return out.join("\n");
}

const PWR_FLAG_LIB = `    (symbol "harness:PWR_FLAG" (power) (pin_numbers hide) (pin_names (offset 0) hide) (in_bom no) (on_board no)
      (property "Reference" "#FLG" (at 0 1.905 0) ${effects(1.27, " hide")})
      (property "Value" "PWR_FLAG" (at 0 3.81 0) ${effects(1.27, " hide")})
      (property "Footprint" "" (at 0 0 0) ${effects(1.27, " hide")})
      (property "Datasheet" "~" (at 0 0 0) ${effects(1.27, " hide")})
      (symbol "PWR_FLAG_0_1"
        (polyline (pts (xy 0 0) (xy 0 1.27) (xy -1.016 1.905) (xy 0 2.54) (xy 1.016 1.905) (xy 0 1.27)) (stroke (width 0) (type default)) (fill (type none)))
      )
      (symbol "PWR_FLAG_1_1"
        (pin power_out line (at 0 0 90) (length 0) (name "pwr" ${effects(1.27)}) (number "1" ${effects(1.27)}))
      )
    )`;

/** KiCad 各版本的文件格式版本号，可在 design.meta.kicadVersion 里切换 */
const KICAD_FORMAT: Record<number, string> = {
  6: "20211123",
  7: "20230121",
  8: "20231120",
  9: "20250114",
};

/**
 * 生成 KiCad 原理图。
 * 连通性策略：每个网络节点都在引脚端点放一个同名 label，
 * 即使走线被用户手动调整，网络关系也不会丢。
 */
export function emitKiCadSch(model: DesignModel, layout: SchematicLayout): string {
  const rootUuid = uid();
  const refX = (ref: string) => layout.components.find((c) => c.ref === ref)!;

  // 布局里的导线从「引脚外挪 STUB 的桩点」起画，导出时必须接回真实引脚，
  // 否则 KiCad 会判定 wire_dangling。
  const stubToPin = new Map<string, { x: number; y: number }>();
  for (const p of layout.pinPts.values()) {
    stubToPin.set(`${Math.round(p.x + p.dx * STUB)}:${Math.round(p.y + p.dy * STUB)}`, {
      x: p.x,
      y: p.y,
    });
  }
  const snapEnd = (pt: { x: number; y: number }) =>
    stubToPin.get(`${Math.round(pt.x)}:${Math.round(pt.y)}`) ?? pt;

  const wires = layout.wires
    .flatMap((w) => {
      const pts = [...w.points];
      if (pts.length >= 2) {
        pts[0] = snapEnd(pts[0]);
        pts[pts.length - 1] = snapEnd(pts[pts.length - 1]);
      }
      return pts.slice(0, -1).map((p, i) => {
        const q = pts[i + 1];
        return `  (wire (pts (xy ${mm(p.x)} ${mm(p.y)}) (xy ${mm(q.x)} ${mm(q.y)})) (stroke (width 0) (type default)) (uuid "${uid()}"))`;
      });
    })
    .join("\n");

  const junctionBlocks = layout.junctions
    .map(
      (j) =>
        `  (junction (at ${mm(j.x)} ${mm(j.y)}) (diameter 0) (color 0 0 0 0) (uuid "${uid()}"))`,
    )
    .join("\n");

  const symbols = layout.components
    .map((lc) => {
      const at = `(at ${mm(lc.x)} ${mm(lc.y)} 0)`;
      return `  (symbol (lib_id "harness:${libKey(lc)}") ${at} (unit 1)
    (in_bom yes) (on_board yes) (dnp no) (uuid "${uid()}")
    (property "Reference" "${lc.ref}" (at ${mm(lc.x)} ${mm(lc.y - lc.h / 2 - 10)} 0) ${effects()})
    (property "Value" "${lc.comp.value || lc.comp.part.mpn}" (at ${mm(lc.x)} ${mm(lc.y + lc.h / 2 + 8)} 0) ${effects(1.0)})
    (property "Footprint" "${lc.comp.footprint}" (at ${mm(lc.x)} ${mm(lc.y)} 0) ${effects(1.27, " hide")})
    (property "Datasheet" "~" (at ${mm(lc.x)} ${mm(lc.y)} 0) ${effects(1.27, " hide")})
    (property "LCSC" "${lc.comp.lcsc ?? ""}" (at ${mm(lc.x)} ${mm(lc.y)} 0) ${effects(1.27, " hide")})
    (property "MPN" "${lc.comp.part.mpn}" (at ${mm(lc.x)} ${mm(lc.y)} 0) ${effects(1.27, " hide")})
    (instances (project "circuit-harness" (path "/${rootUuid}" (reference "${lc.ref}") (unit 1))))
  )`;
    })
    .join("\n");

  // 每个引脚端点放网络标签，保证网表正确
  const labels: string[] = [];
  const labelSeen = new Set<string>();
  for (const net of model.nets) {
    for (const node of net.nodes) {
      const lc = refX(node.ref);
      const pin = lc.geom.pins.find((p) => p.num === node.pin);
      if (!pin) continue;
      const x = mm(lc.x + pin.x);
      const y = mm(lc.y + pin.y);
      const key = `${net.name}@${x},${y}`;
      if (labelSeen.has(key)) continue;
      labelSeen.add(key);
      labels.push(
        `  (label "${net.name}" (at ${x} ${y} 0) ${effects(1.0, " (justify left bottom)")} (uuid "${uid()}"))`,
      );
    }
  }

  // 未被使用的引脚打 no_connect，避免官方 ERC 报「引脚未连接」
  const noConnects = layout.components
    .flatMap((lc) =>
      lc.geom.pins
        .filter((p) => !model.pinToNets.has(`${lc.ref}:${p.num}`))
        .map(
          (p) =>
            `  (no_connect (at ${mm(lc.x + p.x)} ${mm(lc.y + p.y)}) (uuid "${uid()}"))`,
        ),
    )
    .join("\n");

  // 电源网络如果没有 power_out 引脚驱动，就补一个 PWR_FLAG，否则 ERC 会报 power_pin_not_driven
  const driven = new Set(
    model.nets
      .filter((n) =>
        n.nodes.some(
          (nd) => nd.comp.part.pins.find((p) => p.num === nd.pin)?.type === "power_out",
        ),
      )
      .map((n) => n.name),
  );
  const needFlag = model.nets.filter(
    (n) => (n.class === "power" || n.class === "ground") && n.nodes.length > 0 && !driven.has(n.name),
  );
  const flagBlocks = needFlag
    .map((n, i) => {
      // 位置吸附到 1.27mm 栅格
      const fx = Number((1.27 * 4).toFixed(3));
      const fy = Number((1.27 * (11 + i * 8)).toFixed(3));
      const ref = `#FLG0${i + 1}`;
      return `  (symbol (lib_id "harness:PWR_FLAG") (at ${fx} ${fy} 0) (unit 1)
    (in_bom no) (on_board no) (dnp no) (uuid "${uid()}")
    (property "Reference" "${ref}" (at ${fx} ${fy - 2} 0) ${effects(1.27, " hide")})
    (property "Value" "PWR_FLAG" (at ${fx} ${fy - 4} 0) ${effects(1.27, " hide")})
    (instances (project "circuit-harness" (path "/${rootUuid}" (reference "${ref}") (unit 1))))
  )
  (label "${n.name}" (at ${fx} ${fy} 0) ${effects(1.0, " (justify left bottom)")} (uuid "${uid()}"))`;
    })
    .join("\n");

  const paper =
    layout.width * MM_PER_PX > 400 ? "A3" : layout.width * MM_PER_PX > 280 ? "A4" : "A4";

  const ver = model.design.meta.kicadVersion ?? 8;
  return `(kicad_sch (version ${KICAD_FORMAT[ver] ?? KICAD_FORMAT[8]}) (generator "eeschema") (generator_version "${ver}.0")
  (uuid "${rootUuid}")
  (paper "${paper}")
  (title_block
    (title "${model.design.meta.name.replace(/"/g, "'")}")
    (date "${new Date().toISOString().slice(0, 10)}")
    (rev "${model.design.meta.rev}")
    (comment 1 "${model.design.requirements.title.replace(/"/g, "'")}")
    (comment 2 "Generated by circuit-harness")
  )
  (lib_symbols
${libSymbol(layout)}
${PWR_FLAG_LIB}
  )
${junctionBlocks}
${wires}
${labels.join("\n")}
${noConnects}
${flagBlocks}
${symbols}
  (sheet_instances
    (path "/" (page "1"))
  )
)
`;
}

/** 独立符号库文件 + 工程库表，避免 KiCad ERC 报「未配置符号库」 */
export function emitKiCadSymLib(layout: SchematicLayout): string {
  return `(kicad_symbol_lib (version 20231120) (generator "circuit-harness")
${libSymbol(layout, "")}
  (symbol "PWR_FLAG" (power) (pin_numbers hide) (pin_names (offset 0) hide) (in_bom no) (on_board no)
    (property "Reference" "#FLG" (at 0 1.905 0) ${effects(1.27, " hide")})
    (property "Value" "PWR_FLAG" (at 0 3.81 0) ${effects(1.27)})
    (property "Footprint" "" (at 0 0 0) ${effects(1.27, " hide")})
    (property "Datasheet" "~" (at 0 0 0) ${effects(1.27, " hide")})
    (symbol "PWR_FLAG_0_1"
      (polyline (pts (xy 0 0) (xy 0 1.27) (xy -1.016 1.905) (xy 0 2.54) (xy 1.016 1.905) (xy 0 1.27)) (stroke (width 0) (type default)) (fill (type none)))
    )
    (symbol "PWR_FLAG_1_1"
      (pin power_out line (at 0 0 90) (length 0) (name "pwr" ${effects(1.27)}) (number "1" ${effects(1.27)}))
    )
  )
)
`;
}

export const SYM_LIB_TABLE = `(sym_lib_table
  (lib (name "harness")(type "KiCad")(uri "\${KIPRJMOD}/harness.kicad_sym")(options "")(descr "circuit-harness 生成"))
)
`;

/** KiCad 通用网表，可被多数 EDA / 校验脚本读取 */
export function emitKiCadNetlist(model: DesignModel): string {
  const comps = model.components
    .map(
      (c) =>
        `    (comp (ref "${c.ref}") (value "${c.value || c.part.mpn}") (footprint "${c.footprint}")
      (libsource (lib "harness") (part "${c.part.id}")) (property "MPN" "${c.part.mpn}"))`,
    )
    .join("\n");

  const nets = model.nets
    .filter((n) => n.nodes.length > 0)
    .map(
      (n, i) =>
        `    (net (code "${i + 1}") (name "${n.name}")${n.voltage !== undefined ? ` (class "${n.class}")` : ""}\n${n.nodes
          .map((nd) => `      (node (ref "${nd.ref}") (pin "${nd.pin}"))`)
          .join("\n")}\n    )`,
    )
    .join("\n");

  return `(export (version "E")
  (design
    (source "${model.design.meta.name}")
    (date "${new Date().toISOString()}")
    (tool "circuit-harness 0.1")
  )
  (components
${comps}
  )
  (nets
${nets}
  )
)
`;
}
