import type { Issue } from "../ir/issues.js";
import type { SchematicLayout } from "../layout/schematic.js";

interface Rect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

function overlaps(a: Rect, b: Rect, pad = 0): boolean {
  return !(a.x2 + pad < b.x1 || b.x2 + pad < a.x1 || a.y2 + pad < b.y1 || b.y2 + pad < a.y1);
}

/** 线段与矩形相交（含穿过） */
function segmentHitsRect(p: { x: number; y: number }, q: { x: number; y: number }, r: Rect): boolean {
  const inside = (pt: { x: number; y: number }) =>
    pt.x > r.x1 && pt.x < r.x2 && pt.y > r.y1 && pt.y < r.y2;
  if (inside(p) || inside(q)) return true;

  const edges: Array<[number, number, number, number]> = [
    [r.x1, r.y1, r.x2, r.y1],
    [r.x2, r.y1, r.x2, r.y2],
    [r.x2, r.y2, r.x1, r.y2],
    [r.x1, r.y2, r.x1, r.y1],
  ];
  const cross = (
    a: { x: number; y: number },
    b: { x: number; y: number },
    c: { x: number; y: number },
    d: { x: number; y: number },
  ) => {
    const d1 = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    const d2 = (b.x - a.x) * (d.y - a.y) - (b.y - a.y) * (d.x - a.x);
    const d3 = (d.x - c.x) * (a.y - c.y) - (d.y - c.y) * (a.x - c.x);
    const d4 = (d.x - c.x) * (b.y - c.y) - (d.y - c.y) * (b.x - c.x);
    return d1 * d2 < 0 && d3 * d4 < 0;
  };
  return edges.some(([x1, y1, x2, y2]) =>
    cross(p, q, { x: x1, y: y1 }, { x: x2, y: y2 }),
  );
}

/** 渲染图视觉复检：器件重叠、走线穿过器件本体 */
export function checkLayout(layout: SchematicLayout): Issue[] {
  const issues: Issue[] = [];

  const boxes = layout.components.map((c) => ({
    ref: c.ref,
    box: {
      x1: c.x - c.geom.w / 2,
      y1: c.y - c.geom.h / 2,
      x2: c.x + c.geom.w / 2,
      y2: c.y + c.geom.h / 2,
    } satisfies Rect,
  }));

  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      if (overlaps(boxes[i].box, boxes[j].box, 4)) {
        issues.push({
          code: "VIS001",
          severity: "warning",
          title: "器件符号重叠",
          detail: `${boxes[i].ref} 与 ${boxes[j].ref} 的符号在图上互相遮挡`,
          anchor: { ref: boxes[i].ref },
          hint: "调整分区或减少同区器件密度",
        });
      }
    }
  }

  for (const w of layout.wires) {
    for (let k = 0; k < w.points.length - 1; k++) {
      const p = w.points[k];
      const q = w.points[k + 1];
      for (const b of boxes) {
        const shrink: Rect = {
          x1: b.box.x1 + 3,
          y1: b.box.y1 + 3,
          x2: b.box.x2 - 3,
          y2: b.box.y2 - 3,
        };
        if (segmentHitsRect(p, q, shrink)) {
          issues.push({
            code: "VIS002",
            severity: "warning",
            title: "走线穿过器件本体",
            detail: `网络 ${w.net} 的走线穿过了 ${b.ref} 的符号`,
            anchor: { net: w.net, ref: b.ref },
            hint: "增加列间距或把该网络改为网络标签连接",
          });
          break;
        }
      }
    }
  }

  return issues;
}
