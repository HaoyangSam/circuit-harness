import type { PinType } from "../ir/schema.js";
import { IMPORTED_PARTS } from "./imported.js";

export type PartKind =
  | "resistor"
  | "capacitor"
  | "inductor"
  | "diode"
  | "led"
  | "crystal"
  | "ic"
  | "connector"
  | "regulator";

export interface PartPin {
  num: string;
  name: string;
  type: PinType;
}

export interface PartAttrs {
  /** 耐压 */
  vmax?: number;
  /** 额定电流 A */
  imax?: number;
  /** 稳压器最小输入电压 */
  vinMin?: number;
  /** 稳压器输出 */
  vout?: number;
  /** 稳压器最大输出电流 A */
  ioutMax?: number;
  /** 容值 */
  capacitance?: number;
  /** 阻值 */
  resistance?: number;
  /** 额定功率 W（电阻） */
  pmax?: number;
  /** LED 正向压降 V */
  vf?: number;
  /** 晶振标称负载电容 F */
  cl?: number;
}

export interface PartDef {
  id: string;
  mpn: string;
  kind: PartKind;
  footprint: string;
  /**
   * 立创原始封装名（导入件才有）。KiCad 封装名对不上官方库时，
   * 用它到样本几何表（src/library/imported-footprints.ts）里取焊盘。
   */
  footprintSource?: string;
  value?: string;
  /** 立创编号。null 表示未核验，导出时要求用户按 MPN 搜索 */
  lcsc: string | null;
  lcscVerified: boolean;
  pins: PartPin[];
  attrs?: PartAttrs;
  desc?: string;
}

const R2 = (num: string, name = "~", type: PinType = "passive"): PartPin => ({ num, name, type });
const bipolar = (): PartPin[] => [R2("1"), R2("2")];

/** LQFP-48 STM32F103C8T6 引脚表 */
const STM32_PINS: PartPin[] = [
  ["1", "VBAT", "power_in"],
  ["2", "PC13", "bidirectional"],
  ["3", "PC14", "bidirectional"],
  ["4", "PC15", "bidirectional"],
  ["5", "PD0", "bidirectional"],
  ["6", "PD1", "bidirectional"],
  ["7", "NRST", "input"],
  ["8", "VSSA", "power_in"],
  ["9", "VDDA", "power_in"],
  ["10", "PA0", "bidirectional"],
  ["11", "PA1", "bidirectional"],
  ["12", "PA2", "bidirectional"],
  ["13", "PA3", "bidirectional"],
  ["14", "PA4", "bidirectional"],
  ["15", "PA5", "bidirectional"],
  ["16", "PA6", "bidirectional"],
  ["17", "PA7", "bidirectional"],
  ["18", "PB0", "bidirectional"],
  ["19", "PB1", "bidirectional"],
  ["20", "PB2", "bidirectional"],
  ["21", "PB10", "bidirectional"],
  ["22", "PB11", "bidirectional"],
  ["23", "VSS_1", "power_in"],
  ["24", "VDD_1", "power_in"],
  ["25", "PB12", "bidirectional"],
  ["26", "PB13", "bidirectional"],
  ["27", "PB14", "bidirectional"],
  ["28", "PB15", "bidirectional"],
  ["29", "PA8", "bidirectional"],
  ["30", "PA9", "bidirectional"],
  ["31", "PA10", "bidirectional"],
  ["32", "PA11", "bidirectional"],
  ["33", "PA12", "bidirectional"],
  ["34", "PA13", "bidirectional"],
  ["35", "VSS_2", "power_in"],
  ["36", "VDD_2", "power_in"],
  ["37", "PA14", "bidirectional"],
  ["38", "PA15", "bidirectional"],
  ["39", "PB3", "bidirectional"],
  ["40", "PB4", "bidirectional"],
  ["41", "PB5", "bidirectional"],
  ["42", "PB6", "bidirectional"],
  ["43", "PB7", "bidirectional"],
  ["44", "BOOT0", "input"],
  ["45", "PB8", "bidirectional"],
  ["46", "PB9", "bidirectional"],
  ["47", "VSS_3", "power_in"],
  ["48", "VDD_3", "power_in"],
].map(([num, name, type]) => ({ num, name, type: type as PinType }));

