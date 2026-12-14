import type { Issue } from "../ir/issues.js";
import type { DesignModel, ResolvedNet } from "../model.js";

/**
 * 多板检查：
 * ERC039 板间连接声明不成立（板/连接器不存在、连接器不属于该板、网络不存在或未接到连接器）
 * ERC040 跨板同名网络没有在 boardLinks 里声明（同名网络跨板不会自动合并）
 */

export function checkBoards(model: DesignModel): Issue[] {
  const issues: Issue[] = [];
  const boards = new Set(model.design.boards.map((b) => b.id));
  if (!boards.size) return issues;

  const netOn = (board: string, name: string): ResolvedNet | undefined =>
    model.nets.find((n) => n.board === board && n.name === name);

  const pairCount = new Map<string, number>();

  for (const link of model.design.boardLinks) {
    for (const side of ["from", "to"] as const) {
      const end = link[side];
      if (!boards.has(end.board)) {
        issues.push({
          code: "ERC039",
          severity: "error",
          title: "板间连接引用了不存在的板",
          detail: `boardLinks 里的 ${end.board} / ${end.ref}：板 ${end.board} 不在 boards 中`,
          anchor: { ref: end.ref },
          hint: "检查板 id 拼写，或先在 boards 里定义该板",
        });
        continue;
      }
      const comp = model.byRef.get(end.ref);
      if (!comp) {
        issues.push({
          code: "ERC039",
          severity: "error",
          title: "板间连接器不存在",
          detail: `boardLinks 引用了连接器 ${end.ref}，但设计里没有这个位号`,
          anchor: { ref: end.ref },
          hint: "检查位号拼写，或先加一个排针/连接器",
        });
      } else if (comp.board !== end.board) {
        issues.push({
          code: "ERC039",
          severity: "error",
          title: "板间连接器不在声明的板上",
          detail: `${end.ref} 实际属于板 ${comp.board}，但 boardLinks 写的是 ${end.board}`,
          anchor: { ref: end.ref },
          hint: "把该端改成连接器实际所在的板",
        });
      }
    }

    if (link.from.board === link.to.board) {
      issues.push({
        code: "ERC039",
        severity: "error",
        title: "板间连接的两端在同一块板上",
        detail: `boardLinks 的 from / to 都在板 ${link.from.board}`,
        anchor: { ref: link.from.ref },
        hint: "板内连接直接用同名网络即可，不需要 boardLinks",
      });
    }

    const pairKey = `${link.from.board}:${link.from.ref}>${link.to.board}:${link.to.ref}`;
    const count = (pairCount.get(pairKey) ?? 0) + 1;
    pairCount.set(pairKey, count);
    if (count === 2) {
      issues.push({
        code: "ERC039",
        severity: "warning",
        title: "同一对连接器被重复声明",
        detail: `${link.from.ref} ↔ ${link.to.ref} 在 boardLinks 里出现了多次`,
        anchor: { ref: link.from.ref },
        hint: "合并成一条，并把 nets 合并",
      });
    }

    for (const name of link.nets) {
      const a = netOn(link.from.board, name);
      const b = netOn(link.to.board, name);
      if (!a) {
        issues.push({
          code: "ERC039",
          severity: "error",
          title: "板间网络在源板上不存在",
          detail: `板 ${link.from.board} 上没有网络 ${name}`,
          anchor: { ref: link.from.ref, net: name },
          hint: "在两块板上用同一个网络名，并接到各自的连接器",
        });
      } else if (!a.nodes.some((n) => n.ref === link.from.ref)) {
        issues.push({
          code: "ERC039",
          severity: "error",
          title: "连接器没有接到声明的网络",
          detail: `板 ${link.from.board} 上的 ${link.from.ref} 不在网络 ${name} 上`,
          anchor: { ref: link.from.ref, net: name },
          hint: `把 ${link.from.ref} 的一个引脚接到 ${name}`,
        });
      }
      if (!b) {
        issues.push({
          code: "ERC039",
          severity: "error",
          title: "板间网络在目标板上不存在",
          detail: `板 ${link.to.board} 上没有网络 ${name}`,
          anchor: { ref: link.to.ref, net: name },
          hint: "在两块板上用同一个网络名，并接到各自的连接器",
        });
      } else if (!b.nodes.some((n) => n.ref === link.to.ref)) {
        issues.push({
          code: "ERC039",
          severity: "error",
          title: "连接器没有接到声明的网络",
          detail: `板 ${link.to.board} 上的 ${link.to.ref} 不在网络 ${name} 上`,
          anchor: { ref: link.to.ref, net: name },
          hint: `把 ${link.to.ref} 的一个引脚接到 ${name}`,
        });
      }
    }
  }

  // ERC040：跨板同名网络不会自动合并，必须显式声明
  const declared = new Set(model.design.boardLinks.flatMap((l) => l.nets));
  const boardsByName = new Map<string, Set<string>>();
  for (const n of model.nets) {
    if (n.local) continue;
    const set = boardsByName.get(n.name) ?? new Set<string>();
    set.add(n.board);
    boardsByName.set(n.name, set);
  }
  for (const [name, onBoards] of boardsByName) {
    if (onBoards.size < 2 || declared.has(name)) continue;
    issues.push({
      code: "ERC040",
      severity: "warning",
      title: "跨板同名网络未声明互连",
      detail: `网络 ${name} 同时出现在板 ${[...onBoards].join("、")} 上，但 boardLinks 没声明它们相连；多板的同名网络不会自动合并`,
      anchor: { net: name },
      hint: "确实相连就在 boardLinks.nets 里补上；各自独立则把其中一块板的网络改名",
    });
  }

  return issues;
}
