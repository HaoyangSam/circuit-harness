import { ReuseBlockUseSchema, type ReuseLog } from "../ir/reuse-use.js";
import type { ReuseBlock, ReuseBlockPort } from "../ir/schema.js";
import { makeRefAllocator, rawContainers, type RawContainer } from "../ir/containers.js";

/**
 * 复用块实例化：把块定义的一份「局部位号 + 局部网络」复制到目标页，
 * 位号换成全设计唯一，非端口网络加实例前缀并设成 local，端口映射成外部网络。
 *
 * 展开完清空 reuseInstances（幂等），保留 reuseBlocks 与展开记录 reuseLog。
 */

export class ReuseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReuseError";
  }
}

interface RawNode {
  ref: string;
  pin: string;
}

interface RawNet {
  name: string;
  class?: string;
  voltage?: number;
  local?: boolean;
  nodes: RawNode[];
}

function asNodes(net: Record<string, unknown>): RawNode[] {
  if (!Array.isArray(net.nodes)) net.nodes = [];
  return net.nodes as RawNode[];
}

function asNets(container: RawContainer): Record<string, unknown>[] {
  return container.nets;
}

function mergeNet(container: RawContainer, net: RawNet, label: string): void {
  for (const node of net.nodes) {
    const owner = asNets(container).find((n) =>
      asNodes(n).some((x) => x.ref === node.ref && x.pin === node.pin),
    );
    if (owner && String(owner.name) !== net.name) {
      throw new ReuseError(
        `${label} 的引脚 ${node.ref}.${node.pin} 已经属于网络 ${String(owner.name)}，不能同时接到 ${net.name}`,
      );
    }
  }
  const existing = asNets(container).find(
    (n) => String(n.name) === net.name && Boolean(n.local) === Boolean(net.local),
  );
  if (!existing) {
    container.nets.push({
      name: net.name,
      class: net.class ?? "signal",
      ...(net.voltage !== undefined ? { voltage: net.voltage } : {}),
      ...(net.local ? { local: true } : {}),
      nodes: [...net.nodes],
    });
    return;
  }
  if (String(existing.class ?? "signal") !== (net.class ?? "signal")) {
    throw new ReuseError(
      `${label} 的网络 ${net.name} 类别是 ${net.class}，与已有网络的 ${String(existing.class)} 冲突`,
    );
  }
  asNodes(existing).push(...net.nodes);
}

export function expandReuse(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const raw = input as Record<string, unknown>;
  const usesRaw = raw.reuseInstances;
  if (!Array.isArray(usesRaw) || usesRaw.length === 0) return raw;

  const blockById = new Map<string, ReuseBlock>();
  if (Array.isArray(raw.reuseBlocks)) {
    for (const b of raw.reuseBlocks as Record<string, unknown>[]) {
      const id = String(b.id ?? "");
      if (id) blockById.set(id, b as unknown as ReuseBlock);
    }
  }

  const uses = usesRaw.map((item, i) => {
    const parsed = ReuseBlockUseSchema.safeParse(item);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((x) => `${x.path.join(".") || "(根)"}: ${x.message}`).join("；");
      throw new ReuseError(`第 ${i + 1} 个 reuseInstances 声明不合法：${detail}`);
    }
    return parsed.data;
  });

  const { containers, multi } = rawContainers(raw);
  const { alloc, used } = makeRefAllocator(containers);
  const log: ReuseLog[] = [];
  const instanceIds = new Set<string>();

  uses.forEach((use, index) => {
    const block = blockById.get(use.block);
    if (!block) {
      throw new ReuseError(
        `未知复用块 "${use.block}"，可用：${[...blockById.keys()].join(" / ") || "无（reuseBlocks 为空）"}`,
      );
    }

    let container: RawContainer;
    if (multi) {
      if (!use.sheet) {
        throw new ReuseError(
          `复用实例 ${use.id ?? use.block} 用在多页/多板设计里，必须写 "sheet"（可用：${containers
            .map((c) => c.id)
            .join(" / ")}）`,
        );
      }
      const found = containers.find((c) => c.id === use.sheet);
      if (!found) {
        throw new ReuseError(
          `复用实例 ${use.id ?? use.block} 指定的 sheet "${use.sheet}" 不存在，可用：${containers
            .map((c) => c.id)
            .join(" / ")}`,
        );
      }
      container = found;
    } else {
      container = containers[0];
    }

    const instId = use.id ?? `${block.id}${index + 1}`;
    if (instanceIds.has(instId)) throw new ReuseError(`复用实例 id 重复：${instId}`);
    instanceIds.add(instId);

    const explicit = use.refs ?? {};
    const localRefs = new Set((block.components ?? []).map((c) => c.ref));
    for (const key of Object.keys(explicit)) {
      if (!localRefs.has(key)) {
        throw new ReuseError(
          `实例 ${instId} 的 refs 里 "${key}" 不是块 ${block.id} 的局部位号（可用：${[...localRefs].join(" / ") || "无"}）`,
        );
      }
    }

    const refOf = new Map<string, string>();
    for (const comp of block.components ?? []) {
      const wanted = explicit[comp.ref];
      if (wanted === undefined) continue;
      if (!/^[A-Za-z]{1,3}\d+$/.test(wanted)) {
        throw new ReuseError(`实例 ${instId} 想用的位号 "${wanted}" 不合法，应形如 R3 / U10`);
      }
      if (used.has(wanted)) {
        throw new ReuseError(`实例 ${instId} 想用的位号 ${wanted} 已被设计里的其它器件占用`);
      }
      used.add(wanted);
      refOf.set(comp.ref, wanted);
    }
    for (const comp of block.components ?? []) {
      if (refOf.has(comp.ref)) continue;
      const prefix = /^([A-Za-z]+)/.exec(comp.ref)?.[1]?.toUpperCase() ?? "U";
      refOf.set(comp.ref, alloc(prefix));
    }

    for (const comp of block.components ?? []) {
      const copy: Record<string, unknown> = { ...comp, ref: refOf.get(comp.ref)! };
      delete copy.sheet;
      container.components.push(copy);
    }

    const ports = block.ports ?? [];
    for (const key of Object.keys(use.portNets ?? {})) {
      if (!ports.some((p) => p.name === key)) {
        throw new ReuseError(
          `实例 ${instId} 的 portNets 里 "${key}" 不是块 ${block.id} 的端口（可用：${ports
            .map((p) => p.name)
            .join(" / ") || "无"}）`,
        );
      }
    }
    const portByNet = new Map<string, ReuseBlockPort>();
    for (const port of ports) {
      if (!portByNet.has(port.net)) portByNet.set(port.net, port);
    }

    const portsLog: Record<string, string> = {};
    for (const net of block.nets ?? []) {
      const nodes = (net.nodes ?? []).map((n) => ({ ref: refOf.get(n.ref) ?? n.ref, pin: n.pin }));
      if (!nodes.length) continue;
      const port = portByNet.get(net.name);
      const external = port ? (use.portNets?.[port.name] ?? port.name) : `${instId}_${net.name}`;
      if (port) portsLog[port.name] = external;
      const merged: RawNet = {
        name: external,
        class: net.class ?? "signal",
        local: !port,
        nodes,
      };
      if (net.voltage !== undefined) merged.voltage = net.voltage;
      mergeNet(container, merged, `实例 ${instId}`);
    }

    log.push({ id: instId, block: block.id, sheet: container.id, refs: Object.fromEntries(refOf), ports: portsLog });
  });

  raw.reuseInstances = [];
  raw.reuseLog = log;
  return raw;
}
