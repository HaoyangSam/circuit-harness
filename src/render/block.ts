import type { BlockLayout, BlockNode } from "../layout/block.js";
import type { DesignModel } from "../model.js";
import { esc } from "./schematic.js";

const KIND_COLOR: Record<string, string> = {
  power: "#B45309",
  connector: "#475569",
  mcu: "#1D4ED8",
  interface: "#0F766E",
  sensor: "#7C3AED",
  driver: "#B42318",
  other: "#6B7280",
};

const KIND_TEXT: Record<string, string> = {
  power: "电源",
  connector: "接口",
  mcu: "主控",
  interface: "通信",
  sensor: "传感",
  driver: "驱动",
  other: "其他",
};

const INK = "#1F2937";
const MUTED = "#6B7280";
const PAPER = "#FFFFFF";
const FILL = "#FAFAF9";

function drawNode(n: BlockNode): string {
  const color = KIND_COLOR[n.kind] ?? KIND_COLOR.other;
  const sub = n.refs.length ? `${KIND_TEXT[n.kind] ?? "模块"} · ${n.refs.length} 个器件` : (KIND_TEXT[n.kind] ?? "模块");
  const refLine = n.refs.slice(0, 4).join(" / ") + (n.refs.length > 4 ? " …" : "");
  return `<g>
  <rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="8" fill="${FILL}" stroke="#D6D3D1" stroke-width="1"/>
  <rect x="${n.x}" y="${n.y + 10}" width="4" height="${n.h - 20}" rx="2" fill="${color}"/>
  <text x="${n.x + 18}" y="${n.y + 28}" font-size="15" font-weight="600" fill="${INK}">${esc(n.label)}</text>
  <text x="${n.x + 18}" y="${n.y + 46}" font-size="11" fill="${MUTED}">${esc(sub)}</text>
  ${refLine ? `<text x="${n.x + 18}" y="${n.y + 60}" font-size="10" fill="${color}" font-family="ui-monospace, Menlo, monospace">${esc(refLine)}</text>` : ""}
</g>`;
}

export function renderBlock(model: DesignModel, layout: BlockLayout): string {
  const { width: W, height: H, nodes, edges } = layout;
  const byId = new Map(nodes.map((n) => [n.id, n]));

  const paths = edges
    .map((e) => {
      const a = byId.get(e.from);
      const b = byId.get(e.to);
      if (!a || !b) return "";
      const x1 = a.x + a.w;
      const y1 = a.y + a.h / 2;
      const x2 = b.x;
      const y2 = b.y + b.h / 2;
      const marker = e.arrow === "none" ? "" : ' marker-end="url(#arrow)"';
      const markerStart = e.arrow === "both" ? ' marker-start="url(#arrowStart)"' : "";
      if (b.x <= a.x) {
        // 回流：从底部绕行
        const yb = Math.max(a.y + a.h, b.y + b.h) + 46;
        const d = `M ${a.x + a.w / 2} ${a.y + a.h} C ${a.x + a.w / 2} ${yb} ${b.x + b.w / 2} ${yb} ${b.x + b.w / 2} ${b.y + b.h}`;
        return `<path d="${d}" fill="none" stroke="#9CA3AF" stroke-width="1.4"${marker}/>`;
      }
      const mx = (x1 + x2) / 2;
      const d = `M ${x1} ${y1} C ${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`;
      return `<path d="${d}" fill="none" stroke="#9CA3AF" stroke-width="1.4"${marker}${markerStart}/>`;
    })
    .join("");

  const labels = edges
    .map((e) => {
      if (!e.label) return "";
      const a = byId.get(e.from);
      const b = byId.get(e.to);
      if (!a || !b || b.x <= a.x) return "";
      const mx = (a.x + a.w + b.x) / 2;
      const my = (a.y + a.h / 2 + b.y + b.h / 2) / 2 - 8;
      const w = Math.max(52, e.label.length * 7 + 16);
      return `<g><rect x="${mx - w / 2}" y="${my - 11}" width="${w}" height="20" rx="10" fill="#FFFFFF" stroke="#E5E7EB"/><text x="${mx}" y="${my + 3}" font-size="11" fill="${MUTED}" text-anchor="middle">${esc(e.label)}</text></g>`;
    })
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="Inter, 'PingFang SC', system-ui, sans-serif">
<defs>
  <marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto"><path d="M1 1 L7 4 L1 7 Z" fill="#9CA3AF"/></marker>
  <marker id="arrowStart" viewBox="0 0 8 8" refX="1" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto"><path d="M7 1 L1 4 L7 7 Z" fill="#9CA3AF"/></marker>
</defs>
<rect x="0" y="0" width="${W}" height="${H}" fill="${PAPER}"/>
<text x="${W - 24}" y="${H - 18}" text-anchor="end" font-size="11" fill="${MUTED}">${esc(model.design.meta.name)} · 系统框图</text>
${paths}
${labels}
${nodes.map(drawNode).join("")}
</svg>`;
}
