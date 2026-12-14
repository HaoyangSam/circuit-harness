import { z } from "zod";
import { TemplateUseSchema } from "./template-use.js";
import { BusSchema } from "./bus.js";
import { expandTemplates } from "../templates/expand.js";
import { expandBuses } from "../bus/expand.js";

/**
 * Design IR —— 整个 harness 的唯一真相源。
 * 大模型只允许产出这种结构，不允许产出坐标 / 图形 / 文件。
 */

export const PinTypeSchema = z.enum([
  "input",
  "output",
  "bidirectional",
  "passive",
  "power_in",
  "power_out",
  "open_collector",
  "unspecified",
  "no_connect",
]);
export type PinType = z.infer<typeof PinTypeSchema>;

export const NetClassSchema = z.enum(["power", "ground", "signal", "analog", "diff"]);
export type NetClass = z.infer<typeof NetClassSchema>;

export const RailsSchema = z.object({
  name: z.string(),
  voltage: z.number(),
  imax: z.number().optional(),
});

export const RequirementsSchema = z.object({
  title: z.string(),
  summary: z.string().default(""),
  vin: z.number().optional(),
  rails: z.array(RailsSchema).default([]),
  interfaces: z.array(z.string()).default([]),
  notes: z.array(z.string()).default([]),
});
export type Requirements = z.infer<typeof RequirementsSchema>;

export const ComponentSchema = z.object({
  /** 位号：U1 / R2 / C10 / J1 */
  ref: z.string().regex(/^[A-Z]{1,3}\d+$/, "位号必须形如 U1 / R2 / C10"),
  /** 器件库 id，必须命中本地库，防止模型幻觉料号 */
  part: z.string(),
  value: z.string().optional(),
  sheet: z.string().default("root"),
  /** 允许覆盖库里的封装 */
  footprint: z.string().optional(),
  note: z.string().optional(),
});
export type IRComponent = z.infer<typeof ComponentSchema>;

export const NetNodeSchema = z.object({
  ref: z.string(),
  pin: z.string(),
});
export type NetNode = z.infer<typeof NetNodeSchema>;

export const NetSchema = z.object({
  name: z.string().min(1),
  class: NetClassSchema.default("signal"),
  voltage: z.number().optional(),
  /**
   * true 表示这个网名只在本页内有效。
   * 默认 false：同名网络跨页合并，相当于全局网标（VCC/GND/SDA/SCL 这类）。
   */
  local: z.boolean().default(false),
  nodes: z.array(NetNodeSchema).default([]),
});
export type IRNet = z.infer<typeof NetSchema>;

/** 原理图分页。多页时顶层 components / nets 必须留空，内容放进各页。 */
export const SheetSchema = z.object({
  id: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_-]*$/, "页 id 需以字母开头，只能含字母、数字、_ 和 -"),
  name: z.string().min(1),
  /** 页面副标题，渲染在图框里；缺省用 requirements.title */
  title: z.string().optional(),
  components: z.array(ComponentSchema).default([]),
  nets: z.array(NetSchema).default([]),
});
export type IRSheet = z.infer<typeof SheetSchema>;

export const BlockKindSchema = z.enum([
  "power",
  "mcu",
  "interface",
  "sensor",
  "driver",
  "connector",
  "other",
]);

export const BlockSchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: BlockKindSchema.default("other"),
  refs: z.array(z.string()).default([]),
});
export type IRBlock = z.infer<typeof BlockSchema>;

export const LinkSchema = z.object({
  from: z.string(),
  to: z.string(),
  label: z.string().optional(),
  /** 双向 / 单向 */
  arrow: z.enum(["to", "both", "none"]).default("to"),
});
export type IRLink = z.infer<typeof LinkSchema>;

export const ConstraintSchema = z.discriminatedUnion("kind", [
  /** a 与 b 的包围盒间距不得超过 maxMm 毫米 */
  z.object({
    kind: z.literal("near"),
    a: z.string(),
    b: z.string(),
    maxMm: z.number().positive().default(5),
  }),
  /** 该器件必须贴到板边（连接器、按键常用） */
  z.object({ kind: z.literal("edge"), ref: z.string() }),
]);
export type LayoutConstraint = z.infer<typeof ConstraintSchema>;

export const LayoutHintsSchema = z.object({
  flow: z.enum(["left_to_right", "top_to_bottom"]).default("left_to_right"),
  zones: z
    .array(z.object({ name: z.string(), refs: z.array(z.string()).default([]) }))
    .default([]),
  constraints: z.array(ConstraintSchema).default([]),
});
export type LayoutHints = z.infer<typeof LayoutHintsSchema>;

