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

export const LayoutHintsSchema = z.object({
  flow: z.enum(["left_to_right", "top_to_bottom"]).default("left_to_right"),
  zones: z
    .array(z.object({ name: z.string(), refs: z.array(z.string()).default([]) }))
    .default([]),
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
});
export type Design = z.infer<typeof DesignSchema>;

/** 自动提供默认值的工厂，避免模型少写字段就报错 */
export function normalizeDesign(input: unknown): Design {
  return DesignSchema.parse(input);
}
