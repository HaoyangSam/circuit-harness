/**
 * 设计补丁（patch）：让模型只改差异，不重写整份 IR。
 *
 * 为什么需要：现在每一轮失败都要模型把整份设计重写一遍。21 个器件的设计 JSON 约 3.4 KB，
 * 100 个器件会到 15 KB 以上——输出慢、贵，而且每次重写都可能把已经对的部分改坏。
 * 补丁模式下模型只输出「改哪几个点」，程序确定性地应用到上一版设计上。
 *
 * 限制：只支持扁平的 components / nets。分页（sheets）、多板（boards）、模板（templates）、
 * 复用块（reuseBlocks）的设计会被拒绝，让调用方退回整份输出——这些结构里「改一个点」
 * 的语义不唯一（是改模板还是改展开后的实例？），不如不做。
 */

export type Patch =
  | { op: "setPart"; ref: string; part?: string; value?: string }
  | { op: "addComponent"; ref: string; part: string; value?: string }
  | { op: "removeComponent"; ref: string }
  | { op: "connect"; net: string; ref: string; pin: string }
  | { op: "disconnect"; net: string; ref: string; pin: string }
  | { op: "setNet"; net: string; netClass?: string; voltage?: number }
  | { op: "addNet"; net: string; netClass?: string; voltage?: number }
  | { op: "removeNet"; net: string };

export const PATCH_OPS = [
  "setPart",
  "addComponent",
  "removeComponent",
  "connect",
  "disconnect",
  "setNet",
  "addNet",
  "removeNet",
] as const;

export interface PatchResult {
  design: unknown;
  /** 每个补丁的执行结果，落进会话便于复盘 */
  log: string[];
  /** 非空表示补丁没应用成功，调用方应把错误回灌给模型 */
  errors: string[];
}

type Rec = Record<string, unknown>;

const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function nonEmpty(v: unknown): boolean {
  return Array.isArray(v) && v.length > 0;
}

/** 这份设计能不能用补丁改 */
export function canPatch(design: unknown): { ok: boolean; reason?: string } {
  if (!isRec(design)) return { ok: false, reason: "设计不是一个对象" };
  if (!Array.isArray(design.components) || !Array.isArray(design.nets)) {
    return { ok: false, reason: "设计里没有扁平的 components / nets 数组" };
  }
  if (nonEmpty(design.sheets)) return { ok: false, reason: "分页设计（sheets）暂不支持补丁" };
  if (nonEmpty(design.boards)) return { ok: false, reason: "多板设计（boards）暂不支持补丁" };
  if (nonEmpty(design.templates)) return { ok: false, reason: "用了子电路模板（templates）的设计暂不支持补丁" };
  if (nonEmpty(design.reuseBlocks) || nonEmpty(design.reuseInstances)) {
    return { ok: false, reason: "复用块（reuseBlocks）设计暂不支持补丁" };
  }
  return { ok: true };
}

/** 紧凑视图：只列「改的时候需要看见」的东西，替代整份 JSON 放进回灌消息 */
export function compactDesign(design: unknown): string {
  if (!isRec(design)) return String(design);
  const comps = Array.isArray(design.components) ? design.components : [];
  const nets = Array.isArray(design.nets) ? design.nets : [];

  const compText = comps
    .filter(isRec)
    .map((c) => {
      const value = str(c.value);
      return `${str(c.ref)}=${str(c.part)}${value ? `(${value})` : ""}`;
    })
    .join(" ");

  const netText = nets
    .filter(isRec)
    .map((n) => {
      const cls = str(n.class);
      const v = num(n.voltage);
      const nodes = (Array.isArray(n.nodes) ? n.nodes : [])
        .filter(isRec)
        .map((x) => `${str(x.ref)}.${str(x.pin)}`)
        .join(" ");
      return `  ${str(n.name)}${cls ? `[${cls}${v !== undefined ? ` ${v}V` : ""}]` : ""}: ${nodes}`;
    })
    .join("\n");

  return `器件（${comps.length}）：${compText}\n网络（${nets.length}）：\n${netText}`;
}

function findComponent(design: Rec, ref: string): Rec | undefined {
  return (design.components as unknown[]).filter(isRec).find((c) => str(c.ref) === ref);
}

function findNet(design: Rec, name: string): Rec | undefined {
  return (design.nets as unknown[]).filter(isRec).find((n) => str(n.name) === name);
}

function nodesOf(net: Rec): Rec[] {
  if (!Array.isArray(net.nodes)) net.nodes = [];
  return (net.nodes as unknown[]).filter(isRec);
}

function whereIsPin(design: Rec, ref: string, pin: string, exceptNet?: string): string | undefined {
  for (const net of (design.nets as unknown[]).filter(isRec)) {
    if (str(net.name) === exceptNet) continue;
    if (nodesOf(net).some((n) => str(n.ref) === ref && str(n.pin) === pin)) return str(net.name);
  }
  return undefined;
}

/**
 * 应用补丁。任何一步不合法都记进 errors，但已成功的步骤保留——
 * 这样模型能看到「哪几条生效了、哪几条错了」，而不是整批重来。
 */
