import type { EpruPad } from "./epru.js";

/**
 * 立创EDA 封装焊盘表（单位 mil，1 单位 = 0.0254mm）。
 *
 * 键是器件库里的 KiCad 封装名（src/library/parts.ts），值是立创 FOOTPRINT 文档
 * 需要的焊盘。焊盘编号必须与 PartDef.pins 的 num 一致，否则转 PCB 时会缺焊盘。
 *
 * source 标注每个焊盘数据的来源，避免把没核对过的尺寸当成事实：
 *   verified        —— 已在立创EDA 中导入并跑过 DRC 的尺寸（v2 最小切片）
 *   lceda-sample    —— 从真实立创工程（Pebby-Player）里同型号封装抄下来的尺寸
 *   kicad-standard  —— 按 KiCad 官方封装库的标准尺寸换算成 mil，尚未在立创核对
 *   derived         —— 由同系列已核验尺寸按 2.54mm 间距推出
 */

export type FootprintSource = "verified" | "lceda-sample" | "kicad-standard" | "derived";

export interface FootprintGeom {
  /** 立创封装名，写进 FOOTPRINT 文档标题与 DEVICE.FootprintName */
  name: string;
  source: FootprintSource;
  pads: EpruPad[];
}

const TOP = 1;
const MULTI = 12;

/** 0603 通用（电阻/电容/电感）焊盘 */
const SMD_0603 = { w: 35.43, h: 37.4, dx: 32.48 };
/** 0805 通用（电容/LED）焊盘 */
const SMD_0805 = { w: 39.37, h: 57.09, dx: 37.4 };

function twoPad(name: string, source: FootprintSource, w: number, h: number, dx: number): FootprintGeom {
  return {
    name,
    source,
    pads: [
      { number: "1", x: -dx, y: 0, w, h, shape: "RECT", layerId: TOP },
      { number: "2", x: dx, y: 0, w, h, shape: "RECT", layerId: TOP },
    ],
  };
}

/** 2.54mm 单排排针：焊盘沿 Y 排列，孔 1.0mm */
function pinHeader(name: string, count: number, source: FootprintSource): FootprintGeom {
  const pads: EpruPad[] = [];
  for (let i = 0; i < count; i++) {
    pads.push({
      number: String(i + 1),
      x: 0,
      y: (i - (count - 1) / 2) * 100,
      w: 67,
      h: 67,
      shape: "ELLIPSE",
      hole: { w: 39.37, h: 39.37 },
      layerId: MULTI,
    });
  }
  return { name, source, pads };
}

/**
 * LQFP-48 7x7 P0.5：KiCad 官方尺寸换算。
 * 每边 12 脚，焊盘 0.3×1.475mm，焊盘中心距本体中心 4.1625mm，脚间距 0.5mm。
 * 编号按 QFP 标准：1 起于左上角，逆时针（左列自上而下 → 下边 → 右边 → 上边）。
 */
function lqfp48(): FootprintGeom {
  const pads: EpruPad[] = [];
  const c = 163.877; // 4.1625mm
  const edge = 108.268; // 2.75mm
  const pitch = 19.685; // 0.5mm
  const w = 11.811; // 0.3mm
  const len = 58.071; // 1.475mm
  for (let i = 0; i < 12; i++) {
    pads.push({ number: String(i + 1), x: -c, y: -edge + i * pitch, w: len, h: w, shape: "OVAL", layerId: TOP });
    pads.push({ number: String(i + 13), x: -edge + i * pitch, y: c, w: w, h: len, shape: "OVAL", layerId: TOP });
    pads.push({ number: String(i + 25), x: c, y: edge - i * pitch, w: len, h: w, shape: "OVAL", layerId: TOP });
    pads.push({ number: String(i + 37), x: edge - i * pitch, y: -c, w: w, h: len, shape: "OVAL", layerId: TOP });
  }
  return { name: "LQFP-48-7X7-P0.5", source: "kicad-standard", pads };
}

const SOT223: FootprintGeom = {
  name: "SOT-223-3",
  source: "kicad-standard",
  // 三个引脚在左，散热片在右；散热片与 2 脚同号（AMS1117 的 2 脚就是 VOUT）
  pads: [
    { number: "1", x: -124.02, y: -90.55, w: 78.74, h: 59.06, shape: "RECT", layerId: TOP },
    { number: "3", x: -124.02, y: 90.55, w: 78.74, h: 59.06, shape: "RECT", layerId: TOP },
    { number: "2", x: -124.02, y: 0, w: 78.74, h: 59.06, shape: "RECT", layerId: TOP },
    { number: "2", x: 124.02, y: 0, w: 78.74, h: 149.61, shape: "RECT", layerId: TOP },
  ],
};

