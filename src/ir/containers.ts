/**
 * 展开阶段（templates / buses）共用的结构工具：
 * 定位组件容器（单页在顶层，多页在 sheets[]）与位号分配。
 * 单独成文件，避免两个展开器各写一份，也避免 schema 与展开器循环 import。
 */

export interface RawContainer {
  id: string;
  /** 所属板 id；单板设计固定为 "main" */
  board: string;
  components: Record<string, unknown>[];
  nets: Record<string, unknown>[];
}

export function ensureArray(obj: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const value = obj[key];
  if (Array.isArray(value)) return value as Record<string, unknown>[];
  if (value === undefined || value === null) {
    obj[key] = [];
    return obj[key] as Record<string, unknown>[];
  }
  // 类型不对就原样留给 zod 去报错
  return value as Record<string, unknown>[];
}

/** 单页设计落到顶层的 components / nets，多页设计落到各自的 sheet（多板则落到各板的页） */
export function rawContainers(raw: Record<string, unknown>): {
  containers: RawContainer[];
  multi: boolean;
  boards: boolean;
} {
  const boardList = Array.isArray(raw.boards) ? (raw.boards as Record<string, unknown>[]) : [];
  if (boardList.length) {
    const containers: RawContainer[] = [];
    for (const b of boardList) {
      const sheets = Array.isArray(b.sheets) ? (b.sheets as Record<string, unknown>[]) : [];
      for (const s of sheets) {
        containers.push({
          id: String(s.id ?? ""),
          board: String(b.id ?? ""),
          components: ensureArray(s, "components"),
          nets: ensureArray(s, "nets"),
        });
      }
    }
    return { containers, multi: true, boards: true };
  }

  const sheetList = Array.isArray(raw.sheets) ? (raw.sheets as Record<string, unknown>[]) : [];
  const multi = sheetList.length > 0;
  const containers: RawContainer[] = multi
    ? sheetList.map((s) => ({
        id: String(s.id ?? ""),
        board: "main",
        components: ensureArray(s, "components"),
        nets: ensureArray(s, "nets"),
      }))
    : [
        {
          id: "root",
          board: "main",
          components: ensureArray(raw, "components"),
          nets: ensureArray(raw, "nets"),
        },
      ];
  return { containers, multi, boards: false };
}

/** 位号分配：先扫已用最大值，再往后加，保证全设计唯一 */
export function makeRefAllocator(containers: RawContainer[]): {
  alloc: (prefix: string) => string;
  /** 已被占用的位号，供显式写死位号时查重 */
  used: Set<string>;
} {
  const counters = new Map<string, number>();
  const used = new Set<string>();
  for (const c of containers) {
    for (const comp of c.components) {
      const ref = String(comp.ref ?? "");
      used.add(ref);
      const m = /^([A-Z]{1,3})(\d+)$/.exec(ref);
      if (m) counters.set(m[1], Math.max(counters.get(m[1]) ?? 0, Number(m[2])));
    }
  }
  const alloc = (prefix: string): string => {
    let n = (counters.get(prefix) ?? 0) + 1;
    while (used.has(`${prefix}${n}`)) n++;
    counters.set(prefix, n);
    used.add(`${prefix}${n}`);
    return `${prefix}${n}`;
  };
  return { alloc, used };
}
