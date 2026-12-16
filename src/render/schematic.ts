import type { LayoutComponent, SchematicLayout } from "../layout/schematic.js";
import { MARGIN } from "../layout/schematic.js";
import { PIN_LEN } from "../library/symbols.js";
import type { DesignModel } from "../model.js";
import { buildDay } from "../util/clock.js";

const INK = "#1F2937";
const SYMBOL = "#B42318";
const WIRE = "#0F5132";
const LABEL = "#1D4ED8";
const MUTED = "#6B7280";
const PAPER = "#FFFDF8";
const FILL = "#FFF8F0";

export function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function pinLine(x1: number, y1: number, x2: number, y2: number) {
  return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" class="pin"/>`;
}

function body(kind: string, cx: number, cy: number, w: number, h: number): string {
  switch (kind) {
    case "resistor":
      return `<rect x="${cx - w / 2}" y="${cy - h / 2}" width="${w}" height="${h}" rx="2" class="body"/>`;
    case "capacitor": {
      // 两块极板，垂直于引脚方向
      const vertical = h > w;
      if (vertical) {
        return `<line x1="${cx - 13}" y1="${cy - 4}" x2="${cx + 13}" y2="${cy - 4}" class="body-line"/>
<line x1="${cx - 13}" y1="${cy + 4}" x2="${cx + 13}" y2="${cy + 4}" class="body-line"/>`;
      }
      return `<line x1="${cx - 4}" y1="${cy - 13}" x2="${cx - 4}" y2="${cy + 13}" class="body-line"/>
<line x1="${cx + 4}" y1="${cy - 13}" x2="${cx + 4}" y2="${cy + 13}" class="body-line"/>`;
    }
    case "inductor": {
      const vertical = h > w;
      if (vertical) {
        let d = `M ${cx} ${cy - h / 2}`;
        for (let i = 0; i < 3; i++) d += ` a 10 10 0 0 1 0 20`;
        return `<path d="${d}" class="body-line"/>`;
      }
      let d = `M ${cx - w / 2} ${cy}`;
      for (let i = 0; i < 3; i++) d += ` a 10 10 0 0 1 20 0`;
      return `<path d="${d}" class="body-line"/>`;
    }
    case "diode":
    case "led": {
      const vertical = h > w;
      if (vertical) {
        return `<path d="M ${cx - 10} ${cy - 4} L ${cx + 10} ${cy - 4} L ${cx} ${cy + 8} Z" class="body-fill"/>
<line x1="${cx - 10}" y1="${cy + 8}" x2="${cx + 10}" y2="${cy + 8}" class="body-line"/>
${kind === "led" ? `<path d="M ${cx + 12} ${cy - 8} l 8 -6 M ${cx + 12} ${cy - 2} l 8 -6" class="body-line"/>` : ""}`;
      }
      return `<path d="M ${cx - 10} ${cy - 8} L ${cx - 10} ${cy + 8} L ${cx + 8} ${cy} Z" class="body-fill"/>
<line x1="${cx + 8}" y1="${cy - 8}" x2="${cx + 8}" y2="${cy + 8}" class="body-line"/>
${kind === "led" ? `<path d="M ${cx - 2} ${cy - 12} l 8 -8 M ${cx + 6} ${cy - 10} l 8 -8" class="body-line"/>` : ""}`;
    }
    case "crystal":
      return `<rect x="${cx - w / 2}" y="${cy - h / 2}" width="${w}" height="${h}" rx="3" class="body"/>
<line x1="${cx - 14}" y1="${cy - 12}" x2="${cx - 14}" y2="${cy + 12}" class="body-line"/>
<line x1="${cx + 14}" y1="${cy - 12}" x2="${cx + 14}" y2="${cy + 12}" class="body-line"/>`;
    default:
      return `<rect x="${cx - w / 2}" y="${cy - h / 2}" width="${w}" height="${h}" rx="3" class="body"/>`;
  }
}