/** 3.2×2.5mm 四脚贴片晶振，尺寸取自真实立创工程（CRYSTAL-SMD_4P-L3.2-W2.5-BL） */
const CRYSTAL_3225: FootprintGeom = {
  name: "CRYSTAL-3225-4P",
  source: "lceda-sample",
  pads: [
    { number: "1", x: -43.31, y: -33.465, w: 55.118, h: 47.244, shape: "RECT", layerId: TOP },
    { number: "2", x: 43.31, y: -33.465, w: 55.118, h: 47.244, shape: "RECT", layerId: TOP },
    { number: "3", x: 43.31, y: 33.465, w: 55.118, h: 47.244, shape: "RECT", layerId: TOP },
    { number: "4", x: -43.31, y: 33.465, w: 55.118, h: 47.244, shape: "RECT", layerId: TOP },
  ],
};

/** 4.5×2.15 四脚贴片轻触开关，尺寸取自真实立创工程（SW-SMD_4P-L4.2-W3.2-P2.15-LS4.6） */
const SW_4P: FootprintGeom = {
  name: "SW-4P-4.5X2.15",
  source: "lceda-sample",
  pads: [
    { number: "1", x: -88.58, y: 42.32, w: 27.559, h: 39.37, shape: "RECT", layerId: TOP },
    { number: "2", x: 88.58, y: 42.32, w: 27.559, h: 39.37, shape: "RECT", layerId: TOP },
    { number: "4", x: 88.58, y: -42.32, w: 27.559, h: 39.37, shape: "RECT", layerId: TOP },
    { number: "3", x: -88.58, y: -42.32, w: 27.559, h: 39.37, shape: "RECT", layerId: TOP },
  ],
};

const TABLE = new Map<string, FootprintGeom>(
  [
    // 0402：v2 切片实测尺寸
    twoPad("R0402", "verified", 22.27, 21.26, 17.04),
    twoPad("C0402", "verified", 22.27, 23.62, 17.04),
    // 0603 / 0805：KiCad 标准尺寸换算
    twoPad("R0603", "kicad-standard", SMD_0603.w, SMD_0603.h, SMD_0603.dx),
    twoPad("C0603", "kicad-standard", SMD_0603.w, SMD_0603.h, SMD_0603.dx),
    twoPad("L0603", "kicad-standard", SMD_0603.w, SMD_0603.h, SMD_0603.dx),
    twoPad("C0805", "kicad-standard", SMD_0805.w, SMD_0805.h, SMD_0805.dx),
    twoPad("LED0805", "kicad-standard", SMD_0805.w, SMD_0805.h, SMD_0805.dx),
    // SOD-123：焊盘 0.9×1.2mm，中心距 ±1.65mm
    twoPad("SOD123", "kicad-standard", 35.43, 47.24, 64.96),
    // 排针：1x2 为实测，1x4 按 100mil 间距推出
    pinHeader("HDR-TH_1X2-P2.54", 2, "verified"),
    pinHeader("HDR-TH_1X4-P2.54", 4, "derived"),
  ].map((fp): [string, FootprintGeom] => [fp.name, fp]),
);

// 大封装单独注册，避免和参数化的小封装混在一张表里
for (const fp of [lqfp48(), SOT223, CRYSTAL_3225, SW_4P]) TABLE.set(fp.name, fp);

/** KiCad 封装名 → 立创焊盘表；没覆盖的封装直接报错，不猜尺寸 */
const BY_KICAD_NAME: Record<string, string> = {  "Resistor_SMD:R_0402_1005Metric": "R0402",
  "Capacitor_SMD:C_0402_1005Metric": "C0402",
  "Resistor_SMD:R_0603_1608Metric": "R0603",
  "Capacitor_SMD:C_0603_1608Metric": "C0603",
  "Inductor_SMD:L_0603_1608Metric": "L0603",
  "Capacitor_SMD:C_0805_2012Metric": "C0805",
  "LED_SMD:LED_0805_2012Metric": "LED0805",
  "Diode_SMD:D_SOD-123": "SOD123",
  "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical": "HDR-TH_1X2-P2.54",
  "Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical": "HDR-TH_1X4-P2.54",
  "Package_QFP:LQFP-48_7x7mm_P0.5mm": "LQFP-48-7X7-P0.5",
  "Package_TO_SOT_SMD:SOT-223-3_TabPin2": "SOT-223-3",
  "Crystal:Crystal_SMD_3225-4Pin_3.2x2.5mm": "CRYSTAL-3225-4P",
  "Button_Switch_SMD:SW_SPST_PTS645Sx43SMTR92": "SW-4P-4.5X2.15",
};

export function footprintFor(kicadName: string): FootprintGeom {
  const lcedaName = BY_KICAD_NAME[kicadName];
  const geom = lcedaName ? TABLE.get(lcedaName) : undefined;
  if (!geom) {
    throw new Error(
      `封装 ${kicadName} 还没有立创焊盘表：先在 src/emit/footprints.ts 里补上焊盘尺寸（按立创库或数据手册核对），不要猜`,
    );
  }
  return geom;
}

/** 当前已覆盖的 KiCad 封装名，供 CLI 提示 */
export function coveredFootprints(): string[] {
  return Object.keys(BY_KICAD_NAME);
}