const PARTS: PartDef[] = [
  {
    id: "R-0402",
    mpn: "0402WGF1001TCE",
    kind: "resistor",
    footprint: "Resistor_SMD:R_0402_1005Metric",
    value: "1k",
    lcsc: null,
    lcscVerified: false,
    pins: bipolar(),
    attrs: { resistance: 1_000, imax: 0.05, vmax: 50, pmax: 0.0625 },
    desc: "0402 贴片电阻 1kΩ（对应 0402WGF1001TCE / C11702）",
  },
  {
    id: "R-0603",
    mpn: "RC0603FR-0710KL",
    kind: "resistor",
    footprint: "Resistor_SMD:R_0603_1608Metric",
    value: "10k",
    lcsc: null,
    lcscVerified: false,
    pins: bipolar(),
    attrs: { resistance: 10_000, imax: 0.1, vmax: 75, pmax: 0.1 },
    desc: "0603 贴片电阻（默认 10kΩ）",
  },
  {
    id: "C-0402-100N",
    mpn: "CL05B104KO5NNNC",
    kind: "capacitor",
    footprint: "Capacitor_SMD:C_0402_1005Metric",
    value: "100nF",
    lcsc: null,
    lcscVerified: false,
    pins: bipolar(),
    attrs: { capacitance: 100e-9, vmax: 16 },
    desc: "0402 100nF 去耦电容",
  },
  {
    id: "C-0603-10U",
    mpn: "CL10A106KP8NNNC",
    kind: "capacitor",
    footprint: "Capacitor_SMD:C_0603_1608Metric",
    value: "10uF",
    lcsc: null,
    lcscVerified: false,
    pins: bipolar(),
    attrs: { capacitance: 10e-6, vmax: 10 },
    desc: "0603 10uF 储能电容",
  },
  {
    id: "C-0805-22P",
    mpn: "CL21C220JBANNNC",
    kind: "capacitor",
    footprint: "Capacitor_SMD:C_0805_2012Metric",
    value: "22pF",
    lcsc: null,
    lcscVerified: false,
    pins: bipolar(),
    attrs: { capacitance: 22e-12, vmax: 50 },
    desc: "0805 22pF 晶振负载电容",
  },
  {
    id: "L-0603-10U",
    mpn: "MLZ1608N100LT000",
    kind: "inductor",
    footprint: "Inductor_SMD:L_0603_1608Metric",
    value: "10uH",
    lcsc: null,
    lcscVerified: false,
    pins: bipolar(),
    attrs: { imax: 0.5 },
    desc: "0603 10uH 电感",
  },
  {
    id: "LED-0805",
    mpn: "KT-0805R",
    kind: "led",
    footprint: "LED_SMD:LED_0805_2012Metric",
    value: "RED",
    lcsc: null,
    lcscVerified: false,
    pins: [
      { num: "1", name: "K", type: "passive" },
      { num: "2", name: "A", type: "passive" },
    ],
    attrs: { vmax: 5, vf: 2.0, imax: 0.02 },
    desc: "0805 红色 LED",
  },
  {
    id: "D-SOD323",
    mpn: "1N4148W",
    kind: "diode",
    footprint: "Diode_SMD:D_SOD-123",
    value: "1N4148W",
    lcsc: null,
    lcscVerified: false,
    pins: [
      { num: "1", name: "K", type: "passive" },
      { num: "2", name: "A", type: "passive" },
    ],
    attrs: { imax: 0.3, vmax: 100 },
    desc: "SOD-123 开关二极管",
  },
  {
    id: "XTAL-8M",
    mpn: "X32258MSB4SI",
    kind: "crystal",
    footprint: "Crystal:Crystal_SMD_3225-4Pin_3.2x2.5mm",
    value: "8MHz",
    lcsc: null,
    lcscVerified: false,
    pins: [
      { num: "1", name: "XIN", type: "passive" },
      { num: "2", name: "GND", type: "passive" },
      { num: "3", name: "XOUT", type: "passive" },
      { num: "4", name: "GND", type: "passive" },
    ],
    attrs: { cl: 20e-12 },
    desc: "3225 封装 8MHz 无源晶振，负载电容 20pF",
  },
  {
    id: "STM32F103C8T6",
    mpn: "STM32F103C8T6",
    kind: "ic",
    footprint: "Package_QFP:LQFP-48_7x7mm_P0.5mm",
    lcsc: null,
    lcscVerified: false,
    pins: STM32_PINS,
    attrs: { vmax: 3.6 },
    desc: "ARM Cortex-M3 72MHz 64KB Flash",
  },
  {
    id: "AMS1117-3.3",
    mpn: "AMS1117-3.3",
    kind: "regulator",
    footprint: "Package_TO_SOT_SMD:SOT-223-3_TabPin2",
    value: "3.3V",
    lcsc: null,
    lcscVerified: false,
    pins: [
      { num: "1", name: "GND", type: "power_in" },
      { num: "2", name: "VOUT", type: "power_out" },
      { num: "3", name: "VIN", type: "power_in" },
    ],
    attrs: { vinMin: 4.75, vout: 3.3, ioutMax: 1.0 },
    desc: "1A 低压差线性稳压器",
  },
  {
    id: "HDR-1X04",
    mpn: "PZ254V-11-04P",
    kind: "connector",
    footprint: "Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical",
    value: "2.54mm",
    lcsc: null,
    lcscVerified: false,
    pins: [
      { num: "1", name: "PIN1", type: "passive" },
      { num: "2", name: "PIN2", type: "passive" },
      { num: "3", name: "PIN3", type: "passive" },
      { num: "4", name: "PIN4", type: "passive" },
    ],
    desc: "2.54mm 单排 4P 排针（SWD）",
  },
  {
    id: "HDR-1X02",
    mpn: "PZ254V-11-02P",
    kind: "connector",
    footprint: "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical",
    value: "2.54mm",
    lcsc: null,
    lcscVerified: false,
    pins: [
      { num: "1", name: "PIN1", type: "passive" },
      { num: "2", name: "PIN2", type: "passive" },
    ],
    desc: "2.54mm 单排 2P 排针（电源输入）",
  },
  {
    id: "SW-PUSH",
    mpn: "TS-1187A-B-A-B",
    kind: "ic",
    // 用立创真实样本的四脚封装；1/2 同触点、3/4 同触点，焊盘号复用 1/3
    footprint: "LCSC:SW-4P-4.5X2.15",
    footprintSource: "SW-4P-4.5X2.15",
    lcsc: null,
    lcscVerified: false,
    pins: [
      // 四脚轻触开关内部 1-2、3-4 各自短接，这里只用 1 和 3 两个端子
      { num: "1", name: "A", type: "passive" },
      { num: "3", name: "B", type: "passive" },
    ],
    desc: "贴片轻触开关（封装按 PTS645 4.3mm 四脚，TS-1187A 尺寸接近，打样前需核对焊盘）",
  },
  {
    id: "R-0402-220R",
    mpn: "0402WGF2200TCE",
    kind: "resistor",
    footprint: "Resistor_SMD:R_0402_1005Metric",
    value: "220",
    lcsc: null,
    lcscVerified: false,
    pins: bipolar(),
    attrs: { resistance: 220, imax: 0.05, vmax: 50, pmax: 0.0625 },
    desc: "0402 贴片电阻 220Ω（LED 限流常用）",
  },
  {
    id: "R-0402-4K7",
    mpn: "0402WGF4701TCE",
    kind: "resistor",
    footprint: "Resistor_SMD:R_0402_1005Metric",
    value: "4.7k",
    lcsc: null,
    lcscVerified: false,
    pins: bipolar(),
    attrs: { resistance: 4_700, imax: 0.05, vmax: 50, pmax: 0.0625 },
    desc: "0402 贴片电阻 4.7kΩ（I2C 上拉常用）",
  },
  {
    id: "R-0402-10K",
    mpn: "0402WGF1002TCE",
    kind: "resistor",
    footprint: "Resistor_SMD:R_0402_1005Metric",
    value: "10k",
    lcsc: null,
    lcscVerified: false,
    pins: bipolar(),
    attrs: { resistance: 10_000, imax: 0.05, vmax: 50, pmax: 0.0625 },
    desc: "0402 贴片电阻 10kΩ（上拉/下拉常用）",
  },
  {
    id: "R-0402-100K",
    mpn: "0402WGF1003TCE",
    kind: "resistor",
    footprint: "Resistor_SMD:R_0402_1005Metric",
    value: "100k",
    lcsc: null,
    lcscVerified: false,
    pins: bipolar(),
    attrs: { resistance: 100_000, imax: 0.05, vmax: 50, pmax: 0.0625 },
    desc: "0402 贴片电阻 100kΩ（弱下拉常用）",
  },
  {
    id: "C-0805-33P",
    mpn: "TCC0805COG330J500BT",
    kind: "capacitor",
    footprint: "Capacitor_SMD:C_0805_2012Metric",
    value: "33pF",
    lcsc: null,
    lcscVerified: false,
    pins: bipolar(),
    attrs: { capacitance: 33e-12, vmax: 50 },
    desc: "0805 33pF C0G 50V（20pF 负载电容晶振的匹配值）",
  },
  {
    id: "C-0603-1U",
    mpn: "CL10A105KB8NNNC",
    kind: "capacitor",
    footprint: "Capacitor_SMD:C_0603_1608Metric",
    value: "1uF",
    lcsc: null,
    lcscVerified: false,
    pins: bipolar(),
    attrs: { capacitance: 1e-6, vmax: 50 },
    desc: "0603 1uF X5R 50V",
  },
  {
    id: "Q-PMOS-CJ3401",
    mpn: "CJ3401",
    kind: "ic",
    footprint: "Package_TO_SOT_SMD:SOT-23",
    value: "P-MOS",
    lcsc: null,
    lcscVerified: false,
    // SOT-23 三脚 MOS 的标准引脚序：1 栅极 / 2 源极 / 3 漏极
    pins: [
      { num: "1", name: "G", type: "passive" },
      { num: "2", name: "S", type: "passive" },
      { num: "3", name: "D", type: "passive" },
    ],
    desc: "P 沟道 MOSFET（SOT-23，-30V/-4.3A 级），长电 CJ3401，做高边负载开关/防反接",
  },
  {
    id: "Q-NPN-SS8050",
    mpn: "SS8050",
    kind: "ic",
    footprint: "Package_TO_SOT_SMD:SOT-23",
    value: "NPN",
    lcsc: null,
    lcscVerified: false,
    // SOT-23 三脚三极管：1 基极 / 2 发射极 / 3 集电极
    pins: [
      { num: "1", name: "B", type: "passive" },
      { num: "2", name: "E", type: "passive" },
      { num: "3", name: "C", type: "passive" },
    ],
    desc: "NPN 三极管（SOT-23，25V/1.5A 级），长电 SS8050，做小电流开关/驱动",
  },
  {
    id: "D-SCH-B5817W",
    mpn: "B5817W",
    kind: "diode",
    footprint: "Diode_SMD:D_SOD-123",
    value: "B5817W",
    lcsc: null,
    lcscVerified: false,
    pins: [
      { num: "1", name: "K", type: "passive" },
      { num: "2", name: "A", type: "passive" },
    ],
    attrs: { imax: 1, vmax: 20 },
    desc: "SOD-123 肖特基二极管 20V/1A，防反接与续流",
  },
  {
    id: "LDO-ME6212C33",
    mpn: "ME6212C33M5G",
    kind: "regulator",
    footprint: "Package_TO_SOT_SMD:SOT-23-5",
    value: "3.3V",
    lcsc: null,
    lcscVerified: false,
    // 引脚按立创商城 SOT-23-5 版 ME6212 的丝印顺序：1 VIN / 2 GND / 3 EN / 4 NC / 5 VOUT
    pins: [
      { num: "1", name: "VIN", type: "power_in" },
      { num: "2", name: "GND", type: "power_in" },
      { num: "3", name: "EN", type: "input" },
      { num: "4", name: "NC", type: "no_connect" },
      { num: "5", name: "VOUT", type: "power_out" },
    ],
    attrs: { vout: 3.3 },
    desc: "南京微盟 ME6212C33M5G 低压差稳压器 3.3V（SOT-23-5），带使能脚",
  },
  {
    id: "USB-C-16P",
    mpn: "TYPE-C 16PIN 2MD(073)",
    kind: "connector",
    footprint: "Connector_USB:USB_C_Receptacle_USB2.0_16P",
    value: "USB-C",
    lcsc: null,
    lcscVerified: false,
    // 编号沿用立创封装：1~12 依次是 A1B12(GND)/A4B9(VBUS)/B8(SBU2)/A5(CC1)/B7(D-)/A6(D+)/
    // A7(D+)/B6(D-)/A8(SBU1)/B5(CC2)/B4A9(VBUS)/B1A12(GND)，13/14 为固定脚
    pins: [
      { num: "1", name: "GND", type: "power_in" },
      { num: "2", name: "VBUS", type: "power_in" },
      { num: "3", name: "SBU2", type: "passive" },
      { num: "4", name: "CC1", type: "passive" },
      { num: "5", name: "D-", type: "bidirectional" },
      { num: "6", name: "D+", type: "bidirectional" },
      { num: "7", name: "D+", type: "bidirectional" },
      { num: "8", name: "D-", type: "bidirectional" },
      { num: "9", name: "SBU1", type: "passive" },
      { num: "10", name: "CC2", type: "passive" },
      { num: "11", name: "VBUS", type: "power_in" },
      { num: "12", name: "GND", type: "power_in" },
      { num: "13", name: "SHIELD", type: "passive" },
      { num: "14", name: "SHIELD", type: "passive" },
    ],
    desc: "USB-C 16P 沉板母座（首韩 TYPE-C 16PIN 2MD(073)），USB2.0 速率，带 CC1/CC2",
  },
  {
    id: "Q-NMOS-2N7002",
    mpn: "2N7002",
    kind: "ic",
    footprint: "Package_TO_SOT_SMD:SOT-23",
    value: "N-MOS",
    lcsc: null,
    lcscVerified: false,
    // SOT-23 三脚 MOS 的标准引脚序：1 栅极 / 2 源极 / 3 漏极
    pins: [
      { num: "1", name: "G", type: "passive" },
      { num: "2", name: "S", type: "passive" },
      { num: "3", name: "D", type: "passive" },
    ],
    desc: "N 沟道 MOSFET（SOT-23，60V/115mA 级），做低边开关、电平转换与驱动",
  },
  {
    id: "USB-C-24P",
    mpn: "TYPE-C24PQCHT",
    kind: "connector",
    footprint: "Connector_USB:USB_C_Receptacle_USB3.1_24P",
    value: "USB-C 24P",
    lcsc: null,
    lcscVerified: false,
    // USB 3.2 Type-C 标准脚序（A 面贴片、B 面通孔、25 为固定脚）
    pins: [
      { num: "A1", name: "GND", type: "power_in" },
      { num: "A2", name: "SSTXp1", type: "bidirectional" },
      { num: "A3", name: "SSTXn1", type: "bidirectional" },
      { num: "A4", name: "VBUS", type: "power_in" },
      { num: "A5", name: "CC1", type: "passive" },
      { num: "A6", name: "Dp1", type: "bidirectional" },
      { num: "A7", name: "Dn1", type: "bidirectional" },
      { num: "A8", name: "SBU1", type: "passive" },
      { num: "A9", name: "VBUS", type: "power_in" },
      { num: "A10", name: "SSRXn2", type: "bidirectional" },
      { num: "A11", name: "SSRXp2", type: "bidirectional" },
      { num: "A12", name: "GND", type: "power_in" },
      { num: "B1", name: "GND", type: "power_in" },
      { num: "B2", name: "SSTXp2", type: "bidirectional" },
      { num: "B3", name: "SSTXn2", type: "bidirectional" },
      { num: "B4", name: "VBUS", type: "power_in" },
      { num: "B5", name: "CC2", type: "passive" },
      { num: "B6", name: "Dp2", type: "bidirectional" },
      { num: "B7", name: "Dn2", type: "bidirectional" },
      { num: "B8", name: "SBU2", type: "passive" },
      { num: "B9", name: "VBUS", type: "power_in" },
      { num: "B10", name: "SSRXn1", type: "bidirectional" },
      { num: "B11", name: "SSRXp1", type: "bidirectional" },
      { num: "B12", name: "GND", type: "power_in" },
      { num: "25", name: "SHIELD", type: "passive" },
    ],
    desc: "USB-C 24P 混合母座（TYPE-C24PQCHT），USB3.2 全功能，A 面贴片 B 面通孔",
  },
];

