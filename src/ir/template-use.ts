import { z } from "zod";

/**
 * 参数化子电路的声明。它是 IR 的「预处理器指令」：
 * normalizeDesign 会把每条声明展开成普通的 components / nets，之后所有流程都不再区分手写与模板。
 *
 * 单独放一个文件，避免 schema.ts 与 templates/ 互相 import 形成循环。
 */
export const TemplateUseSchema = z.object({
  /** 仅用于报错定位，可省略 */
  id: z.string().optional(),
  /** 模板 id，见 templateIds() */
  template: z.string().min(1),
  /** 多页设计里必须指定目标页；单页设计可省略 */
  sheet: z.string().optional(),
  /** 角色 -> 位号。省略的角色由程序按前缀自动分配 */
  refs: z.record(z.string()).optional(),
  /** 模板选项，见 templateCatalog() */
  options: z.record(z.unknown()).optional(),
});
export type TemplateUse = z.infer<typeof TemplateUseSchema>;
