import type { Design } from "../ir/schema.js";
import type { Issue, RepairAction } from "../ir/issues.js";
import { resolveDesign } from "../model.js";
import { runChecks } from "./rules.js";

export interface RepairLogEntry {
  round: number;
  code: string;
  label: string;
  anchor: Issue["anchor"];
}

export interface RepairResult {
  design: Design;
  log: RepairLogEntry[];
  rounds: number;
  remaining: Issue[];
}

function clone(d: Design): Design {
  return JSON.parse(JSON.stringify(d)) as Design;
}

export function applyRepair(design: Design, actions: RepairAction[]): void {
  for (const a of actions) {
    switch (a.kind) {
      case "add_component": {
        if (design.components.some((c) => c.ref === a.ref)) break;
        design.components.push({
          ref: a.ref,
          part: a.part,
          value: a.value,
          sheet: a.sheet ?? "root",
        });
        break;
      }
      case "add_net": {
        if (design.nets.some((n) => n.name === a.name)) break;
        design.nets.push({ name: a.name, class: a.cls, voltage: a.voltage, nodes: a.nodes });
        break;
      }
      case "connect_node": {
        let net = design.nets.find((n) => n.name === a.net);
        if (!net) {
          net = { name: a.net, class: "signal", nodes: [] };
          design.nets.push(net);
        }
        // 同一引脚只能属于一个网络：先从其他网络里摘掉
        for (const other of design.nets) {
          if (other.name === a.net) continue;
          other.nodes = other.nodes.filter((n) => !(n.ref === a.ref && n.pin === a.pin));
        }
        if (!net.nodes.some((n) => n.ref === a.ref && n.pin === a.pin)) {
          net.nodes.push({ ref: a.ref, pin: a.pin });
        }
        break;
      }
      case "replace_part": {
        const c = design.components.find((x) => x.ref === a.ref);
        if (c) c.part = a.part;
        break;
      }
      case "drop_net": {
        design.nets = design.nets.filter((n) => n.name !== a.name);
        break;
      }
      case "set_footprint": {
        const c = design.components.find((x) => x.ref === a.ref);
        if (c) c.footprint = a.footprint;
        break;
      }
      case "set_net_class": {
        const n = design.nets.find((x) => x.name === a.name);
        if (n) {
          n.class = a.cls;
          if (a.voltage !== undefined) n.voltage = a.voltage;
        }
        break;
      }
    }
  }
}

/**
 * 自动修复闭环：检查 → 应用确定性算子 → 再检查，直到没有可自动修复的问题。
 */
export function autoRepair(design: Design, maxRounds = 6): RepairResult {
  let current = clone(design);
  const log: RepairLogEntry[] = [];
  let round = 0;

  for (; round < maxRounds; round++) {
    const model = resolveDesign(current);
    const issues = runChecks(model);
    const fixable = issues.filter((i) => i.repair && i.repair.length && i.severity !== "info");
    if (fixable.length === 0) break;

    // 同一轮内同类问题只修一次，避免重复加料
    const seen = new Set<string>();
    for (const issue of fixable) {
      const sig = `${issue.code}|${issue.anchor.net ?? ""}|${issue.anchor.ref ?? ""}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      applyRepair(current, issue.repair!);
      log.push({
        round: round + 1,
        code: issue.code,
        label: issue.repairLabel ?? issue.title,
        anchor: issue.anchor,
      });
    }
  }

  const finalModel = resolveDesign(current);
  const remaining = runChecks(finalModel);
  return { design: current, log, rounds: round, remaining };
}
