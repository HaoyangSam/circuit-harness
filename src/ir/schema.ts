import { z } from "zod";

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
  nodes: z.array(NetNodeSchema).default([]),
});
export type IRNet = z.infer<typeof NetSchema>;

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
  components: z.array(ComponentSchema).min(1),
  nets: z.array(NetSchema).default([]),
  blocks: z.array(BlockSchema).default([]),
  links: z.array(LinkSchema).default([]),
  layoutHints: LayoutHintsSchema.default({ flow: "left_to_right", zones: [] }),
}).superRefine((d, ctx) => {
  // 结构性防御：一个引脚只能属于一个网络。
  // 靠提示词约束模型并不可靠，这里直接拒绝，让它必须改。
  const owners = new Map<string, string[]>();
  for (const net of d.nets) {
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
      message: `引脚被重复连接到多个网络（每个引脚只能属于一个网络）：${dups
        .slice(0, 6)
        .map(([pin, nets]) => `${pin} 同时在 ${nets.join(" / ")}`)
        .join("；")}`,
    });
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
  return DesignSchema.parse(input);
}
