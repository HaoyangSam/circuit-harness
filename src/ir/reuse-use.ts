import { z } from "zod";

/**
 * 复用块的「实例声明」与「展开记录」。
 *
 * 单独放一个文件保持 leaf（只依赖 zod）：
 * 块定义的 components / nets 复用 schema.ts 里的 ComponentSchema / NetSchema，
 * 而 schema.ts 又要在 normalizeDesign 里调用展开器，直接互相 import 会形成循环。
 */

export const ReuseBlockUseSchema = z.object({
  /** 实例名，用于报错定位与内部网络前缀；省略时自动生成，且必须唯一 */
  id: z.string().optional(),
  /** 块定义 id，见 reuseBlocks */
  block: z.string().min(1),
  /** 多页 / 多板必须指定目标页（页 id 跨板唯一） */
  sheet: z.string().optional(),
  /** 块内局部位号 -> 实例位号；省略的由程序按前缀自动分配 */
  refs: z.record(z.string()).optional(),
  /** 端口名 -> 实例所在页的外部网络名；省略时用端口名 */
  portNets: z.record(z.string()).optional(),
});
export type ReuseBlockUse = z.infer<typeof ReuseBlockUseSchema>;

/** 展开记录：检查端口是否真的连到实例外部时要用 */
export const ReuseLogSchema = z.object({
  /** 实例名（已解析） */
  id: z.string(),
  block: z.string(),
  sheet: z.string(),
  /** 块内局部位号 -> 实例位号 */
  refs: z.record(z.string()),
  /** 端口名 -> 外部网络名（只记录真正落地的端口） */
  ports: z.record(z.string()),
});
export type ReuseLog = z.infer<typeof ReuseLogSchema>;
