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

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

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

export interface BoardKeepout {
  /** antenna —— 无线模组天线净空区；其余 kind 保留给以后 */
  kind: string;
  /** 所属器件位号（如果有） */
  owner?: string;
  /** 禁布矩形，mm，板坐标（左上角 0,0，y 向下） */
  x: number;
  y: number;
  width: number;
  height: number;
  /** 被它挡住的东西：走线/过孔/铺铜/器件 */
  noTracks?: boolean;
  noVias?: boolean;
  noPour?: boolean;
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
  /** 禁布区（KiCad rule area）：Cu 层不许走线/打孔/铺铜 */
  keepouts?: BoardKeepout[];
  nets: string[];
  source?: {
    kind: "kicad" | "epro2" | "other";
    path?: string;
    /** 源文件字节数，与 sha256 一起用于判断这份 board-ir.json 是不是当前这块板的 */
    bytes?: number;
    /** 源文件 sha256（写回时由 tools/kicad_pcb_ir.py 计算） */
    sha256?: string;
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

/* ---------------- 来源核对：这份 board-ir.json 说的是哪块板 ---------------- */

export interface BoardFileFingerprint {
  bytes: number;
  sha256: string;
}

export function boardFingerprint(path: string): BoardFileFingerprint {
  const data = readFileSync(path);
  return { bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
}

export type BoardIrSourceStatus =
  /** 指纹一致：这份 IR 描述的就是这块板 */
  | "ok"
  /** 指纹不一致：IR 是旧板的，拿它出结论就是对着旧板说话 */
  | "stale"
  /** IR 是旧版本写的，没指纹，无从判断 */
  | "unverified"
  /** board-ir.json 本身读不出来 */
  | "no-ir"
  /** 源板文件不在 */
  | "no-board";

export interface BoardIrSourceCheck {
  status: BoardIrSourceStatus;
  /** 一句话结论，CLI 直接打印 */
  message: string;
  expected?: BoardFileFingerprint;
  actual?: BoardFileFingerprint;
}

/**
 * 核对 board-ir.json 的 `source.sha256/bytes` 与当前板文件。
 *
 * 只有 `ok` 表示"对得上"；`stale` 是硬冲突（必须拒绝）；
 * `unverified` / `no-board` 是信息不足，不能当成通过——这和规则里"数据不足，不代表通过"是同一条纪律。
 */
export function checkBoardIrSource(irPath: string, boardPath: string): BoardIrSourceCheck {
  let ir: BoardIr;
  try {
    ir = JSON.parse(readFileSync(irPath, "utf8")) as BoardIr;
  } catch {
    return { status: "no-ir", message: `读不出 ${irPath}（不是 JSON 或文件不存在）` };
  }

  const src = ir.source;
  if (!src?.sha256 || !src.bytes) {
    return {
      status: "unverified",
      message: "这份 board-ir.json 没有记录源文件指纹（旧版本生成的），无法判断是不是当前这块板",
    };
  }

  let actual: BoardFileFingerprint;
  try {
    actual = boardFingerprint(boardPath);
  } catch {
    return {
      status: "no-board",
      message: `找不到源板文件 ${boardPath}；board-ir.json 记的是 ${src.sha256.slice(0, 12)}…（${src.bytes} 字节）`,
      expected: { bytes: src.bytes, sha256: src.sha256 },
    };
  }

  const expected = { bytes: src.bytes, sha256: src.sha256 };
  if (actual.sha256 === expected.sha256 && actual.bytes === expected.bytes) {
    return { status: "ok", message: `对得上：${boardPath}（${actual.bytes} 字节）`, expected, actual };
  }
  return {
    status: "stale",
    message:
      `对不上：board-ir.json 记的是 ${expected.sha256.slice(0, 12)}…（${expected.bytes} 字节），` +
      `当前板是 ${actual.sha256.slice(0, 12)}…（${actual.bytes} 字节）——这份 IR 是旧板的`,
    expected,
    actual,
  };
}