export function applyPatches(design: unknown, patches: unknown): PatchResult {
  const log: string[] = [];
  const errors: string[] = [];

  const guard = canPatch(design);
  if (!guard.ok) return { design, log, errors: [guard.reason ?? "设计不支持补丁"] };
  if (!Array.isArray(patches)) return { design, log, errors: ["补丁必须是数组：{\"patches\":[...]}"] };
  if (!patches.length) return { design, log, errors: ["补丁是空的，没有任何改动"] };

  const next = structuredClone(design) as Rec;

  patches.forEach((raw, i) => {
    const idx = i + 1;
    if (!isRec(raw)) {
      errors.push(`第 ${idx} 条不是对象`);
      return;
    }
    const op = str(raw.op);
    if (!PATCH_OPS.includes(op as (typeof PATCH_OPS)[number])) {
      errors.push(`第 ${idx} 条 op 不认识：${op || "(空)"}，可用 ${PATCH_OPS.join(" / ")}`);
      return;
    }

    if (op === "setPart") {
      const ref = str(raw.ref);
      const comp = findComponent(next, ref);
      if (!comp) return void errors.push(`第 ${idx} 条 setPart：设计里没有位号 ${ref}`);
      const part = str(raw.part);
      const value = raw.value === undefined ? undefined : str(raw.value);
      if (!part && value === undefined) return void errors.push(`第 ${idx} 条 setPart：part 和 value 至少给一个`);
      if (part) comp.part = part;
      if (value !== undefined) comp.value = value;
      log.push(`setPart ${ref}${part ? ` → ${part}` : ""}${value !== undefined ? ` value=${value}` : ""}`);
      return;
    }

    if (op === "addComponent") {
      const ref = str(raw.ref);
      const part = str(raw.part);
      if (!ref || !part) return void errors.push(`第 ${idx} 条 addComponent：ref 与 part 都必填`);
      if (findComponent(next, ref)) return void errors.push(`第 ${idx} 条 addComponent：位号 ${ref} 已存在`);
      const comp: Rec = { ref, part };
      if (raw.value !== undefined) comp.value = str(raw.value);
      (next.components as unknown[]).push(comp);
      log.push(`addComponent ${ref}=${part}`);
      return;
    }

    if (op === "removeComponent") {
      const ref = str(raw.ref);
      if (!findComponent(next, ref)) return void errors.push(`第 ${idx} 条 removeComponent：设计里没有位号 ${ref}`);
      next.components = (next.components as unknown[]).filter((c) => !(isRec(c) && str(c.ref) === ref));
      let dropped = 0;
      for (const net of (next.nets as unknown[]).filter(isRec)) {
        const before = nodesOf(net).length;
        net.nodes = nodesOf(net).filter((n) => str(n.ref) !== ref);
        dropped += before - (net.nodes as unknown[]).length;
      }
      log.push(`removeComponent ${ref}（连带删掉 ${dropped} 个网络节点）`);
      return;
    }

    if (op === "connect" || op === "disconnect") {
      const netName = str(raw.net);
      const ref = str(raw.ref);
      const pin = str(raw.pin);
      if (!netName || !ref || !pin) return void errors.push(`第 ${idx} 条 ${op}：net / ref / pin 都必填`);
      const net = findNet(next, netName);
      if (!net) return void errors.push(`第 ${idx} 条 ${op}：设计里没有网络 ${netName}`);
      if (!findComponent(next, ref)) return void errors.push(`第 ${idx} 条 ${op}：设计里没有位号 ${ref}`);

      const nodes = nodesOf(net);
      const exists = nodes.some((n) => str(n.ref) === ref && str(n.pin) === pin);

      if (op === "connect") {
        if (exists) {
          log.push(`connect ${netName} ${ref}.${pin}（已存在，跳过）`);
          return;
        }
        const other = whereIsPin(next, ref, pin, netName);
        if (other) return void errors.push(`第 ${idx} 条 connect：${ref}.${pin} 已在网络 ${other} 里，一个引脚不能接两个网络`);
        nodes.push({ ref, pin });
        log.push(`connect ${netName} += ${ref}.${pin}`);
        return;
      }

      if (!exists) {
        log.push(`disconnect ${netName} ${ref}.${pin}（本来就没有，跳过）`);
        return;
      }
      net.nodes = nodes.filter((n) => !(str(n.ref) === ref && str(n.pin) === pin));
      log.push(`disconnect ${netName} -= ${ref}.${pin}`);
      return;
    }

    if (op === "addNet" || op === "setNet") {
      const name = str(raw.net);
      if (!name) return void errors.push(`第 ${idx} 条 ${op}：net 必填`);
      let net = findNet(next, name);
      if (op === "addNet") {
        if (net) return void errors.push(`第 ${idx} 条 addNet：网络 ${name} 已存在（要改属性用 setNet）`);
        net = { name, class: str(raw.netClass) || "signal", nodes: [] };
        const v = num(raw.voltage);
        if (v !== undefined) net.voltage = v;
        (next.nets as unknown[]).push(net);
        log.push(`addNet ${name}`);
        return;
      }
      if (!net) return void errors.push(`第 ${idx} 条 setNet：设计里没有网络 ${name}（新建用 addNet）`);
      if (raw.netClass !== undefined) net.class = str(raw.netClass);
      const v = num(raw.voltage);
      if (v !== undefined) net.voltage = v;
      log.push(`setNet ${name}${raw.netClass ? ` class=${str(raw.netClass)}` : ""}${v !== undefined ? ` ${v}V` : ""}`);
      return;
    }

    if (op === "removeNet") {
      const name = str(raw.net);
      if (!findNet(next, name)) return void errors.push(`第 ${idx} 条 removeNet：设计里没有网络 ${name}`);
      next.nets = (next.nets as unknown[]).filter((n) => !(isRec(n) && str(n.name) === name));
      log.push(`removeNet ${name}`);
      return;
    }
  });

  return { design: next, log, errors };
}
