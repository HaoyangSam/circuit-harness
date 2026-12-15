import { z } from "zod";
import { TemplateUseSchema } from "./template-use.js";
import { BusSchema } from "./bus.js";
import { ReuseBlockUseSchema, ReuseLogSchema } from "./reuse-use.js";
import { expandTemplates } from "../templates/expand.js";
import { expandBuses } from "../bus/expand.js";
import { expandReuse } from "../reuse/expand.js";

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

/**
 * 多板：每块板有自己的原理图页与板级语义。
 *
 * 与多页的关键差别：不同板上的同名网络不会自动合并（各是一块独立 PCB），
 * 板间连接只能通过 boardLinks 显式声明。
 */
export const BoardSchema = z.object({
  id: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_-]*$/, "板 id 需以字母开头，只能含字母、数字、_ 和 -"),
  name: z.string().min(1),
  title: z.string().optional(),
  /** 板框尺寸 mm，仅作导出/布局提示 */
  sizeMm: z
    .object({ width: z.number().positive(), height: z.number().positive() })
    .optional(),
  /** 该板的原理图页，至少一页 */
  sheets: z.array(SheetSchema).min(1, "每块板至少需要一页原理图"),
});
export type IRBoard = z.infer<typeof BoardSchema>;

/** 板间连接：两块板的连接器配对，以及经它们互连的网络名 */
export const BoardLinkSchema = z.object({
  from: z.object({ board: z.string().min(1), ref: z.string().min(1) }),
  to: z.object({ board: z.string().min(1), ref: z.string().min(1) }),
  /** 通过这对连接器互连的同名网络；同名网络跨板不会自动合并，必须在这里声明 */
  nets: z.array(z.string()).default([]),
});
export type BoardLink = z.infer<typeof BoardLinkSchema>;

/** 复用块的端口：把块内网络暴露成实例所在页的外部网络 */
export const ReuseBlockPortSchema = z.object({
  name: z.string().min(1),
  /** 块内部网络名（必须是块 nets 里的一个） */
  net: z.string().min(1),
  dir: z.enum(["in", "out", "bidir"]).default("bidir"),
});
export type ReuseBlockPort = z.infer<typeof ReuseBlockPortSchema>;

/** 复用块定义：一段可被多处实例化的子电路，位号与网名在实例化时自动展开 */
export const ReuseBlockSchema = z.object({
  id: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_-]*$/, "复用块 id 需以字母开头，只能含字母、数字、_ 和 -"),
  name: z.string().min(1),
  title: z.string().optional(),
  ports: z.array(ReuseBlockPortSchema).default([]),
  /** 块内位号（局部），实例化时统一换成设计里的唯一位号 */
  components: z.array(ComponentSchema).default([]),
  /** 块内网络；非端口网络在实例化时加实例前缀并设成 local */
  nets: z.array(NetSchema).default([]),
});
export type ReuseBlock = z.infer<typeof ReuseBlockSchema>;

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
    /**
     * 只按这个网络上的焊盘量距离。关键信号（晶振、复位、去耦、USB）
     * 必须“贴到具体焊盘”而不是“贴着器件外框”——10mm 见方的 QFP 贴着
     * 外框放，走线照样能拉到 17mm。
     */
    net: z.string().optional(),
    /** 同上，多个网络任一共用即可（晶振的 IN/OUT 是一对） */
    nets: z.array(z.string()).optional(),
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

/**
 * Design IR 的当前版本号。
 *
 * 改 IR 结构（加必填字段、改字段含义、换单位）就必须 +1，
 * 同时在 DESIGN_MIGRATIONS 里补一条 `v → v+1` 的迁移函数。
 * 只加可选字段且旧文件语义不变时不算破坏性变更，可以不 +1。
 *
 * 为什么必须有这个号：Design IR 是唯一真相源，网表、原理图、.epro2、BOM
 * 全都从它派生。没有版本号，几个月后打不开旧设计，也没法判断
 * 「是文件坏了还是我改了结构」。
 */
export const DESIGN_SCHEMA_VERSION = 1;