/**
 * 手写库 + 从真实立创工程导入的器件。
 * 导入件与手写件冲突时以手写件为准（同 id / 同 LCSC / 同型号都算重复），
 * 这样导入器可以放心重跑，不会把已有的 SOT-23-5 LDO、USB-C 覆盖掉。
 */
function mergeImported(): PartDef[] {
  const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const ids = new Set(PARTS.map((p) => p.id));
  const lcsc = new Set(PARTS.map((p) => p.lcsc).filter(Boolean));
  const mpn = new Set(PARTS.map((p) => norm(p.mpn)));
  const extra: PartDef[] = [];
  for (const p of IMPORTED_PARTS) {
    if (ids.has(p.id) || (p.lcsc && lcsc.has(p.lcsc)) || mpn.has(norm(p.mpn))) continue;
    ids.add(p.id);
    if (p.lcsc) lcsc.add(p.lcsc);
    mpn.add(norm(p.mpn));
    extra.push(p);
  }
  return [...PARTS, ...extra];
}

const ALL_PARTS = mergeImported();
const INDEX = new Map(ALL_PARTS.map((p) => [p.id, p]));

export function getPart(id: string): PartDef | undefined {
  return INDEX.get(id);
}

export function allParts(): PartDef[] {
  return ALL_PARTS;
}

/** 手写并经过验证的常用件；提示词里给全引脚，导入件只给摘要 */
export function coreParts(): PartDef[] {
  return PARTS;
}

/** 用于错误提示：给出最接近的几个候选，帮助模型自我纠正 */
export function suggestParts(id: string, limit = 3): string[] {
  const needle = id.toLowerCase();
  return ALL_PARTS.map((p) => p.id)
    .filter((pid) => {
      const a = pid.toLowerCase();
      return a.includes(needle.slice(0, 3)) || needle.includes(a.slice(0, 3));
    })
    .slice(0, limit);
}
