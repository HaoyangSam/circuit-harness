/**
 * BoardIR：板级中间表示（v1）。
 *
 * 目标只有一个：让“读板、检查、修板、写回”都围绕同一份数据，而不是每个
 * 工具各自解析 .epro2 / .kicad_pcb。当前先覆盖出板需要的几何与制造字段：
 *
 *   board     板框、层数、厚度、圆角
 *   components 器件位号、封装、位置、旋转、正反面、焊盘
 *   tracks    铜走线
 *   vias      过孔
 *   pours     铺铜轮廓
 *   nets      网络名
 *
 * 单位统一 mm；角度统一度；坐标原点统一为板框左上角，X 向右、Y 向下。
 * 适配器负责把 KiCad / 立创的坐标系转换到这套约定，算法层不再关心来源。
 */

export type BoardSide = "top" | "bottom";

/**
 * BoardIR 的契约版本，必须与 tools/kicad_pcb_ir.py 的 SCHEMA 逐字一致。
 * 两端各写一份字符串，靠 scripts/contract-check.ts 对账——改一边不改另一边会红。
 */
export const BOARD_IR_SCHEMA = "circuit-harness/board-ir@1" as const;

export interface BoardPoint {
  x: number;
  y: number;
}

export interface BoardPad {
  number: string;
  /** 相对器件原点的焊盘中心，mm */
  x: number;
  y: number;
  width: number;
  height: number;
  shape: "rect" | "ellipse" | "oval";
  /** 焊盘自身旋转角，度；绝大多数是 0，QFP 两侧才是 90 */
  angle: number;
  /** 通孔孔径，mm；贴片焊盘不填 */
  drill?: { width: number; height: number };
  /** 1=顶层，2=底层，12=通孔 */
  layerId: number;
  net?: string;
}

export interface BoardComponent {
  ref: string;
  value?: string;
  footprint: string;
  x: number;
  y: number;
  rotation: number;
  side: BoardSide;
  locked?: boolean;
  pads: BoardPad[];
  /** 位号文字的绝对位置/角度；用于写回时避免位号压焊盘 */
  refText?: {
    x: number;
    y: number;
    rotation: number;
    visible: boolean;
    layerId: number;
    height: number;
    /** 位号文字的外接框，mm；写回时用来判断会不会压到焊盘 */
    box?: { x: number; y: number; w: number; h: number };
  };
}

export interface BoardTrack {
  net: string;
  /** 1=顶层，2=底层，3..=内层 */
  layerId: number;
  width: number;
  start: BoardPoint;
  end: BoardPoint;
}

export interface BoardVia {
  net: string;
  x: number;
  y: number;
  diameter: number;
  drill: number;
}

export interface BoardPour {
  net: string;
  layerId: number;
  /** 多边形外轮廓，mm */
  outline: BoardPoint[];
  /**
   * 实际填充出来的铜岛，每项是一个多边形，mm。
   * 铺铜"框在、铜没了"就是这个字段为空——写回前必须看它，不能只看 outline。
   */
  fill?: BoardPoint[][];
}

export interface BoardIr {
  schema: typeof BOARD_IR_SCHEMA;
  units: "mm";
  title: string;
  board: {
    width: number;
    height: number;
    thickness?: number;
    cornerRadius?: number;
    /** 板框边界，mm，左上角为 0,0 */
    outline: BoardPoint[];
  };
  stackup: {
    copperLayers: number;
    layers: Array<{ id: number; name: string; type: string }>;
  };
  components: BoardComponent[];
  tracks: BoardTrack[];
  vias: BoardVia[];
  pours: BoardPour[];
  nets: string[];
  source?: {
    kind: "kicad" | "epro2" | "other";
    path?: string;
    /** 源文件里的坐标范围，便于排查坐标系转换 */
    bbox?: { x: number; y: number; width: number; height: number };
  };
  warnings?: string[];
}

export function emptyBoardIr(title = "board"): BoardIr {
  return {
    schema: BOARD_IR_SCHEMA,
    units: "mm",
    title,
    board: { width: 0, height: 0, outline: [] },
    stackup: { copperLayers: 2, layers: [] },
    components: [],
    tracks: [],
    vias: [],
    pours: [],
    nets: [],
  };
}