export const DesignSchema = z.object({
  meta: z.object({
    name: z.string(),
    rev: z.number().int().default(1),
    /** Design IR 结构版本；由 migrateDesign 负责迁移与回填，不要手改 */
    schemaVersion: z.number().int().min(1).default(DESIGN_SCHEMA_VERSION),
    targets: z.array(z.string()).default(["kicad", "lceda", "spice"]),
    /** 导出的 KiCad 原理图格式版本：6/7/8/9，默认 8。部分导入器只认特定版本 */
    kicadVersion: z.number().int().min(6).max(9).default(8),
  }),
  requirements: RequirementsSchema,
  /** 参数化子电路：normalizeDesign 会把每条声明展开成下面的 components / nets */
  templates: z.array(TemplateUseSchema).default([]),
  /** 复用块定义与实例：实例展开后会清空，展开记录留在 reuseLog */
  reuseBlocks: z.array(ReuseBlockSchema).default([]),
  reuseInstances: z.array(ReuseBlockUseSchema).default([]),
  reuseLog: z.array(ReuseLogSchema).default([]),
  /** 总线对象：I2C / SPI / UART。声明式保留在 IR 里，展开时只补 I2C 上拉 */
  buses: z.array(BusSchema).default([]),
  components: z.array(ComponentSchema).default([]),
  nets: z.array(NetSchema).default([]),
  /** 多页原理图；为空时用顶层 components / nets 视为单页 */
  sheets: z.array(SheetSchema).default([]),
  /** 多板：每块板自带 sheets；与顶层 components / nets / sheets 互斥 */
  boards: z.array(BoardSchema).default([]),
  /** 板间连接器配对与互连网络 */
  boardLinks: z.array(BoardLinkSchema).default([]),
  blocks: z.array(BlockSchema).default([]),
  links: z.array(LinkSchema).default([]),
  layoutHints: LayoutHintsSchema.default({ flow: "left_to_right", zones: [] }),
}).superRefine((d, ctx) => {
  const multiBoard = d.boards.length > 0;

  if (multiBoard && (d.sheets.length || d.components.length || d.nets.length)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["boards"],
      message: "用了 boards 多板后，顶层 components / nets / sheets 必须留空（内容放进各板的 sheets）",
    });
  }
  if (!multiBoard && d.sheets.length && (d.components.length || d.nets.length)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["sheets"],
      message: "用了 sheets 分页后，顶层 components / nets 必须留空（把内容放进对应页）",
    });
  }

  const containers = multiBoard
    ? d.boards.flatMap((b) =>
        b.sheets.map((s) => ({
          label: `板 ${b.id} / 页 ${s.id}`,
          id: s.id,
          components: s.components,
          nets: s.nets,
        })),
      )
    : d.sheets.length
      ? d.sheets.map((s) => ({ label: `页 ${s.id}`, id: s.id, components: s.components, nets: s.nets }))
      : [{ label: "根页", id: "root", components: d.components, nets: d.nets }];

  const total = containers.reduce((n, c) => n + c.components.length, 0);
  if (total === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: multiBoard ? ["boards"] : ["components"],
      message: "至少需要一个元器件",
    });
  }

  // 板 id 必须唯一
  const boardIds = new Set<string>();
  for (const b of d.boards) {
    if (boardIds.has(b.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["boards"],
        message: `板 id 重复：${b.id}`,
      });
    }
    boardIds.add(b.id);
  }

  // 页 id 在整个设计里唯一（多板时跨板也不能重名，否则导出文件会互相覆盖）
  const seenIds = new Set<string>();
  for (const c of containers) {
    if (seenIds.has(c.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: multiBoard ? ["boards"] : ["sheets"],
        message: `页 id 重复：${c.id}（多板时跨板也不能重名）`,
      });
    }
    seenIds.add(c.id);
  }

  // 板间连接必须指向真实存在的板
  for (const link of d.boardLinks) {
    for (const side of ["from", "to"] as const) {
      const end = link[side];
      if (!boardIds.has(end.board)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["boardLinks"],
          message: `boardLinks 引用了不存在的板 ${end.board}（可用：${[...boardIds].join(" / ") || "无"}）`,
        });
      }
    }
    if (link.from.board === link.to.board) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["boardLinks"],
        message: `boardLinks 的 from 和 to 都在板 ${link.from.board}，板内连接请直接用网络名`,
      });
    }
  }

  // 复用块定义：id / 局部位号 / 端口名唯一，端口必须指向块内真实网络
  const blockIds = new Set<string>();
  for (const block of d.reuseBlocks) {
    if (blockIds.has(block.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["reuseBlocks"],
        message: `复用块 id 重复：${block.id}`,
      });
    }
    blockIds.add(block.id);

    const localRefs = new Set<string>();
    for (const comp of block.components) {
      if (localRefs.has(comp.ref)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["reuseBlocks"],
          message: `复用块 ${block.id} 里局部位号重复：${comp.ref}`,
        });
      }
      localRefs.add(comp.ref);
    }

    const portNames = new Set<string>();
    for (const port of block.ports) {
      if (portNames.has(port.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["reuseBlocks"],
          message: `复用块 ${block.id} 里端口名重复：${port.name}`,
        });
      }
      portNames.add(port.name);
      if (!block.nets.some((n) => n.name === port.net)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["reuseBlocks"],
          message: `复用块 ${block.id} 的端口 ${port.name} 指向不存在的块内网络 ${port.net}`,
        });
      }
    }

    for (const net of block.nets) {
      const keys = new Set<string>();
      for (const node of net.nodes) {
        const key = `${node.ref}.${node.pin}`;
        if (keys.has(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["reuseBlocks"],
            message: `复用块 ${block.id} 的网络 ${net.name} 里引脚 ${key} 重复`,
          });
        }
        keys.add(key);
      }
    }
  }

  // 位号跨页 / 跨板也必须全局唯一，否则网表 / 封装会撞车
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