function drawComponent(lc: LayoutComponent): string {
  const { x: cx, y: cy, geom } = lc;
  const parts: string[] = [];
  const isIC = geom.pins.length > 4;

  // 引脚线与编号 / 名称
  for (const p of geom.pins) {
    const px = cx + p.x;
    const py = cy + p.y;
    const bx = cx + p.x - p.dx * PIN_LEN;
    const by = cy + p.y - p.dy * PIN_LEN;
    parts.push(pinLine(bx, by, px, py));

    if (p.side === "left") {
      if (p.name && p.name !== "~") {
        parts.push(
          `<text class="pinname" x="${bx + 6}" y="${by + 3.5}" text-anchor="start">${esc(p.name)}</text>`,
        );
      }
      parts.push(
        `<text class="pinnum" x="${px + 6}" y="${py - 4}" text-anchor="start">${esc(p.num)}</text>`,
      );
    } else if (p.side === "right") {
      if (p.name && p.name !== "~") {
        parts.push(
          `<text class="pinname" x="${bx - 6}" y="${by + 3.5}" text-anchor="end">${esc(p.name)}</text>`,
        );
      }
      parts.push(
        `<text class="pinnum" x="${px - 6}" y="${py - 4}" text-anchor="end">${esc(p.num)}</text>`,
      );
    } else if (p.side === "top") {
      parts.push(
        `<text class="pinnum" x="${px + 4}" y="${py + 12}" text-anchor="start">${esc(p.num)}</text>`,
      );
    } else {
      parts.push(
        `<text class="pinnum" x="${px + 4}" y="${py - 6}" text-anchor="start">${esc(p.num)}</text>`,
      );
    }
  }

  parts.push(body(geom.kind, cx, cy, geom.w, geom.h));

  // 位号与参数
  const tall = geom.h > geom.w && geom.pins.length <= 2;
  if (tall) {
    parts.push(
      `<text class="ref" x="${cx + geom.w / 2 + 8}" y="${cy - 2}" text-anchor="start">${esc(lc.ref)}</text>`,
    );
    if (lc.comp.value) {
      parts.push(
        `<text class="val" x="${cx + geom.w / 2 + 8}" y="${cy + 12}" text-anchor="start">${esc(lc.comp.value)}</text>`,
      );
    }
  } else {
    parts.push(
      `<text class="ref" x="${cx}" y="${cy - geom.h / 2 - 8}" text-anchor="middle">${esc(lc.ref)}</text>`,
    );
    if (lc.comp.value) {
      const valY = isIC ? cy - geom.h / 2 + 18 : cy + geom.h / 2 + 15;
      parts.push(
        `<text class="val" x="${isIC ? cx : cx}" y="${valY}" text-anchor="middle">${esc(lc.comp.value)}</text>`,
      );
    }
  }
  return `<g>${parts.join("")}</g>`;
}

function angleFor(dx: number, dy: number): number {
  if (dy > 0) return 0;
  if (dy < 0) return 180;
  if (dx > 0) return -90;
  return 90;
}

function drawFlag(f: SchematicLayout["flags"][number]): string {
  const a = angleFor(f.dx, f.dy);
  const g: string[] = [];
  g.push(`<g transform="translate(${f.x} ${f.y}) rotate(${a})">`);
  if (f.cls === "ground") {
    g.push(`<line x1="0" y1="0" x2="0" y2="10" class="wire"/>`);
    g.push(`<line x1="-11" y1="10" x2="11" y2="10" class="wire"/>`);
    g.push(`<line x1="-7" y1="14" x2="7" y2="14" class="wire"/>`);
    g.push(`<line x1="-3" y1="18" x2="3" y2="18" class="wire"/>`);
  } else {
    g.push(`<line x1="0" y1="0" x2="0" y2="16" class="wire"/>`);
    g.push(`<path d="M -6 10 L 0 2 L 6 10" class="wire" fill="none"/>`);
  }
  g.push(`</g>`);

  let tx = f.x;
  let ty = f.y;
  let anchor = "middle";
  if (f.dy > 0) ty += 34;
  else if (f.dy < 0) ty -= 24;
  else if (f.dx > 0) {
    tx += 26;
    ty += 4;
    anchor = "start";
  } else {
    tx -= 26;
    ty += 4;
    anchor = "end";
  }
  g.push(
    `<text class="netlabel" x="${tx}" y="${ty}" text-anchor="${anchor}">${esc(f.label)}</text>`,
  );
  return g.join("");
}

export interface SheetCaption {
  name: string;
  index: number;
  total: number;
}