export const DesignSchema = z.object({
  meta: z.object({
    name: z.string(),
    rev: z.number().int().default(1),
    targets: z.array(z.string()).default(["kicad", "lceda", "spice"]),
    /** 导出的 KiCad 原理图格式版本：6/7/8/9，默认 8。部分导入器只认特定版本 */
    kicadVersion: z.number().int().min(6).max(9).default(8),
  }),
  requirements: RequirementsSchema,
  /** 参数化子电路：normalizeDesign 会把每条声明展开成下面的 components / nets */
  templates: z.array(TemplateUseSchema).default([]),
  /** 总线对象：I2C / SPI / UART。声明式保留在 IR 里，展开时只补 I2C 上拉 */
  buses: z.array(BusSchema).default([]),
  components: z.array(ComponentSchema).default([]),
  nets: z.array(NetSchema).default([]),
  /** 多页原理图；为空时用顶层 components / nets 视为单页 */
  sheets: z.array(SheetSchema).default([]),
  blocks: z.array(BlockSchema).default([]),
  links: z.array(LinkSchema).default([]),
  layoutHints: LayoutHintsSchema.default({ flow: "left_to_right", zones: [] }),
}).superRefine((d, ctx) => {
  if (d.sheets.length && (d.components.length || d.nets.length)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["sheets"],
      message: "用了 sheets 分页后，顶层 components / nets 必须留空（把内容放进对应页）",
    });
  }

  const containers = d.sheets.length
    ? d.sheets.map((s) => ({ label: `页 ${s.id}`, components: s.components, nets: s.nets }))
    : [{ label: "根页", components: d.components, nets: d.nets }];

  const total = containers.reduce((n, c) => n + c.components.length, 0);
  if (total === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["components"],
      message: "至少需要一个元器件",
    });
  }

  const seenIds = new Set<string>();
  for (const s of d.sheets) {
    if (seenIds.has(s.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sheets"],
        message: `页 id 重复：${s.id}`,
      });
    }
    seenIds.add(s.id);
  }

  // 位号跨页也必须全局唯一，否则网表 / 封装会撞车
  const refSheet = new Map<string, string>();
  for (const c of containers) {
    for (const comp of c.components) {
      const prev = refSheet.get(comp.ref);
      if (prev) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["components"],
          message: `位号 ${comp.ref} 在 ${prev} 和 ${c.label} 重复定义`,
        });
      } else {
        refSheet.set(comp.ref, c.label);
      }
    }
  }

  // 结构性防御：同一页内一个引脚只能属于一个网络。
  // 靠提示词约束模型并不可靠，这里直接拒绝，让它必须改。
  for (const c of containers) {
    const owners = new Map<string, string[]>();
    for (const net of c.nets) {
      for (const node of net.nodes) {
        const key = `${node.ref}.${node.pin}`;
        const list = owners.get(key) ?? [];
        list.push(net.name);
        owners.set(key, list);
      }
    }
    const dups = [...owners.entries()].filter(([, nets]) => nets.length > 1);
    if (dups.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["nets"],
        message: `${c.label}里引脚被重复连接到多个网络（每个引脚只能属于一个网络）：${dups
          .slice(0, 6)
          .map(([pin, nets]) => `${pin} 同时在 ${nets.join(" / ")}`)
          .join("；")}`,
      });
    }
  }
});
export type Design = z.infer<typeof DesignSchema>;

/** 自动提供默认值的工厂，避免模型少写字段就报错 */
/** 把 zod 的报错压成模型和人都能读的短句，避免回灌时塞一大坨 JSON */
export function describeParseError(e: unknown): string {
  if (e && typeof e === "object" && "issues" in e) {
    const issues = (e as { issues: Array<{ path: Array<string | number>; message: string }> }).issues ?? [];
    return issues.map((i) => `${i.path.join(".") || "(根)"}: ${i.message}`).join("\n");
  }
  return e instanceof Error ? e.message : String(e);
}

export function normalizeDesign(input: unknown): Design {
  // 先展开模板（模板会生成 SDA/SCL 等网络），再处理总线（补上拉要看到这些网络）
  return DesignSchema.parse(expandBuses(expandTemplates(input)));
}

/** 展开后的单页视图：单页设计把顶层内容包成默认页 */
export interface DesignSheetView {
  id: string;
  name: string;
  title?: string;
  components: IRComponent[];
  nets: IRNet[];
}

/** 统一读取页结构：多页用 sheets；单页把顶层 components / nets 视为第 1 页 */
export function designSheets(design: Design): DesignSheetView[] {
  if (design.sheets.length) {
    return design.sheets.map((s) => ({
      id: s.id,
      name: s.name,
      title: s.title,
      components: s.components,
      nets: s.nets,
    }));
  }
  return [
    {
      id: "root",
      name: "Main",
      title: design.requirements.title,
      components: design.components,
      nets: design.nets,
    },
  ];
}

export function isMultiSheet(design: Design): boolean {
  return design.sheets.length > 1;
}
