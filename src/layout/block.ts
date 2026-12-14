import { designSheets, type Design } from "../ir/schema.js";
import type { DesignModel } from "../model.js";

export const BW = 190;
export const BH = 68;
export const LAYER_GAP = 110;
export const ROW_GAP = 36;
export const BMARGIN = 60;

export interface BlockNode {
  id: string;
  label: string;
  kind: string;
  refs: string[];
  layer: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface BlockEdge {
  from: string;
  to: string;
  label?: string;
  arrow: "to" | "both" | "none";
}

export interface BlockLayout {
  nodes: BlockNode[];
  edges: BlockEdge[];
  width: number;
  height: number;
}

const KIND_ORDER = ["power", "connector", "mcu", "interface", "sensor", "driver", "other"];

/** 多页设计按页展开成一套扁平器件 / 网络，框图仍是一张总图 */
function flatComponents(design: Design) {
  return designSheets(design).flatMap((s) => s.components);
}
function flatNets(design: Design) {
  return designSheets(design).flatMap((s) => s.nets);
}

/** 没显式给 blocks 时，按器件类型自动聚合成模块 */
function deriveBlocks(design: Design): { id: string; label: string; kind: string; refs: string[] }[] {
  if (design.blocks.length) return design.blocks.map((b) => ({ ...b }));

  const groups = new Map<string, { id: string; label: string; kind: string; refs: string[] }>();
  for (const c of flatComponents(design)) {
    const part = c.part;
    let kind = "other";
    let label = part;
    if (/^AMS1117|^LDO|regulator/i.test(part)) {
      kind = "power";
      label = "电源";
    } else if (/^STM32|^ESP32|^ATmega|^GD32/i.test(part)) {
      kind = "mcu";
      label = "主控";
    } else if (/^HDR/.test(part)) {
      kind = "connector";
      label = "接口";
    }
    const key = `${kind}:${label}`;
    const g = groups.get(key) ?? { id: `${kind}_${groups.size + 1}`, label, kind, refs: [] };
    g.refs.push(c.ref);
    groups.set(key, g);
  }
  return [...groups.values()];
}

function deriveEdges(
  design: Design,
  blocks: { id: string; refs: string[] }[],
): BlockEdge[] {
  if (design.links.length) return design.links.map((l) => ({ ...l }));

  const refToBlock = new Map<string, string>();
  for (const b of blocks) for (const r of b.refs) refToBlock.set(r, b.id);

  const seen = new Set<string>();
  const edges: BlockEdge[] = [];
  for (const net of flatNets(design)) {
    if (net.class === "power" || net.class === "ground") continue;
    const ids = [...new Set(net.nodes.map((n) => refToBlock.get(n.ref)).filter(Boolean) as string[])];
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const key = `${ids[i]}->${ids[j]}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({ from: ids[i], to: ids[j], arrow: "both" });
      }
    }
  }
  return edges;
}

function longestPathLayers(ids: string[], edges: BlockEdge[]): Map<string, number> {
  const indeg = new Map(ids.map((i) => [i, 0]));
  const out = new Map(ids.map((i) => [i, [] as string[]]));
  for (const e of edges) {
    if (!indeg.has(e.from) || !indeg.has(e.to)) continue;
    indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
    out.get(e.from)!.push(e.to);
  }
  const layer = new Map<string, number>(ids.map((i) => [i, 0]));
  const queue = ids.filter((i) => (indeg.get(i) ?? 0) === 0);
  const seen = new Set(queue);
  while (queue.length) {
    const cur = queue.shift()!;
    for (const nxt of out.get(cur) ?? []) {
      layer.set(nxt, Math.max(layer.get(nxt) ?? 0, (layer.get(cur) ?? 0) + 1));
      if (!seen.has(nxt)) {
        seen.add(nxt);
        queue.push(nxt);
      }
    }
  }
  // 有环时把未分层节点压到最后一层
  for (const id of ids) if (!seen.has(id)) layer.set(id, Math.max(...layer.values(), 0));
  return layer;
}

export function layoutBlocks(model: DesignModel): BlockLayout {
  const design = model.design;
  const raw = deriveBlocks(design);
  const edges = deriveEdges(design, raw);
  const ids = raw.map((b) => b.id);
  const layer = longestPathLayers(ids, edges);

  const layers = new Map<number, typeof raw>();
  for (const b of raw) {
    const l = layer.get(b.id) ?? 0;
    const list = layers.get(l) ?? [];
    list.push(b);
    layers.set(l, list);
  }

  const layerIds = [...layers.keys()].sort((a, b) => a - b);
  const nodes: BlockNode[] = [];
  let maxRows = 0;
  for (const l of layerIds) maxRows = Math.max(maxRows, layers.get(l)!.length);

  const columnH = (n: number) => n * BH + (n - 1) * ROW_GAP;
  const contentH = Math.max(...layerIds.map((l) => columnH(layers.get(l)!.length)));
  const pageH = contentH + BMARGIN * 2;
  const centerY = BMARGIN + contentH / 2;

  let x = BMARGIN;
  for (const l of layerIds) {
    const list = layers.get(l)!.sort(
      (a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.label.localeCompare(b.label),
    );
    let y = centerY - columnH(list.length) / 2;
    for (const b of list) {
      nodes.push({
        id: b.id,
        label: b.label,
        kind: b.kind,
        refs: b.refs,
        layer: l,
        x,
        y,
        w: BW,
        h: BH,
      });
      y += BH + ROW_GAP;
    }
    x += BW + LAYER_GAP;
  }

  return {
    nodes,
    edges,
    width: Math.max(x - LAYER_GAP + BMARGIN, 520),
    height: Math.max(pageH, 260),
  };
}
