import type { Design } from "../ir/schema.js";
import type { Issue, RepairAction } from "../ir/issues.js";
import { resolveDesign, type DesignModel } from "../model.js";
import { getPart } from "../library/parts.js";
import { runChecks } from "./rules.js";

interface SheetContainer {
  id: string;
  /** 所属板 id；单板设计固定为 "main" */
  board: string;
  components: Design["components"];
  nets: Design["nets"];
}

/** 单页设计把顶层内容当成一页；多页按 sheets、多板按各板的 sheets 分容器 */
function containers(design: Design): SheetContainer[] {
  if (design.boards.length) {
    return design.boards.flatMap((b) =>
      b.sheets.map((s) => ({ id: s.id, board: b.id, components: s.components, nets: s.nets })),
    );
  }
  if (design.sheets.length) {
    return design.sheets.map((s) => ({ id: s.id, board: "main", components: s.components, nets: s.nets }));
  }
  return [{ id: "root", board: "main", components: design.components, nets: design.nets }];
}

/** 指定板（缺省全部）的页容器；多板里同名网络互不相干，修复必须限定在板内 */
function containersIn(design: Design, board?: string): SheetContainer[] {
  const list = containers(design);
  return board ? list.filter((c) => c.board === board) : list;
}

function allComponents(design: Design, board?: string): Design["components"] {
  return containersIn(design, board).flatMap((c) => c.components);
}

function allNets(design: Design, board?: string): Design["nets"] {
  return containersIn(design, board).flatMap((c) => c.nets);
}

function containerOf(design: Design, ctx: RepairContext = {}): SheetContainer {
  const list = containersIn(design, ctx.board);
  const pool = list.length ? list : containers(design);
  if (ctx.sheet) {
    const hit = pool.find((c) => c.id === ctx.sheet);
    if (hit) return hit;
  }
  return pool[0];
}

function sheetOfRef(design: Design, ref: string): string | undefined {
  return containers(design).find((c) => c.components.some((x) => x.ref === ref))?.id;
}


export interface RepairLogEntry {
  round: number;
  code: string;
  label: string;
  anchor: Issue["anchor"];
}

export interface RepairViolation {
  /** 被拒绝的修复动作 */
  label: string;
  code: string;
  reason: string;
}

export interface RepairResult {
  design: Design;
  log: RepairLogEntry[];
  /** 被安全策略拒绝的修复动作 */
  skipped: RepairViolation[];
  rounds: number;
  remaining: Issue[];
}

/**
 * 修复动作的安全策略。
 *
 * 原则：修复只能「补全缺失的连接」，不能「删除已经画出来的东西」，
 * 也不能凭空改变既有电气归属。否则门禁会越修越"干净"，
 * 把真实缺陷从报告里抹掉（曾经发生过：SWCLK 悬空被 drop_net 删没了）。
 *
 * 返回 null 表示允许，返回字符串表示拒绝原因。
 */
export function guardRepair(design: Design, a: RepairAction): string | null {
  switch (a.kind) {
    case "add_component": {
      if (allComponents(design).some((c) => c.ref === a.ref)) return `${a.ref} 已存在，不能重复添加`;
      if (!getPart(a.part)) return `器件库没有 ${a.part}`;
      return null;
    }
    case "add_net": {
      if (allNets(design, a.board).some((n) => n.name === a.name)) return `网络 ${a.name} 已存在`;
      return null;
    }
    case "connect_node": {
      const owner = allNets(design).find((n) => n.nodes.some((x) => x.ref === a.ref && x.pin === a.pin));
      if (owner && owner.name !== a.net) {
        return `${a.ref}.${a.pin} 已属于 ${owner.name}，改接到 ${a.net} 会破坏既有连接`;
      }
      if (owner) return null;
      // 只有「本来就没接」的引脚才允许被自动接上
      return null;
    }
    case "replace_part": {
      const part = getPart(a.part);
      if (!part) return `器件库没有 ${a.part}`;
      const used = allNets(design).flatMap((n) =>
        n.nodes.filter((x) => x.ref === a.ref).map((x) => x.pin),
      );
      const missing = used.filter((p) => !part.pins.some((pp) => pp.num === p));
      if (missing.length) {
        return `换成 ${a.part} 会丢掉引脚 ${missing.join("、")}，等于断开已连的线`;
      }
      return null;
    }
    case "drop_net": {
      const nets = allNets(design, a.board).filter((n) => n.name === a.name);
      if (!nets.length) return `网络 ${a.name} 不存在`;
      const nodes = nets.reduce((sum, n) => sum + n.nodes.length, 0);
      if (nodes > 0) {
        return `网络 ${a.name} 还有 ${nodes} 个连接点，删除等于把悬空引脚藏起来`;
      }
      return null;
    }
    case "set_footprint":
      // 封装名不影响连通性，允许修正
      return null;
    case "set_net_class": {
      const nets = allNets(design, a.board).filter((n) => n.name === a.name);
      if (!nets.length) return `网络 ${a.name} 不存在`;
      if (nets.some((n) => n.nodes.length > 0)) {
        return `网络 ${a.name} 已有连接，改类别会改变电气规则的判定口径`;
      }
      return null;
    }
  }
}

function clone(d: Design): Design {
  return JSON.parse(JSON.stringify(d)) as Design;
}

