import type { EpruPad } from "./epru.js";
import { IMPORTED_FOOTPRINTS } from "../library/imported-footprints.js";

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

/**
 * 封装自带的禁布区（mm）。坐标系与 KiCad 的 .kicad_mod 一致：
 * 原点 = 器件位置，X 向右、Y 向下（布局器全程 rotation=0，贴板时直接平移即可）。
 *   antenna —— 无线模组的板载天线区，下面不许有铜皮/走线/过孔/器件
 */
export interface FootprintKeepout {
  kind: "antenna";
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface FootprintGeom {
  /** 立创封装名，写进 FOOTPRINT 文档标题与 DEVICE.FootprintName */
  name: string;
  source: FootprintSource;
  pads: EpruPad[];
  /** 板载天线等需要净空的区域 */
  keepouts?: FootprintKeepout[];
}

/**
 * 无线模组 → 天线禁布区。
 *
 * 数据不是估的：KiCad 官方 RF_Module.pretty/ESP32-C3-WROOM-02.kicad_mod 的 F.Fab
 * 外形折线在 y=-6.5 把模组分成上下两段，模组顶边在 y=-13.1、左右各 ±9；
 * 上段 18×6.6mm 就是板载 PCB 天线（Espressif 手册里天线区=模组顶端 6.6mm）。
 * 换成实际坐标：x∈[-9,9]、y∈[-13.1,-6.5]。
 *
 * 按名字匹配（立创样本名形如 BULETM-SMD_ESPRESSIF_ESP32-C3-WROOM-02-N4-4MB）。
 * 注意 -02U / -02U-N4 是 IPEX 外置天线座版，名字里也含 ESP32-C3-WROOM-02，要排除。
 */
const RF_KEEPOUTS: Array<{ match: RegExp; keepouts: FootprintKeepout[] }> = [
  {
    match: /ESP32-C3-WROOM-02(?!U)/,
    keepouts: [{ kind: "antenna", x0: -9, y0: -13.1, x1: 9, y1: -6.5 }],
  },
];

/** 按封装名查天线禁布区（KiCad 官方名 / 立创名都能命中）；没有就返回空表 */
export function rfKeepoutsFor(name: string): FootprintKeepout[] {
  const out: FootprintKeepout[] = [];
  for (const r of RF_KEEPOUTS) if (r.match.test(name)) out.push(...r.keepouts);
  return out;
}

function withKeepouts(geom: FootprintGeom): FootprintGeom {
  const k = rfKeepoutsFor(geom.name);
  return k.length ? { ...geom, keepouts: k } : geom;
}

const TOP = 1;
const MULTI = 12;

/** 0603 通用（电阻/电容/电感）焊盘：还没有在真实工程里核对的默认值 */
const SMD_0603 = { w: 35.43, h: 37.4, dx: 32.48 };
/** 0805 通用（电容/LED）焊盘：还没有在真实工程里核对的默认值 */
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

/**
 * 4.5×2.15 四脚贴片轻触开关，尺寸取自真实立创工程（SW-SMD_4P-L4.2-W3.2-P2.15-LS4.6）。
 * 物理上 1/2 是同一个触点、3/4 是另一个触点；符号只画 1、3 两脚，
 * 所以焊盘号也复用 1/3，否则立创转 PCB 会报「焊盘没有对应引脚：2、4」。
 */
const SW_4P: FootprintGeom = {
  name: "SW-4P-4.5X2.15",
  source: "lceda-sample",
  pads: [
    { number: "1", x: -88.58, y: 42.32, w: 27.559, h: 39.37, shape: "RECT", layerId: TOP },
    { number: "1", x: 88.58, y: 42.32, w: 27.559, h: 39.37, shape: "RECT", layerId: TOP },
    { number: "3", x: 88.58, y: -42.32, w: 27.559, h: 39.37, shape: "RECT", layerId: TOP },
    { number: "3", x: -88.58, y: -42.32, w: 27.559, h: 39.37, shape: "RECT", layerId: TOP },
  ],
};

/* ---------- 下面几个多脚封装都取自真实立创工程里的同型号器件 ---------- */

/** SOT-23-3（Pebby 工程里的 CJ3401 / SS8050 封装）：1、2 在右，3 在左 */
const SOT23_3: FootprintGeom = {
  name: "SOT-23-3",
  source: "lceda-sample",
  pads: [
    { number: "1", x: 48.625, y: -37.4, w: 42.126, h: 23.622, shape: "RECT", layerId: TOP },
    { number: "2", x: 48.625, y: 37.4, w: 42.126, h: 23.622, shape: "RECT", layerId: TOP },
    { number: "3", x: -48.625, y: 0, w: 42.126, h: 23.622, shape: "RECT", layerId: TOP },
  ],
};

/** SOT-23-5（Pebby 工程里的 ME6212C33M5G 封装）：1~3 在下排，4、5 在上排 */
const SOT23_5: FootprintGeom = {
  name: "SOT-23-5",
  source: "lceda-sample",
  pads: [
    { number: "1", x: -37.4, y: -45.42, w: 19.291, h: 45.551, shape: "RECT", layerId: TOP },
    { number: "2", x: 0, y: -45.42, w: 19.291, h: 45.551, shape: "RECT", layerId: TOP },
    { number: "3", x: 37.4, y: -45.42, w: 19.291, h: 45.551, shape: "RECT", layerId: TOP },
    { number: "4", x: 37.4, y: 45.42, w: 19.291, h: 46.26, shape: "RECT", layerId: TOP },
    { number: "5", x: -37.4, y: 45.42, w: 19.291, h: 46.26, shape: "RECT", layerId: TOP },
  ],
};

/** SOT-23-6（Pebby 工程里的 TP4057 / USBLC6 封装）：1~3 在右，4~6 在左 */
const SOT23_6: FootprintGeom = {
  name: "SOT-23-6",
  source: "lceda-sample",
  pads: [
    { number: "1", x: 53.15, y: -37.4, w: 43.307, h: 23.622, shape: "RECT", layerId: TOP },
    { number: "2", x: 53.15, y: 0, w: 43.307, h: 23.622, shape: "RECT", layerId: TOP },
    { number: "3", x: 53.15, y: 37.4, w: 43.307, h: 23.622, shape: "RECT", layerId: TOP },
    { number: "4", x: -53.15, y: 37.4, w: 43.307, h: 23.622, shape: "RECT", layerId: TOP },
    { number: "5", x: -53.15, y: 0, w: 43.307, h: 23.622, shape: "RECT", layerId: TOP },
    { number: "6", x: -53.15, y: -37.4, w: 43.307, h: 23.622, shape: "RECT", layerId: TOP },
  ],
};

/**
 * USB-C 16P 母座（Pebby 工程里的 TYPE-C 16PIN 2MD(073) / C2765186）。
 * 编号 1~12 对应 A1B12 … B1A12，13/14 是两侧固定脚（各占两个焊盘）。
 */
const USB_C_16P: FootprintGeom = {
  name: "USB-C-16P",
  source: "lceda-sample",
  pads: [
    { number: "1", x: -125.985, y: 93.505, w: 21.654, h: 43.307, shape: "RECT", layerId: TOP },
    { number: "2", x: -94.485, y: 93.505, w: 21.654, h: 43.307, shape: "RECT", layerId: TOP },
    { number: "3", x: -68.895, y: 93.505, w: 11.811, h: 43.307, shape: "RECT", layerId: TOP },
    { number: "4", x: -49.205, y: 93.505, w: 11.811, h: 43.307, shape: "RECT", layerId: TOP },
    { number: "5", x: -29.525, y: 93.505, w: 11.811, h: 43.307, shape: "RECT", layerId: TOP },
    { number: "6", x: -9.845, y: 93.505, w: 11.811, h: 43.307, shape: "RECT", layerId: TOP },
    { number: "7", x: 9.845, y: 93.505, w: 11.811, h: 43.307, shape: "RECT", layerId: TOP },
    { number: "8", x: 29.525, y: 93.505, w: 11.811, h: 43.307, shape: "RECT", layerId: TOP },
    { number: "9", x: 49.215, y: 93.505, w: 11.811, h: 43.307, shape: "RECT", layerId: TOP },
    { number: "10", x: 68.905, y: 93.505, w: 11.811, h: 43.307, shape: "RECT", layerId: TOP },
    { number: "11", x: 94.495, y: 93.505, w: 21.654, h: 43.307, shape: "RECT", layerId: TOP },
    { number: "12", x: 125.985, y: 93.505, w: 21.654, h: 43.307, shape: "RECT", layerId: TOP },
    {
      number: "13",
      x: -170.275,
      y: 71.855,
      w: 43.307,
      h: 78.74,
      shape: "OVAL",
      hole: { w: 59.055, h: 23.622 },
      layerId: MULTI,
    },
    {
      number: "14",
      x: 170.275,
      y: 71.855,
      w: 43.307,
      h: 78.74,
      shape: "OVAL",
      hole: { w: 59.056, h: 23.622 },
      layerId: MULTI,
    },
    {
      number: "13",
      x: -170.275,
      y: -93.505,
      w: 47.244,
      h: 70.866,
      shape: "OVAL",
      hole: { w: 47.244, h: 23.622 },
      layerId: MULTI,
    },
    {
      number: "14",
      x: 170.275,
      y: -93.505,
      w: 47.244,
      h: 70.866,
      shape: "OVAL",
      hole: { w: 47.244, h: 23.622 },
      layerId: MULTI,
    },
  ],
};

/**
 * USB-C 24P 母座（Mocintosh 工程里的 TYPE-C24PQCHT / C456013）。
 * A1~A12 为贴片脚，B1~B12 为通孔脚（USB3 混合座），25 是两侧固定脚。
 */
const USB_C_24P: FootprintGeom = {
  name: "USB-C-24P",
  source: "lceda-sample",
  pads: [
    { number: "A1", x: -109.8, y: 124.3, w: 10.8, h: 49.2, shape: "RECT", layerId: TOP },
    { number: "A2", x: -88.6, y: 124.3, w: 10.8, h: 49.2, shape: "RECT", layerId: TOP },
    { number: "A3", x: -68.9, y: 124.3, w: 10.8, h: 49.2, shape: "RECT", layerId: TOP },
    { number: "A4", x: -49.2, y: 124.3, w: 10.8, h: 49.2, shape: "RECT", layerId: TOP },
    { number: "A5", x: -29.5, y: 124.3, w: 10.8, h: 49.2, shape: "RECT", layerId: TOP },
    { number: "A6", x: -9.8, y: 124.3, w: 10.8, h: 49.2, shape: "RECT", layerId: TOP },
    { number: "A7", x: 9.8, y: 124.3, w: 10.8, h: 49.2, shape: "RECT", layerId: TOP },
    { number: "A8", x: 29.5, y: 124.3, w: 10.8, h: 49.2, shape: "RECT", layerId: TOP },
    { number: "A9", x: 49.2, y: 124.3, w: 10.8, h: 49.2, shape: "RECT", layerId: TOP },
    { number: "A10", x: 68.9, y: 124.3, w: 10.8, h: 49.2, shape: "RECT", layerId: TOP },
    { number: "A11", x: 88.6, y: 124.3, w: 10.8, h: 49.2, shape: "RECT", layerId: TOP },
    { number: "A12", x: 108.3, y: 124.3, w: 10.8, h: 49.2, shape: "RECT", layerId: TOP },
    { number: "B12", x: -110.2, y: 72.1, w: 23.6, h: 23.6, shape: "ELLIPSE", hole: { w: 15.7, h: 15.7 }, layerId: MULTI },
    { number: "B1", x: 110.2, y: 72.1, w: 23.6, h: 23.6, shape: "ELLIPSE", hole: { w: 15.7, h: 15.7 }, layerId: MULTI },
    { number: "B2", x: 94.5, y: 44.6, w: 23.6, h: 23.6, shape: "ELLIPSE", hole: { w: 15.7, h: 15.7 }, layerId: MULTI },
    { number: "B11", x: -94.5, y: 44.6, w: 23.6, h: 23.6, shape: "ELLIPSE", hole: { w: 15.7, h: 15.7 }, layerId: MULTI },
    { number: "B3", x: 63, y: 44.6, w: 23.6, h: 23.6, shape: "ELLIPSE", hole: { w: 15.7, h: 15.7 }, layerId: MULTI },
    { number: "B10", x: -63, y: 44.6, w: 23.6, h: 23.6, shape: "ELLIPSE", hole: { w: 15.7, h: 15.7 }, layerId: MULTI },
    { number: "B5", x: 31.5, y: 44.6, w: 23.6, h: 23.6, shape: "ELLIPSE", hole: { w: 15.7, h: 15.7 }, layerId: MULTI },
    { number: "B8", x: -31.5, y: 44.6, w: 23.6, h: 23.6, shape: "ELLIPSE", hole: { w: 15.7, h: 15.7 }, layerId: MULTI },
    { number: "B4", x: 47.2, y: 72.1, w: 23.6, h: 23.6, shape: "ELLIPSE", hole: { w: 15.7, h: 15.7 }, layerId: MULTI },
    { number: "B9", x: -47.2, y: 72.1, w: 23.6, h: 23.6, shape: "ELLIPSE", hole: { w: 15.7, h: 15.7 }, layerId: MULTI },
    { number: "B6", x: 15.8, y: 72.1, w: 23.6, h: 23.6, shape: "ELLIPSE", hole: { w: 15.7, h: 15.7 }, layerId: MULTI },
    { number: "B7", x: -15.7, y: 72.1, w: 23.6, h: 23.6, shape: "ELLIPSE", hole: { w: 15.7, h: 15.7 }, layerId: MULTI },
    { number: "25", x: 162.6, y: 48.5, w: 39.4, h: 63, shape: "OVAL", hole: { w: 47.2, h: 23.6 }, layerId: MULTI },
    { number: "25", x: -162.6, y: 48.5, w: 39.4, h: 63, shape: "OVAL", hole: { w: 47.2, h: 23.6 }, layerId: MULTI },
    { number: "25", x: 176.8, y: -124.3, w: 39.4, h: 63, shape: "OVAL", hole: { w: 47.2, h: 23.6 }, layerId: MULTI },
    { number: "25", x: -176.8, y: -124.3, w: 39.4, h: 63, shape: "OVAL", hole: { w: 47.2, h: 23.6 }, layerId: MULTI },
  ],
};

const TABLE = new Map<string, FootprintGeom>(
  [
    // 0402：v2 切片实测尺寸
    twoPad("R0402", "verified", 22.27, 21.26, 17.04),
    twoPad("C0402", "verified", 22.27, 23.62, 17.04),
    // 0603 / 0805：取自 Pebby 工程里同尺寸电阻/电容的真实封装
    twoPad("R0603", "lceda-sample", 31.751, 34.016, 29.66),
    twoPad("C0603", "lceda-sample", 31.496, 35.433, 27.56),
    twoPad("C0805", "lceda-sample", 55.512, 53.15, 39.37),
    twoPad("LED1608", "lceda-sample", 31.496, 31.496, 29.488),
    // 这几种样例工程里没有，仍用 KiCad 标准尺寸换算，尚未在立创核对
    twoPad("L0603", "kicad-standard", SMD_0603.w, SMD_0603.h, SMD_0603.dx),
    twoPad("LED0805", "kicad-standard", SMD_0805.w, SMD_0805.h, SMD_0805.dx),
    // SOD-123：取自 Pebby 工程里的 B5817W 封装，焊盘 0.88×0.96mm，中心距 ±1.61mm
    twoPad("SOD123", "lceda-sample", 34.646, 37.795, 63.39),
    // 排针：1x2 为实测，1x4 按 100mil 间距推出
    pinHeader("HDR-TH_1X2-P2.54", 2, "verified"),
    pinHeader("HDR-TH_1X4-P2.54", 4, "derived"),
  ].map((fp): [string, FootprintGeom] => [fp.name, fp]),
);

// 大封装单独注册，避免和参数化的小封装混在一张表里
for (const fp of [lqfp48(), SOT223, CRYSTAL_3225, SW_4P, SOT23_3, SOT23_5, SOT23_6, USB_C_16P, USB_C_24P]) {
  TABLE.set(fp.name, fp);
}

/** KiCad 封装名 → 立创焊盘表；没覆盖的封装直接报错，不猜尺寸 */
const BY_KICAD_NAME: Record<string, string> = {  "Resistor_SMD:R_0402_1005Metric": "R0402",
  "Capacitor_SMD:C_0402_1005Metric": "C0402",
  "Resistor_SMD:R_0603_1608Metric": "R0603",
  "Capacitor_SMD:C_0603_1608Metric": "C0603",
  "Inductor_SMD:L_0603_1608Metric": "L0603",
  "Capacitor_SMD:C_0805_2012Metric": "C0805",
  "LED_SMD:LED_0805_2012Metric": "LED0805",
  "LED_SMD:LED_0603_1608Metric": "LED1608",
  "Diode_SMD:D_SOD-123": "SOD123",
  "Package_TO_SOT_SMD:SOT-23": "SOT-23-3",
  "Package_TO_SOT_SMD:SOT-23-5": "SOT-23-5",
  "Package_TO_SOT_SMD:SOT-23-6": "SOT-23-6",
  "Connector_USB:USB_C_Receptacle_USB2.0_16P": "USB-C-16P",
  "Connector_USB:USB_C_Receptacle_USB3.1_24P": "USB-C-24P",
  "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical": "HDR-TH_1X2-P2.54",
  "Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical": "HDR-TH_1X4-P2.54",
  "Package_QFP:LQFP-48_7x7mm_P0.5mm": "LQFP-48-7X7-P0.5",
  "Package_TO_SOT_SMD:SOT-223-3_TabPin2": "SOT-223-3",
  "Crystal:Crystal_SMD_3225-4Pin_3.2x2.5mm": "CRYSTAL-3225-4P",
  "Button_Switch_SMD:SW_SPST_PTS645Sx43SMTR92": "SW-4P-4.5X2.15",
};

export interface FootprintRequest {
  /** 器件引脚号：同名封装有多份样本时，挑焊盘能盖住这些引脚的那份 */
  pins?: string[];
  /** 立创原始封装名（PartDef.footprintSource），KiCad 名对不上官方库时兜底 */
  sourceName?: string;
}

/* ---------------- 从真实工程里抄下来的封装几何 ---------------- */

/**
 * 立创封装名 → 样本焊盘变体。同一封装名在多个工程里可能有不同版本，
 * 导出时按器件引脚号挑焊盘齐全的那份（见 footprintFor 的 pins 参数）。
 */
const SAMPLES = new Map<string, EpruPad[][]>();
for (const f of IMPORTED_FOOTPRINTS) {
  const list = SAMPLES.get(f.name) ?? [];
  list.push(f.pads);
  SAMPLES.set(f.name, list);
}

/**
 * 与键顺序无关的序列化，用来给几何做指纹。
 * 直接用 JSON.stringify 会受对象字面量键顺序影响，两个内容相同的焊盘
 * 可能得到不同字符串，排序就又不确定了。
 */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object") {
    const obj = v as Record<string, unknown>;
    return (
      "{" +
      Object.keys(obj)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonical(obj[k]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(v) ?? "null";
}

/**
 * 从多个变体里挑一个。
 *
 * 打分：引脚齐全优先（1000 分）+ 命中引脚数。
 * 打平时不能「取先导入的」——那样输出会依赖 import 顺序，同一份 IR 在
 * 不同机器上可能得到不同的焊盘坐标，属于不可复现的数据。
 * 平票时的确定性规则：
 *   1. 焊盘包围盒中心更靠近原点的优先（原点=几何中心的封装贴板不会整体偏）；
 *   2. 再按焊盘坐标序列的字典序，保证结果与输入顺序无关。
 */
export function pickSampleVariant(variants: EpruPad[][], pins?: string[]): EpruPad[] {
  const scoreOf = (pads: EpruPad[]) => {
    const nums = new Set(pads.map((p) => p.number));
    const hit = pins ? pins.filter((n) => nums.has(n)).length : 0;
    return (pins && hit === pins.length ? 1000 : 0) + hit;
  };
  const centerDist = (pads: EpruPad[]) => {
    if (!pads.length) return Number.POSITIVE_INFINITY;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of pads) {
      minX = Math.min(minX, p.x - p.w / 2);
      maxX = Math.max(maxX, p.x + p.w / 2);
      minY = Math.min(minY, p.y - p.h / 2);
      maxY = Math.max(maxY, p.y + p.h / 2);
    }
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    return Math.hypot(cx, cy);
  };
  const fingerprint = (pads: EpruPad[]) => canonical(pads);

  return [...variants].sort((a, b) => {
    const d = scoreOf(b) - scoreOf(a);
    if (d !== 0) return d;
    const cd = centerDist(a) - centerDist(b);
    if (cd !== 0) return cd;
    return fingerprint(a).localeCompare(fingerprint(b), "en");
  })[0];
}

function sampleGeom(name: string, pins?: string[]): FootprintGeom | undefined {
  const variants = SAMPLES.get(name);
  if (!variants?.length) return undefined;
  return { name, source: "lceda-sample", pads: pickSampleVariant(variants, pins) };
}

/**
 * PTH 焊盘的最小孔环（单边），0.15mm ≈ 6mil，板厂常规能力。
 *
 * 立创样本里的外壳脚/长槽脚经常画成「孔比铜皮还宽」：USB-C 16P 的 SHIELD
 * 槽是 1.5×0.6mm，而铜皮只有 1.1×2.0mm。那是示意图。照抄的后果是孔环比 0，
 * KiCad DRC 报 annular_width 错误，真下单也做不出来（没有可焊的环）。
 */
export const MIN_ANNULAR_MIL = 0.15 / 0.0254;

/** 撑开铜皮让孔环成立；钻孔一律不动（那是连接器的机械尺寸，改了装不进去） */
export function legalPads(pads: EpruPad[]): EpruPad[] {
  return pads.map((p) => {
    if (!p.hole) return p;
    const w = Math.max(p.w, p.hole.w + 2 * MIN_ANNULAR_MIL);
    const h = Math.max(p.h, p.hole.h + 2 * MIN_ANNULAR_MIL);
    return w === p.w && h === p.h ? p : { ...p, w, h };
  });
}

/**
 * 解析封装几何：手写核验表 → 样本几何表。
 * 样本几何直接来自真实工程的 FOOTPRINT 文档，焊盘尺寸不需要再抄一遍。
 */
export function footprintFor(kicadName: string, req: FootprintRequest = {}): FootprintGeom {
  const lcedaName = BY_KICAD_NAME[kicadName];
  const geom = lcedaName ? TABLE.get(lcedaName) : undefined;
  if (geom) return withKeepouts({ ...geom, pads: legalPads(geom.pads) });

  const candidates = [
    req.sourceName,
    kicadName.startsWith("LCSC:") ? kicadName.slice("LCSC:".length) : undefined,
    kicadName,
  ];
  for (const name of candidates) {
    if (!name) continue;
    const direct = TABLE.get(name);
    if (direct) return withKeepouts({ ...direct, pads: legalPads(direct.pads) });
    const sample = sampleGeom(name, req.pins);
    if (sample) return withKeepouts({ ...sample, pads: legalPads(sample.pads) });
  }

  const extra = req.sourceName && req.sourceName !== kicadName ? `（立创名 ${req.sourceName}）` : "";
  throw new Error(
    `封装 ${kicadName}${extra} 还没有焊盘几何：样本工程里没有同名封装，` +
      `请在 src/emit/footprints.ts 里补上核验过的焊盘尺寸，不要猜`,
  );
}

/** 是否 KiCad 官方库命名（lib:name），立创占位名（LCSC:xxx）不算 */
export function isOfficialFootprint(name: string): boolean {
  return !name.startsWith("LCSC:") && /^[A-Za-z0-9_.+-]+:[A-Za-z0-9_.+-]+$/.test(name);
}

/** 当前已覆盖的 KiCad 封装名，供 CLI 提示 */
export function coveredFootprints(): string[] {
  return Object.keys(BY_KICAD_NAME);
}

/** 有样本焊盘几何的立创封装名 */
export function sampledFootprints(): string[] {
  return [...SAMPLES.keys()].sort((a, b) => a.localeCompare(b, "en"));
}