/**
 * 逐版本迁移函数：`DESIGN_MIGRATIONS[n]` 负责把 v(n) 的原始对象改写成 v(n+1)。
 * 只动传入的对象，不要返回新对象。
 */
const DESIGN_MIGRATIONS: Record<number, (d: Record<string, unknown>) => void> = {
  // 示例（等真的升到 v2 时照这个写）：
  // 1: (d) => { d.newField = []; },
};

/**
 * 把外部读进来的原始 IR 迁移到当前版本。
 *
 * - 版本比程序新 → 直接报错，不猜字段含义（用旧代码硬读新文件最容易静默出错）；
 * - 版本比程序旧 → 逐级迁移；
 * - 没写版本 → 按 v1 处理（历史文件都是 v1）。
 */
export function migrateDesign(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const obj = input as Record<string, unknown>;
  const meta = (obj.meta && typeof obj.meta === "object" ? obj.meta : {}) as Record<string, unknown>;

  let version = Number(meta.schemaVersion ?? 1);
  if (!Number.isFinite(version) || version < 1) version = 1;

  if (version > DESIGN_SCHEMA_VERSION) {
    throw new Error(
      `这份设计的 schemaVersion=${version}，比本程序支持的 ${DESIGN_SCHEMA_VERSION} 新。` +
        `请升级 circuit-harness 再打开——旧版本按老字段硬读，可能静默改坏设计。`,
    );
  }

  while (version < DESIGN_SCHEMA_VERSION) {
    const step = DESIGN_MIGRATIONS[version];
    if (!step) throw new Error(`缺少 v${version} → v${version + 1} 的迁移函数`);
    step(obj);
    version += 1;
  }

  obj.meta = { ...meta, schemaVersion: DESIGN_SCHEMA_VERSION };
  return obj;
}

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
  // 顺序：先按 schemaVersion 迁移旧文件 → 模板生成基础网络 → 复用块实例化
  // （要看到已有位号才能分配新位号）→ 总线补上拉
  const migrated = migrateDesign(input);
  return DesignSchema.parse(expandBuses(expandReuse(expandTemplates(migrated))));
}

/** 展开后的单页视图：单页设计把顶层内容包成默认页 */
export interface DesignSheetView {
  id: string;
  /** 所属板 id；单板设计固定为 "main" */
  board: string;
  name: string;
  title?: string;
  components: IRComponent[];
  nets: IRNet[];
}

/** 统一读取页结构：多板取各板的 sheets；多页用 sheets；单页把顶层 components / nets 视为第 1 页 */
export function designSheets(design: Design): DesignSheetView[] {
  if (design.boards.length) {
    return design.boards.flatMap((b) =>
      b.sheets.map((s) => ({
        id: s.id,
        board: b.id,
        name: s.name,
        title: s.title ?? b.title,
        components: s.components,
        nets: s.nets,
      })),
    );
  }
  if (design.sheets.length) {
    return design.sheets.map((s) => ({
      id: s.id,
      board: "main",
      name: s.name,
      title: s.title,
      components: s.components,
      nets: s.nets,
    }));
  }
  return [
    {
      id: "root",
      board: "main",
      name: "Main",
      title: design.requirements.title,
      components: design.components,
      nets: design.nets,
    },
  ];
}

/** 页 id -> 板 id；找不到返回 undefined */
export function boardOfSheet(design: Design, sheetId: string): string | undefined {
  const view = designSheets(design).find((s) => s.id === sheetId);
  return view?.board;
}

export function isMultiSheet(design: Design): boolean {
  return designSheets(design).length > 1;
}