export interface RepairContext {
  /** 问题所在页的提示（通常取 anchor.ref 所在页） */
  sheet?: string;
  /** 问题所在板的提示；多板时决定新增器件/网络落到哪块板 */
  board?: string;
}

export function applyRepair(
  design: Design,
  actions: RepairAction[],
  ctx: RepairContext = {},
): RepairViolation[] {
  const violations: RepairViolation[] = [];
  for (const a of actions) {
    const reason = guardRepair(design, a);
    if (reason) {
      violations.push({ label: describeAction(a), code: a.kind, reason });
      continue;
    }
    switch (a.kind) {
      case "add_component": {
        if (allComponents(design).some((c) => c.ref === a.ref)) break;
        const target = containerOf(design, { sheet: a.sheet ?? ctx.sheet, board: ctx.board });
        target.components.push({
          ref: a.ref,
          part: a.part,
          value: a.value,
          sheet: target.id,
        });
        break;
      }
      case "add_net": {
        if (allNets(design, a.board).some((n) => n.name === a.name)) break;
        const target = containerOf(design, { sheet: ctx.sheet, board: a.board ?? ctx.board });
        target.nets.push({ name: a.name, class: a.cls, voltage: a.voltage, local: false, nodes: a.nodes });
        break;
      }
      case "connect_node": {
        // 优先接到「器件所在页」的同名网络；该页还没声明就补一份全局网络声明
        const target = containerOf(design, {
          sheet: sheetOfRef(design, a.ref) ?? ctx.sheet,
          board: ctx.board,
        });
        let net = target.nets.find((n) => n.name === a.net);
        if (!net) {
          const anywhere = allNets(design).find((n) => n.name === a.net);
          net = {
            name: a.net,
            class: anywhere?.class ?? "signal",
            voltage: anywhere?.voltage,
            local: false,
            nodes: [],
          };
          target.nets.push(net);
        }
        // 同一引脚只能属于一个网络：先从其他网络里摘掉
        for (const c of containers(design)) {
          for (const other of c.nets) {
            if (other === net) continue;
            other.nodes = other.nodes.filter((n) => !(n.ref === a.ref && n.pin === a.pin));
          }
        }
        if (!net.nodes.some((n) => n.ref === a.ref && n.pin === a.pin)) {
          net.nodes.push({ ref: a.ref, pin: a.pin });
        }
        break;
      }
      case "replace_part": {
        const c = allComponents(design).find((x) => x.ref === a.ref);
        if (c) c.part = a.part;
        break;
      }
      case "drop_net": {
        for (const c of containersIn(design, a.board ?? ctx.board)) c.nets = c.nets.filter((n) => n.name !== a.name);
        break;
      }
      case "set_footprint": {
        const c = allComponents(design).find((x) => x.ref === a.ref);
        if (c) c.footprint = a.footprint;
        break;
      }
      case "set_net_class": {
        for (const c of containersIn(design, a.board ?? ctx.board)) {
          for (const n of c.nets) {
            if (n.name !== a.name) continue;
            n.class = a.cls;
            if (a.voltage !== undefined) n.voltage = a.voltage;
          }
        }
        break;
      }
    }
  }
  return violations;
}

function describeAction(a: RepairAction): string {
  switch (a.kind) {
    case "add_component":
      return `添加 ${a.ref}(${a.part})`;
    case "add_net":
      return `新建网络 ${a.name}`;
    case "connect_node":
      return `把 ${a.ref}.${a.pin} 接到 ${a.net}`;
    case "replace_part":
      return `替换 ${a.ref} → ${a.part}`;
    case "drop_net":
      return `删除网络 ${a.name}`;
    case "set_footprint":
      return `设置 ${a.ref} 封装为 ${a.footprint}`;
    case "set_net_class":
      return `改网络 ${a.name} 类别为 ${a.cls}`;
  }
}

/** 从 anchor 推断问题所在页/板：优先 anchor 自带，其次按位号或网络在模型里反查 */
function contextFor(model: DesignModel, issue: Issue): RepairContext {
  const a = issue.anchor;
  if (a.ref) {
    const comp = model.byRef.get(a.ref);
    if (comp) return { sheet: a.sheet ?? comp.sheet, board: a.board ?? comp.board };
  }
  if (a.net) {
    const net = model.nets.find((n) => n.name === a.net && (!a.board || n.board === a.board));
    if (net) return { sheet: a.sheet ?? net.sheets[0], board: a.board ?? net.board };
  }
  return { sheet: a.sheet, board: a.board };
}

/**
 * 自动修复闭环：检查 → 应用确定性算子 → 再检查，直到没有可自动修复的问题。
 */
export function autoRepair(design: Design, maxRounds = 6): RepairResult {
  let current = clone(design);
  const log: RepairLogEntry[] = [];
  const skipped: RepairViolation[] = [];
  const blocked = new Set<string>();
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
      if (seen.has(sig) || blocked.has(sig)) continue;
      seen.add(sig);

      const violations = applyRepair(current, issue.repair!, contextFor(model, issue));
      if (violations.length) {
        for (const v of violations) {
          skipped.push({ code: issue.code, label: v.label, reason: v.reason });
        }
        // 全部被拒绝就不再重试这个问题，避免空转
        if (violations.length === issue.repair!.length) {
          blocked.add(sig);
          continue;
        }
      }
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
  return { design: current, log, skipped, rounds: round, remaining };
}