export function renderSchematic(
  model: DesignModel,
  layout: SchematicLayout,
  sheet?: SheetCaption,
): string {
  const { width: W, height: H } = layout;

  const wires = layout.wires
    .map((w) => {
      const d = w.points.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x} ${p.y}`).join(" ");
      return `<path d="${d}" class="wire"/>`;
    })
    .join("");

  const junctions = layout.junctions
    .map((j) => `<circle cx="${j.x}" cy="${j.y}" r="3" fill="${WIRE}"/>`)
    .join("");

  const labels = layout.labels
    .map((l) => {
      const anchor = l.side === "right" ? "start" : "end";
      const lx = l.side === "right" ? l.x + 2 : l.x - 2;
      return `<g><line x1="${l.x}" y1="${l.y}" x2="${l.x + (l.side === "right" ? 6 : -6)}" y2="${l.y}" class="wire"/><text class="netlabel" x="${lx + (l.side === "right" ? 6 : -6)}" y="${l.y + 3.5}" text-anchor="${anchor}">${esc(l.net)}</text></g>`;
    })
    .join("");

  const flags = layout.flags.map(drawFlag).join("");
  const comps = layout.components.map(drawComponent).join("");

  const today = buildDay();
  const titleBlockW = 300;
  const titleBlockH = 78;
  const H2 = H + 110;
  const tbX = W - MARGIN / 2 - titleBlockW;
  const tbY = H2 - 24 - titleBlockH;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H2}" width="${W}" height="${H2}" font-family="Inter, 'PingFang SC', system-ui, sans-serif">
<style>
  .body { fill: ${FILL}; stroke: ${SYMBOL}; stroke-width: 1.4; }
  .body-line { fill: none; stroke: ${SYMBOL}; stroke-width: 1.4; stroke-linecap: round; stroke-linejoin: round; }
  .body-fill { fill: ${SYMBOL}; stroke: ${SYMBOL}; stroke-width: 1.2; }
  .pin { stroke: ${SYMBOL}; stroke-width: 1.2; }
  .wire { fill: none; stroke: ${WIRE}; stroke-width: 1.4; stroke-linejoin: round; stroke-linecap: round; }
  .ref { fill: ${SYMBOL}; font-size: 12px; font-weight: 600; }
  .val { fill: ${MUTED}; font-size: 10px; }
  .pinname { fill: ${INK}; font-size: 9.5px; }
  .pinnum { fill: ${MUTED}; font-size: 8px; font-family: ui-monospace, Menlo, Consolas, monospace; }
  .netlabel { fill: ${LABEL}; font-size: 10px; font-weight: 500; }
  .title { fill: ${INK}; font-size: 13px; font-weight: 600; }
  .sub { fill: ${MUTED}; font-size: 10px; }
  .tbline { stroke: ${INK}; stroke-width: 0.8; fill: none; }
</style>
<rect x="0" y="0" width="${W}" height="${H2}" fill="${PAPER}"/>
<rect x="${MARGIN / 3}" y="${MARGIN / 3}" width="${W - (MARGIN / 3) * 2}" height="${H2 - (MARGIN / 3) * 2}" fill="none" stroke="${INK}" stroke-width="1"/>
${wires}
${junctions}
${comps}
${flags}
${labels}
<g transform="translate(${tbX} ${tbY})">
  <rect x="0" y="0" width="${titleBlockW}" height="${titleBlockH}" class="tbline"/>
  <text class="title" x="10" y="20">${esc(model.design.meta.name)}</text>
  <text class="sub" x="10" y="38">${esc(model.design.requirements.title)}</text>
  <text class="sub" x="10" y="54">Rev ${model.design.meta.rev} · ${model.components.length} 器件 · ${model.nets.length} 网络${
    sheet && sheet.total > 1 ? ` · 第 ${sheet.index}/${sheet.total} 页 ${esc(sheet.name)}` : ""
  }</text>
  <text class="sub" x="10" y="69">${today} · circuit-harness</text>
</g>
</svg>`;
}

/** 从整页 SVG 里裁出一块放大图，用于复刻手册的分步截图 */
export function cropSvg(svg: string, box: { x: number; y: number; w: number; h: number }): string {
  return svg
    .replace(/viewBox="[^"]*"/, `viewBox="${box.x} ${box.y} ${box.w} ${box.h}"`)
    .replace(/width="\d+"/, `width="${box.w}"`)
    .replace(/height="\d+"/, `height="${box.h}"`);
}
