import type { Issue } from "../ir/issues.js";
import type { DesignModel } from "../model.js";
import { boardOfSheet } from "../ir/schema.js";

/**
 * 复用块检查：
 * ERC041 实例端口网络只连在本实例内部（没接到实例外的电路）
 * ERC042 复用块端口在块内没有接线（端口指向的网络没有任何器件引脚）
 */

export function checkReuse(model: DesignModel): Issue[] {
  const issues: Issue[] = [];

  for (const entry of model.design.reuseLog) {
    const board = boardOfSheet(model.design, entry.sheet) ?? "main";
    const refs = new Set(Object.values(entry.refs));
    for (const [port, netName] of Object.entries(entry.ports)) {
      const net = model.nets.find((n) => n.name === netName && n.board === board);
      if (!net) {
        issues.push({
          code: "ERC041",
          severity: "error",
          title: "复用实例的端口网络不存在",
          detail: `实例 ${entry.id}（块 ${entry.block}）的端口 ${port} 映射到网络 ${netName}，但该网络没有落地`,
          anchor: { net: netName },
          hint: "检查 portNets 的写法，或确认该页确实有这个网络",
        });
        continue;
      }
      if (net.nodes.length > 0 && net.nodes.every((n) => refs.has(n.ref))) {
        issues.push({
          code: "ERC041",
          severity: "warning",
          title: "复用实例的端口没有连到外部电路",
          detail: `实例 ${entry.id} 的端口 ${port}（网络 ${netName}）只连在本实例内部，实例外没有任何器件`,
          anchor: { net: netName },
          hint: "把该端口接到设计里的其它器件/连接器，或在 portNets 里换成正确的网络名",
        });
      }
    }
  }

  for (const block of model.design.reuseBlocks) {
    for (const port of block.ports) {
      const net = block.nets.find((n) => n.name === port.net);
      if (!net) {
        issues.push({
          code: "ERC042",
          severity: "error",
          title: "复用块端口指向不存在的网络",
          detail: `块 ${block.id} 的端口 ${port.name} 指向 ${port.net}，但块内没有这个网络`,
          anchor: { net: port.net },
          hint: "在 reuseBlocks 的 nets 里补上该网络，或修正端口映射",
        });
      } else if (net.nodes.length === 0) {
        issues.push({
          code: "ERC042",
          severity: "warning",
          title: "复用块端口没有接线",
          detail: `块 ${block.id} 的端口 ${port.name} 指向网络 ${port.net}，但块内没有任何器件引脚接到它`,
          anchor: { net: port.net },
          hint: "把块内器件接到该网络，或删掉这个端口",
        });
      }
    }
  }

  return issues;
}
