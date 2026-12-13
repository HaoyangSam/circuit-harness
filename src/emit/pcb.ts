import type { DesignModel } from "../model.js";
import type { LayoutConstraint } from "../ir/schema.js";

/**
 * PCB 布局输入：把 IR 的器件与网络整理成 pcbnew 能直接吃的规格。
 * 封装名一律用 KiCad 官方库命名，焊盘由 KiCad 库提供，不自己画。
 */
export interface PcbSpec {
  width: number;
  components: Array<{
    ref: string;
    footprint: string;
    pads: Record<string, string>;
  }>;
  /** layoutHints.constraints：布局约束，由 pcb_layout.py 执行并复核 */
  constraints: LayoutConstraint[];
}

/** 粗略估算板宽：按器件数量扩容，避免一列排到底 */
export function buildPcbSpec(model: DesignModel): PcbSpec {
  const n = model.components.length;
  const width = n <= 12 ? 70 : n <= 25 ? 90 : 120;

  const components = model.components
    .slice()
    .sort((a, b) => {
      // 大器件先排：引脚多的靠前，保证核心 IC 落在板中央
      const d = b.part.pins.length - a.part.pins.length;
      return d !== 0 ? d : a.ref.localeCompare(b.ref, "en");
    })
    .map((c) => {
      const pads: Record<string, string> = {};
      for (const pin of c.part.pins) {
        const nets = model.pinToNets.get(`${c.ref}:${pin.num}`);
        if (nets && nets[0]) pads[pin.num] = nets[0];
      }
      return { ref: c.ref, footprint: c.footprint, pads };
    });

  return { width, components, constraints: model.design.layoutHints?.constraints ?? [] };
}
