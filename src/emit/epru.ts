import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeZipEntries } from "./zip.js";
import { buildDay, buildTimeMs } from "../util/clock.js";

/**
 * 立创EDA 专业版（LCEDA Pro）工程文件 .epro2 的最小发射器。
 *
 * 立创只认「工程内存在的封装对象」：DEVICE 的 attributes.Footprint 指向本工程的
 * FOOTPRINT 文档 uuid，转 PCB 时才找得到封装。本模块按真实样本 Pebby-Player
 * （editorVersion 4.1.105）的记录结构重建：
 *
 *   .epro2 = ZIP{ project2.json, <工程名>.epru }
 *   .epru  = 文档流：{"type":"DOCHEAD","ticket":N}||{文档元信息}|⏎ 后跟若干
 *            {"type":"X","ticket":N,"id":"..."}||{payload}|⏎，下一条 DOCHEAD 即新文档。
 *
 * 单位：原理图 1 单位 = 0.254mm（10mil）；封装 1 单位 = 0.0254mm（1mil）。
 */

const CLIENT = "cb5bf0e1045143f2";

/* ---------------- uuid / 记录 ---------------- */

/** 稳定 16 位十六进制 uuid：同一输入永远得到同一 id，方便重复构建比对 */
function uuidOf(seed: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < seed.length; i++) {
    const c = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

interface Rec {
  type: string;
  id: string;
  payload: unknown;
}

function toBuf(n: number): number {
  // 统一保留 3 位小数，避免 0.30000000000000004 这类脏值
  return Math.round(n * 1000) / 1000;
}

function line(rec: Rec, ticket: number): string {
  const head = `{"type":${JSON.stringify(rec.type)},"ticket":${ticket},"id":${JSON.stringify(rec.id)}}`;
  return `${head}||${JSON.stringify(rec.payload)}|\n`;
}

interface Doc {
  docType: string;
  uuid: string;
  records: Rec[];
}

let docTicket = 900000;

function renderDoc(doc: Doc): string {
  const meta = {
    docType: doc.docType,
    client: CLIENT,
    uuid: doc.uuid,
    updateTime: buildTimeMs(),
    version: String(buildTimeMs()),
    editVersion: "4.1.105",
    user: { uuid: doc.uuid },
  };
  const head = `{"type":"DOCHEAD","ticket":${docTicket++}}||${JSON.stringify(meta)}|\n`;
  return head + doc.records.map((r, i) => line(r, i + 1)).join("");
}

/* ---------------- 封装 / 符号 的输入模型 ---------------- */

export interface EpruPad {
  number: string;
  /** 封装坐标（mil） */
  x: number;
  y: number;
  w: number;
  h: number;
  shape: "RECT" | "ELLIPSE" | "OVAL";
  /** 通孔焊盘的钻孔（mil），贴片焊盘不填 */
  hole?: { w: number; h: number };
  /** 1 = TOP（贴片），12 = MULTI（通孔） */
  layerId: number;
}

export interface EpruPin {
  number: string;
  /** 引脚名（符号上显示的文字）；缺省时用引脚号 */
  name?: string;
  /** 符号坐标（10mil），热端位置 */
  x: number;
  y: number;
  length: number;
  /** 引脚从热端伸向本体的方向：0 = 向右，180 = 向左 */
  rotation: 0 | 90 | 180 | 270;
}

export interface EpruPart {
  /** 器件名（DEVICE / SYMBOL / FOOTPRINT 的 title） */
  name: string;
  /** 位号，如 R1；前缀由数字前的字母部分推出 */
  designator: string;
  value: string;
  /** 厂家型号：写进 DEVICE 的 Manufacturer Part，导入器靠它把器件认回库里 */
  mpn?: string;
  lcsc?: string;
  /**
   * 立创商城绑定信息。Supplier Footprint 必须用商城的封装写法（如 0402 / SOT-223），
   * 不能填我们自己造的封装名，否则立创会判「属性与供应商编号不匹配」。
   */
  supplier?: { lcsc: string; mpn?: string; footprint?: string; manufacturer?: string };
  footprintName: string;
  pins: EpruPin[];
  pads: EpruPad[];
  /** 符号本体矩形，10mil 单位 */
  body: [number, number, number, number];
}

/** R1 → R，用来拼器件库里的默认位号 "R?" */
function prefixOf(part: EpruPart): string {
  return part.designator.replace(/[0-9]+$/, "") || part.designator;
}

/**
 * 符号 / 器件按实例区分（每个位号一份），封装按封装名区分。
 * 多个位号共用同一封装时只写一份 FOOTPRINT 文档，器件都指向它 ——
 * 这与真实工程的结构一致，也避免工程里出现一堆同名封装。
 */
const symbolUuidOf = (part: EpruPart) => uuidOf(`${part.name}:SYMBOL`);
const footprintUuidOf = (part: EpruPart) => uuidOf(`fp:${part.footprintName}`);
const deviceUuidOf = (part: EpruPart) => uuidOf(`${part.name}:DEVICE`);

/** 符号里第 index 个引脚的记录 id：每个脚占 4 个 z（PIN + 引脚名/引脚号/引脚类型） */
const pinRecordId = (index: number) => `e${3 + index * 4}`;

/* ---------------- PCB 文档的层栈 ---------------- */

/**
 * 立创 PCB 的完整层栈（与参考工程 `Pebby-Player` 的 60 条 LAYER 对齐）。
 * 先建一个只有层、没有器件的 PCB 文档：转 PCB 时层管理器里就能看到
 * 顶/底层、丝印、阻焊、锡膏、装配、板框、机械、钻孔、飞线、元件外形/标识、
 * 引脚焊接/悬空、3D 等层，而不是只剩默认的两层铜。
 */
const PCB_LAYERS: Array<[number, string, string, boolean, boolean, string, string]> = [
  [1, "TOP", "Top Layer", true, true, "#FF0000", "#7F0000"],
  [2, "BOTTOM", "Bottom Layer", true, true, "#0000FF", "#00007F"],
  [3, "TOP_SILK", "Top Silkscreen Layer", true, true, "#FFCC00", "#7F6600"],
  [4, "BOT_SILK", "Bottom Silkscreen Layer", true, true, "#66CC33", "#336619"],
  [5, "TOP_SOLDER_MASK", "Top Solder Mask Layer", true, true, "#800080", "#400040"],
  [6, "BOT_SOLDER_MASK", "Bottom Solder Mask Layer", true, true, "#AA00FF", "#55007F"],
  [7, "TOP_PASTE_MASK", "Top Paste Mask Layer", true, true, "#808080", "#404040"],
  [8, "BOT_PASTE_MASK", "Bottom Paste Mask Layer", true, true, "#800000", "#400000"],
  [9, "TOP_ASSEMBLY", "Top Assembly Layer", true, true, "#33CC99", "#19664C"],
  [10, "BOT_ASSEMBLY", "Bottom Assembly Layer", true, true, "#5555FF", "#2A2A7F"],
  [11, "OUTLINE", "Board Outline Layer", true, true, "#FF00FF", "#7F007F"],
  [12, "MULTI", "Multi-Layer", true, true, "#C0C0C0", "#606060"],
  [13, "DOCUMENT", "Document Layer", true, true, "#FFFFFF", "#7F7F7F"],
  [14, "MECHANICAL", "Mechanical Layer", true, true, "#F022F0", "#781178"],
  ...Array.from({ length: 32 }, (_, i) => [15 + i, "SIGNAL", `Inner${i + 1}`, false, false, "#999966", "#4C4C33"] as [number, string, string, boolean, boolean, string, string]),
  [47, "HOLE", "Hole Layer", true, true, "#FFFFFF", "#7F7F7F"],
  [48, "COMPONENT_SHAPE", "Component Shape Layer", true, true, "#00CCCC", "#006666"],
  [49, "COMPONENT_MARKING", "Component Marking Layer", true, true, "#66FFCC", "#337F66"],
  [50, "PIN_SOLDERING", "Pin Soldering Layer", true, true, "#CC9999", "#664C4C"],
  [51, "PIN_FLOATING", "Pin Floating Layer", true, true, "#FF99FF", "#7F4C7F"],
  [52, "COMPONENT_MODEL", "Component Model Layer", false, false, "#FFFFFF", "#7F7F7F"],
  [53, "3D_SHELL_OUTLINE", "3D Shell Outline Layer", true, true, "#FFFFFF", "#7F7F7F"],
  [54, "3D_SHELL_TOP", "3D Top Layer", true, true, "#FFFFFF", "#7F7F7F"],
  [55, "3D_SHELL_BOTTOM", "3D Bottom Layer", true, true, "#FFFFFF", "#7F7F7F"],
  [56, "DRILL_DRAWING", "Drill Drawing Layer", true, true, "#FFFFFF", "#7F7F7F"],
  [57, "OTHER", "Ratline Layer", true, true, "#FFFFFF", "#7F7F7F"],
  [58, "TOP_STIFFENER", "Top Stiffener Layer", false, false, "#FFFFFF", "#7F7F7F"],
  [59, "BOTTOM_STIFFENER", "Bottom Stiffener Layer", false, false, "#FFFFFF", "#7F7F7F"],
  [361, "SUBSTRATE", "Dielectric1", false, false, "#FFFFFF", "#7F7F7F"],
];

function pcbDoc(boardUuid: string): Doc {
  return {
    docType: "PCB",
    uuid: uuidOf("pcb:1"),
    records: [
      {
        type: "META",
        id: "META",
        payload: { title: "PCB1", parent: "", source: "", board: boardUuid, zIndex: null },
      },
      {
        type: "CANVAS",
        id: "CANVAS",
        payload: {
          originX: 0,
          originY: 0,
          unit: "mm",
          gridXSize: 5,
          gridYSize: 5,
          snapXSize: 5,
          snapYSize: 5,
          altSnapXSize: 0.001,
          altSnapYSize: 0.001,
          gridType: "OUTLETS",
          multiGridType: "NONE",
          multiGridRatio: 5,
          highlightValue: 0.5,
          layerBrightness: "NORMAL",
        },
      },
      { type: "ACTIVE_LAYER", id: "ACTIVE_LAYER", payload: { layerId: 1 } },
      ...PCB_LAYERS.map(([layerId, layerType, layerName, use, show, activeColor, inactiveColor]) => ({
        type: "LAYER",
        id: `[\"LAYER\",${layerId}]`,
        payload: {
          layerType,
          layerName,
          use,
          show,
          locked: false,
          activeColor,
          activateTransparency: 1,
          inactiveColor,
          inactiveTransparency: 0.5,
        },
      })),
    ],
  };
}

/* ---------------- 封装文档 ---------------- */

const LAYERS: Array<[number, string, string, string, string]> = [
  [1, "TOP", "Top Layer", "#FF0000", "#7F0000"],
  [2, "BOTTOM", "Bottom Layer", "#0000FF", "#00007F"],
  [3, "TOP_SILK", "Top Silkscreen Layer", "#FFCC00", "#7F6600"],
  [4, "BOT_SILK", "Bottom Silkscreen Layer", "#66CC33", "#336619"],
  [7, "TOP_PASTE_MASK", "Top Paste Mask Layer", "#808080", "#404040"],
  [8, "BOT_PASTE_MASK", "Bottom Paste Mask Layer", "#800000", "#400000"],
  [5, "TOP_SOLDER_MASK", "Top Solder Mask Layer", "#800080", "#400040"],
  [6, "BOT_SOLDER_MASK", "Bottom Solder Mask Layer", "#AA00FF", "#55007F"],
  [13, "DOCUMENT", "Document Layer", "#FFFFFF", "#7F7F7F"],
  [11, "OUTLINE", "Board Outline Layer", "#FF00FF", "#7F007F"],
  [12, "MULTI", "Multi-Layer", "#C0C0C0", "#606060"],
  [9, "TOP_ASSEMBLY", "Top Assembly Layer", "#33CC99", "#19664C"],
  [10, "BOT_ASSEMBLY", "Bottom Assembly Layer", "#5555FF", "#2A2A7F"],
  [14, "MECHANICAL", "Mechanical Layer", "#F022F0", "#781178"],
  [52, "COMPONENT_MODEL", "Component Model Layer", "#FFFFFF", "#7F7F7F"],
  [48, "COMPONENT_SHAPE", "Component Shape Layer", "#00CCCC", "#006666"],
  [51, "PIN_FLOATING", "Pin Floating Layer", "#FF99FF", "#7F4C7F"],
  [49, "COMPONENT_MARKING", "Component Marking Layer", "#66FFCC", "#337F66"],
  [50, "PIN_SOLDERING", "Pin Soldering Layer", "#CC9999", "#664C4C"],
];

function footprintDoc(part: EpruPart): Doc {
  const records: Rec[] = [];
  for (const [layerId, type, name, active, inactive] of LAYERS) {
    records.push({
      type: "LAYER",
      id: `[\"LAYER\",${layerId}]`,
      payload: {
        layerType: type,
        layerName: name,
        use: true,
        show: true,
        locked: false,
        activeColor: active,
        activateTransparency: 1,
        inactiveColor: inactive,
        inactiveTransparency: 1,
      },
    });
  }
  records.push({ type: "ACTIVE_LAYER", id: "ACTIVE_LAYER", payload: { layerId: 1 } });
  records.push({
    type: "CANVAS",
    id: "CANVAS",
    payload: {
      originX: 0,
      originY: 0,
      unit: "mm",
      gridXSize: 10,
      gridYSize: 10,
      snapXSize: 0.5,
      snapYSize: 0.5,
      gridType: "NONE",
      multiGridType: "NONE",
      highlightValue: 0.5,
      layerBrightness: "NORMAL",
    },
  });

  const xs = part.pads.flatMap((p) => [p.x - p.w / 2, p.x + p.w / 2]);
  const ys = part.pads.flatMap((p) => [p.y - p.h / 2, p.y + p.h / 2]);
  const x0 = Math.min(...xs);
  const x1 = Math.max(...xs);
  const y0 = Math.min(...ys);
  const y1 = Math.max(...ys);

  let z = 1;
  const poly = (layerId: number, width: number, path: Array<number | string>) =>
    records.push({
      type: "POLY",
      id: uuidOf(`${part.footprintName}:poly:${z}`),
      payload: {
        groupId: 0,
        netName: "",
        layerId,
        width,
        path,
        locked: false,
        zIndex: z++,
        polyType: "NORMAL",
      },
    });

  // 丝印：本体上下两条横线；器件外形层再画一圈
  poly(3, 6, [toBuf(x0), toBuf(y1 + 4), "L", toBuf(x1), toBuf(y1 + 4)]);
  poly(3, 6, [toBuf(x0), toBuf(y0 - 4), "L", toBuf(x1), toBuf(y0 - 4)]);
  poly(48, 2, [
    toBuf(x0 - 2),
    toBuf(y0 - 2),
    "L",
    toBuf(x1 + 2),
    toBuf(y0 - 2),
    toBuf(x1 + 2),
    toBuf(y1 + 2),
    toBuf(x0 - 2),
    toBuf(y1 + 2),
    toBuf(x0 - 2),
    toBuf(y0 - 2),
  ]);
  // 装配层（Top Assembly）：与器件外形分开，方便装配图只显示本体和位号
  poly(9, 1, [
    toBuf(x0 - 4),
    toBuf(y0 - 4),
    "L",
    toBuf(x1 + 4),
    toBuf(y0 - 4),
    toBuf(x1 + 4),
    toBuf(y1 + 4),
    toBuf(x0 - 4),
    toBuf(y1 + 4),
    toBuf(x0 - 4),
    toBuf(y0 - 4),
  ]);

  for (const [padIdx, pad] of part.pads.entries()) {
    records.push({
      type: "PAD",
      // 同号焊盘可能有多个（如 SOT-223 的中脚与散热片），所以 id 带上序号
      id: uuidOf(`${part.footprintName}:pad:${padIdx}`),
      payload: {
        groupId: 0,
        netName: "",
        layerId: pad.layerId,
        num: pad.number,
        centerX: toBuf(pad.x),
        centerY: toBuf(pad.y),
        padAngle: 0,
        hole: pad.hole ? { holeType: "ROUND", width: pad.hole.w, height: pad.hole.h } : null,
        defaultPad: {
          padType: pad.shape,
          width: toBuf(pad.w),
          height: toBuf(pad.h),
          ...(pad.shape === "RECT" ? { radius: 0 } : {}),
        },
        specialPad: [],
        padOffsetX: 0,
        padOffsetY: 0,
        relativeAngle: 0,
        plated: true,
        padType: "NORMAL",
        topSolderExpansion: pad.hole ? 1.9685 : 2,
        bottomSolderExpansion: pad.hole ? 1.9685 : 2,
        topPasteExpansion: 0,
        bottomPasteExpansion: 0,
        locked: false,
        zIndex: z++,
        connectMode: null,
        spokeSpace: null,
        spokeWidth: null,
        spokeAngle: null,
        padLen: 0,
      },
    });
  }

  const attr = (key: string, value: string) => ({
    groupId: 0,
    parentId: "",
    layerId: 3,
    x: null,
    y: null,
    key,
    value,
    keyVisible: false,
    valueVisible: false,
    fontFamily: "default",
    fontSize: 67.5,
    strokeWidth: 6,
    bold: false,
    italic: false,
    origin: "LEFT_BOTTOM",
    angle: 0,
    reverse: false,
    expansion: 0,
    mirror: false,
    locked: false,
    zIndex: z++,
  });
  records.push({ type: "ATTR", id: uuidOf(`${part.footprintName}:fp-attr`), payload: attr("Footprint", part.footprintName) });
  records.push({
    type: "ATTR",
    id: uuidOf(`${part.footprintName}:dsg-attr`),
    payload: attr("Designator", `${prefixOf(part)}?`),
  });

  records.push({
    type: "META",
    id: "META",
    payload: { title: part.footprintName, description: "", tags: [part.footprintName.split("_")[0]], source: "" },
  });

  return { docType: "FOOTPRINT", uuid: footprintUuidOf(part), records };
}

/* ---------------- 符号文档 ---------------- */

function symbolDoc(part: EpruPart): Doc {
  const partId = `${part.name}.1`;
  const basis = {
    partId,
    groupId: "",
    locked: false,
  };
  const text = {
    color: null,
    fillColor: null,
    fontFamily: null,
    fontSize: null,
    strikeout: false,
    underline: false,
    italic: false,
    fontWeight: false,
    align: "LEFT_BOTTOM",
    version: "2.0",
  };

  const records: Rec[] = [
    { type: "CANVAS", id: "CANVAS", payload: { originX: 0, originY: 0 } },
    { type: "PART", id: partId, payload: { BBOX: part.body, title: partId } },
    {
      type: "ATTR",
      id: "e1",
      payload: { ...basis, zIndex: 1, parentId: "", key: "Symbol", value: part.name, keyVisible: false, valueVisible: false, x: null, y: null, rotation: 0, ...text },
    },
    {
      type: "ATTR",
      id: "e2",
      payload: { ...basis, zIndex: 2, parentId: "", key: "Designator", value: `${prefixOf(part)}?`, keyVisible: false, valueVisible: false, x: null, y: null, rotation: 0, ...text },
    },
  ];

  let z = 3;
  for (const [pinIndex, pin] of part.pins.entries()) {
    const pinId = pinRecordId(pinIndex);
    records.push({
      type: "PIN",
      id: pinId,
      payload: {
        ...basis,
        zIndex: z,
        display: true,
        x: pin.x,
        y: pin.y,
        length: pin.length,
        rotation: pin.rotation,
        color: null,
        pinShape: "NONE",
      },
    });
    z++;
    // 引脚名 / 引脚号：立创靠它们把符号引脚与封装焊盘对应起来
    records.push({
      type: "ATTR",
      id: `e${z}`,
      payload: { ...basis, zIndex: z, parentId: pinId, key: "Pin Name", value: pin.name ?? pin.number, keyVisible: false, valueVisible: false, x: pin.x / 2, y: 4, rotation: 0, ...text },
    });
    z++;
    records.push({
      type: "ATTR",
      id: `e${z}`,
      payload: { ...basis, zIndex: z, parentId: pinId, key: "Pin Number", value: pin.number, keyVisible: false, valueVisible: false, x: pin.x, y: 1, rotation: 0, ...text },
    });
    z++;
    records.push({
      type: "ATTR",
      id: `e${z}`,
      payload: {
        ...basis,
        zIndex: z,
        parentId: pinId,
        key: "Pin Type",
        value: "IN",
        keyVisible: false,
        valueVisible: false,
        x: pin.x,
        y: pin.y,
        rotation: 0,
        color: null,
        fillColor: null,
        fontFamily: null,
        fontSize: null,
        strikeout: null,
        underline: null,
        italic: null,
        fontWeight: null,
        align: "LEFT_BOTTOM",
        version: "2.0",
      },
    });
    z++;
  }

  const [bx0, by0, bx1, by1] = part.body;
  records.push({
    type: "RECT",
    id: `e${z}`,
    payload: {
      ...basis,
      zIndex: z,
      dotX1: bx0,
      dotY1: by1,
      dotX2: bx1,
      dotY2: by0,
      radiusX: 0,
      radiusY: 0,
      rotation: 0,
      strokeColor: null,
      strokeStyle: null,
      fillColor: null,
      strokeWidth: null,
      fillStyle: null,
    },
  });

  records.push({
    type: "META",
    id: "META",
    payload: {
      title: part.name,
      description: part.value,
      tags: [part.designator.startsWith("R") ? "电阻" : part.designator.startsWith("C") ? "电容" : "连接器"],
      docType: 2,
      source: "",
    },
  });

  return { docType: "SYMBOL", uuid: symbolUuidOf(part), records };
}

/* ---------------- 器件文档（DEVICE，全部信息在 META.attributes 里） ---------------- */

function deviceDoc(part: EpruPart): Doc {
  const symbolUuid = symbolUuidOf(part);
  const footprintUuid = footprintUuidOf(part);
  const attributes: Record<string, string> = {
    "Add into BOM": "yes",
    "Convert to PCB": "yes",
    "Symbol": symbolUuid,
    "Designator": `${prefixOf(part)}?`,
    "Footprint": footprintUuid,
    "Type": part.designator.startsWith("J") ? "连接器" : "元件",
    "Value": part.value,
    "Name": "={Value}",
    "Description": part.value,
    "SymbolName": JSON.stringify({ name: part.name, uuid: symbolUuid, source: "" }),
    "FootprintName": JSON.stringify({ name: part.footprintName, uuid: footprintUuid, source: "" }),
  };
  // 厂家型号是纯文本属性，写它不会触发立创「属性与供应商编号不匹配」的 DRC；
  // 导入器（src/import/epro2.ts）靠它把器件认回本地库，否则导回来只剩一片 MISSING-xxx。
  if (part.mpn) attributes["Manufacturer Part"] = part.mpn;
  // 只有核验过的立创编号才写供应商字段：写了但属性对不上，
  // 立创 DRC 会报「元件的属性与供应商编号不匹配」。
  if (part.supplier) {
    const s = part.supplier;
    attributes["Supplier Part"] = s.lcsc;
    attributes["Supplier"] = "LCSC";
    if (s.footprint) attributes["Supplier Footprint"] = s.footprint;
    if (s.manufacturer) attributes["Manufacturer"] = s.manufacturer;
    if (s.mpn) {
      attributes["Manufacturer Part"] = s.mpn;
      attributes["LCSC Part Name"] = s.mpn;
    }
  } else if (part.lcsc) {
    attributes["Supplier Part"] = part.lcsc;
    attributes["Supplier"] = "LCSC";
  }
  return {
    docType: "DEVICE",
    uuid: deviceUuidOf(part),
    records: [
      {
        type: "META",
        id: "META",
        payload: { title: part.name, tags: [], source: "", images: [], attributes },
      },
    ],
  };
}

/* ---------------- 原理图 ---------------- */

interface Wire {
  /** 折线端点：原理图单位（10mil），两点以上会被拆成多条 LINE 共用一个 lineGroup */
  points: Array<[number, number]>;
  net: string;
}

/** 一条网络用一组线段表达：同一条 WIRE 下多条 LINE，允许 T 形分支 */
export interface NetWire {
  net: string;
  segments: Array<[[number, number], [number, number]]>;
}

/**
 * 一页原理图的输入。多页设计里每页各自排版、各自出 COMPONENT / WIRE，
 * 但共用整个工程里的 SYMBOL / FOOTPRINT / DEVICE 文档。
 */
export interface Epro2Page {
  /** 页 id，只用于生成稳定 uuid 与报错提示 */
  id?: string;
  /** 页名（立创里显示在页签上） */
  title: string;
  parts: EpruPart[];
  placement?: Array<{ name: string; x: number; y: number }>;
  wires?: Array<{ from: [string, string]; to: [string, string]; net: string }>;
  nets?: NetWire[];
  /** 功能块外框与块标题；坐标是 10mil 单位 */
  blocks?: Array<{ label: string; x0: number; y0: number; x1: number; y1: number }>;
  unusedPins?: string[];
}

const SCH_ATTR_TEXT = {
  color: null,
  fontFamily: null,
  fontSize: null,
  fontWeight: null,
  italic: null,
  underline: null,
};

function schPageDoc(
  page: Epro2Page,
  placed: Array<{ part: EpruPart; x: number; y: number }>,
  wires: Wire[],
  nets: NetWire[],
  schUuid: string,
  pageIndex: number,
  pageCount: number,
  projectTitle: string,
): Doc {
  const unusedPins = page.unusedPins ?? [];
  const records: Rec[] = [
    {
      type: "META",
      id: "META",
      payload: { title: page.title, schematic: schUuid, source: "", zIndex: pageIndex + 1 },
    },
    { type: "CANVAS", id: "CANVAS", payload: { originX: 0, originY: 0 } },
  ];

  // 图框与标题栏：A4 横向 1170×825；内容区 44..1126 × 44..690，标题栏压在右下
  const frameLine = (x1: number, y1: number, x2: number, y2: number, group: string) => {
    records.push({
      type: "LINE",
      id: uuidOf(`frame:${pageIndex}:${group}:${records.length}`),
      payload: {
        fillColor: null,
        fillStyle: null,
        strokeColor: null,
        strokeStyle: null,
        strokeWidth: null,
        startX: x1,
        startY: y1,
        endX: x2,
        endY: y2,
        lineGroup: uuidOf(`frame-group:${pageIndex}:${group}`),
      },
    });
  };
  const frameText = (x: number, y: number, value: string, size: number, align = "LEFT_BOTTOM") => {
    records.push({
      type: "TEXT",
      id: uuidOf(`frame-text:${pageIndex}:${value}:${x}:${y}`),
      payload: {
        x,
        y,
        rotation: 0,
        color: null,
        fontFamily: null,
        fontSize: size,
        fontWeight: null,
        italic: null,
        underline: null,
        align,
        value,
        fillColor: null,
        zIndex: 1,
        locked: false,
      },
    });
  };

  frameLine(24, 24, 1146, 24, "outer");
  frameLine(1146, 24, 1146, 801, "outer");
  frameLine(1146, 801, 24, 801, "outer");
  frameLine(24, 801, 24, 24, "outer");
  frameLine(36, 36, 1134, 36, "inner");
  frameLine(1134, 36, 1134, 789, "inner");
  frameLine(1134, 789, 36, 789, "inner");
  frameLine(36, 789, 36, 36, "inner");

  // 右下标题栏
  frameLine(620, 700, 1134, 700, "title");
  frameLine(620, 700, 620, 789, "title");
  frameLine(620, 730, 1134, 730, "title");
  frameLine(620, 760, 1134, 760, "title");
  frameLine(780, 700, 780, 789, "title");
  frameLine(980, 700, 980, 789, "title");
  frameText(630, 720, projectTitle, 16);
  frameText(630, 750, page.title, 11);
  frameText(790, 720, "原理图", 11);
  frameText(790, 750, "A4", 11);
  frameText(990, 720, `第 ${pageIndex + 1} 页 / 共 ${pageCount} 页`, 10);
  frameText(990, 750, buildDay(), 9);

  // 功能块框 + 块标题
  for (const b of page.blocks ?? []) {
    frameLine(b.x0, b.y0, b.x1, b.y0, "block");
    frameLine(b.x1, b.y0, b.x1, b.y1, "block");
    frameLine(b.x1, b.y1, b.x0, b.y1, "block");
    frameLine(b.x0, b.y1, b.x0, b.y0, "block");
    frameText(b.x0 + 5, b.y1 - 5, b.label, 11);
  }

  const compAttr = (key: string, value: string, extra: Record<string, unknown> = {}) => ({
    x: null,
    y: null,
    rotation: 0,
    ...SCH_ATTR_TEXT,
    align: null,
    value,
    keyVisible: null,
    valueVisible: null,
    key,
    fillColor: null,
    parentId: "",
    zIndex: 1,
    locked: false,
    ...extra,
  });

  const unused = new Set(unusedPins);

  placed.forEach(({ part, x, y }, idx) => {
    const compId = uuidOf(`${part.name}:comp`);
    records.push({
      type: "COMPONENT",
      id: compId,
      payload: { partId: `${part.name}.1`, x, y, rotation: 0, isMirror: false, attrs: {}, zIndex: idx + 1 },
    });
    const kids: Array<[string, string, Record<string, unknown>]> = [
      ["Symbol", symbolUuidOf(part), { zIndex: 2 }],
      ["Device", deviceUuidOf(part), { zIndex: 3 }],
      ["Designator", part.designator, { zIndex: 4, valueVisible: true, x: x - 15, y: y + 12 }],
      ["Footprint", footprintUuidOf(part), { zIndex: 5 }],
      ["Name", part.value, { zIndex: 6, valueVisible: true, x: x + 15, y: y - 12 }],
      ["Unique ID", `gge${uuidOf(`${part.name}:uid`).slice(0, 6)}`, { zIndex: 7 }],
    ];
    // 实例上也带一份供应商属性，和立创自己保存的组件结构一致
    if (part.supplier) {
      const s = part.supplier;
      kids.push(["Supplier Part", s.lcsc, { zIndex: 8 }]);
      kids.push(["Supplier", "LCSC", { zIndex: 9 }]);
      if (s.footprint) kids.push(["Supplier Footprint", s.footprint, { zIndex: 10 }]);
      if (s.manufacturer) kids.push(["Manufacturer", s.manufacturer, { zIndex: 13 }]);
      if (s.mpn) {
        kids.push(["Manufacturer Part", s.mpn, { zIndex: 11 }]);
        kids.push(["LCSC Part Name", s.mpn, { zIndex: 12 }]);
      }
    }
    for (const [key, value, extra] of kids) {
      const payload = compAttr(key, value, extra);
      payload.parentId = compId;
      records.push({ type: "ATTR", id: uuidOf(`${part.name}:attr:${key}`), payload });
    }

    // 没接网络的引脚：挂一条 NO_CONNECT 属性，立创就把它画成非连接标识，不再报「引脚悬空」
    part.pins.forEach((pin, i) => {
      if (!unused.has(`${part.name}.${pin.number}`)) return;
      records.push({
        type: "ATTR",
        id: uuidOf(`${part.name}:NC:${pin.number}`),
        payload: {
          parentId: `${compId}-${pinRecordId(i)}`,
          key: "NO_CONNECT",
          x: x + pin.x,
          y: y + pin.y,
          value: "yes",
          zIndex: 100 + i,
        },
      });
    });
  });

  let wireZ = 8;
  const pushWire = (net: string, segments: Array<[[number, number], [number, number]]>, seed: string) => {
    const wireId = uuidOf(seed);
    const z = wireZ;
    wireZ += 3;
    records.push({ type: "WIRE", id: wireId, payload: { zIndex: z, locked: false } });
    segments.forEach(([a, b], i) => {
      records.push({
        type: "LINE",
        id: uuidOf(`line:${wireId}:${i}`),
        payload: {
          fillColor: null,
          fillStyle: null,
          strokeColor: null,
          strokeStyle: null,
          strokeWidth: null,
          startX: a[0],
          startY: a[1],
          endX: b[0],
          endY: b[1],
          lineGroup: wireId,
        },
      });
    });
    const tail = segments[segments.length - 1][1];
    const netAttr = compAttr("NET", net, { zIndex: z + 1, valueVisible: true, x: tail[0], y: tail[1] });
    netAttr.parentId = wireId;
    records.push({ type: "ATTR", id: uuidOf(`${wireId}:net`), payload: netAttr });
    const relAttr = compAttr("Relevance", "[]", { zIndex: z + 2 });
    relAttr.parentId = wireId;
    records.push({ type: "ATTR", id: uuidOf(`${wireId}:rel`), payload: relAttr });
  };

  for (const wire of wires) {
    const segments: Array<[[number, number], [number, number]]> = [];
    for (let i = 0; i < wire.points.length - 1; i++) segments.push([wire.points[i], wire.points[i + 1]]);
    pushWire(wire.net, segments, `wire:${wire.net}:${wire.points.map((p) => p.join(",")).join(";")}`);
  }
  for (const n of nets) {
    pushWire(n.net, n.segments, `net:${n.net}:${n.segments.map((s) => s.flat().join(",")).join(";")}`);
  }

  return { docType: "SCH_PAGE", uuid: uuidOf(`sch-page:${page.id ?? page.title}:${pageIndex}`), records };
}

/* ---------------- 工程装配 ---------------- */

export interface Epro2Options {
  title: string;
  /** 单页写法的器件列表；多页请用 pages */
  parts?: EpruPart[];
  /** 器件在原理图上的摆放（10mil 单位）与连线；不填则横向排开、相邻引脚连线 */
  placement?: Array<{ name: string; x: number; y: number }>;
  wires?: Array<{ from: [string, string]; to: [string, string]; net: string }>;
  /** 按网络给出的树状导线（真实设计走这条路，坐标已含引脚位置） */
  nets?: NetWire[];
  /** 没接网络的引脚（"U1.2"），会给它们挂非连接标识 */
  unusedPins?: string[];
  /** 多页原理图：每页一份 SCH_PAGE，共用一个 SCH 文档与器件库 */
  pages?: Epro2Page[];
}

export interface Epro2Result {
  zipPath: string;
  epruPath: string;
  epruName: string;
  docs: number;
  components: number;
  /** 每页的页名，顺序与 SCH_PAGE 的 zIndex 一致 */
  pages: string[];
  text: string;
}

export function writeEpro2(outDir: string, opts: Epro2Options): Epro2Result {
  mkdirSync(outDir, { recursive: true });
  // ticket 只是记录序号：每次出包从头编号，保证同一份 IR 生成的 .epru 逐字节稳定
  docTicket = 900000;

  const boardUuid = uuidOf("board:1");
  const schUuid = uuidOf("sch:1");

  // 没显式给 pages 时，把单页字段包成第 1 页，老调用方行为不变
  const pages: Epro2Page[] =
    opts.pages && opts.pages.length
      ? opts.pages
      : [
          {
            title: "P1",
            parts: opts.parts ?? [],
            placement: opts.placement,
            wires: opts.wires,
            nets: opts.nets,
            unusedPins: opts.unusedPins,
          },
        ];

  if (!pages.some((p) => p.parts.length)) throw new Error("epro2 导出没有任何器件");

  const resolved = pages.map((page) => {
    const placed = page.parts.map((part, i) => {
      const p = page.placement?.find((q) => q.name === part.name);
      return { part, x: p ? p.x : 200 + i * 200, y: p ? p.y : -200 };
    });

    const pinPoint = (partName: string, pinNumber: string): [number, number] => {
      const item = placed.find((p) => p.part.name === partName);
      if (!item) throw new Error(`页 ${page.title} 的摆放里没有 ${partName}`);
      const pin = item.part.pins.find((p) => p.number === pinNumber);
      if (!pin) throw new Error(`${partName} 没有引脚 ${pinNumber}`);
      // 本切片所有引脚 y = 0、旋转 0，所以热端 = 器件原点 + 引脚坐标
      return [item.x + pin.x, item.y + pin.y];
    };

    // 默认连法：相邻器件首尾相接，最后再用一条绕到下方的折线把两端引脚接上，
    // 保证没有悬空引脚（立创 DRC 会报「发现元件引脚悬空」）。
    const pinAt = (item: (typeof placed)[number], idx: number): [number, number] => {
      const pin = item.part.pins[idx];
      return [item.x + pin.x, item.y + pin.y];
    };

    const wires: Wire[] = page.wires
      ? page.wires.map((w) => ({ points: [pinPoint(w.from[0], w.from[1]), pinPoint(w.to[0], w.to[1])], net: w.net }))
      : page.nets
        ? []
        : placed.slice(0, -1).map((item, i) => {
            const next = placed[i + 1];
            return {
              points: [pinAt(item, item.part.pins.length - 1), pinAt(next, 0)],
              net: `NET_${i + 1}`,
            };
          });

    if (!page.wires && !page.nets && placed.length > 1) {
      const first = placed[0];
      const last = placed[placed.length - 1];
      const a = pinAt(first, 0);
      const b = pinAt(last, last.part.pins.length - 1);
      const detour = a[1] - 80;
      wires.push({
        points: [a, [a[0], detour], [b[0], detour], b],
        net: `NET_${wires.length + 1}`,
      });
    }

    return { page, placed, wires };
  });

  // 同一器件只写一份 SYMBOL / DEVICE / FOOTPRINT 文档
  const allParts = [...new Map(pages.flatMap((p) => p.parts).map((p) => [p.name, p])).values()];

  const docs: Doc[] = [
    { docType: "BOARD", uuid: boardUuid, records: [{ type: "META", id: "META", payload: { title: "Board1", zIndex: 1 } }] },
    pcbDoc(boardUuid),
    {
      docType: "SCH",
      uuid: schUuid,
      records: [{ type: "META", id: "META", payload: { title: "Schematic1", source: "", board: boardUuid, zIndex: null } }],
    },
    ...resolved.map(({ page, placed, wires }, i) =>
      schPageDoc(page, placed, wires, page.nets ?? [], schUuid, i, pages.length, opts.title),
    ),
    // 符号按实例、封装按封装名去重；器件放最后，引用前面的符号与封装
    ...allParts.map(symbolDoc),
    ...[...new Map(allParts.map((p) => [p.footprintName, p])).values()].map(footprintDoc),
    ...allParts.map(deviceDoc),
  ];

  const text = docs.map(renderDoc).join("");
  const epruName = `${opts.title}.epru`;
  const epruPath = join(outDir, epruName);
  writeFileSync(epruPath, text, "utf8");

  const project2 = {
    title: opts.title,
    cbb_project: false,
    editorVersion: "4.1.105",
    introduction: "",
    description: "",
    custom_tags: "[]",
  };
  const zipPath = join(outDir, `${opts.title}.epro2`);
  writeZipEntries(zipPath, [
    { name: "project2.json", data: Buffer.from(JSON.stringify(project2, null, 2), "utf8") },
    { name: epruName, data: Buffer.from(text, "utf8") },
  ]);

  return {
    zipPath,
    epruPath,
    epruName,
    docs: docs.length,
    components: resolved.reduce((n, r) => n + r.placed.length, 0),
    pages: pages.map((p, i) => p.title || `P${i + 1}`),
    text,
  };
}


/* ---------------- 自检：把自己的输出读回来 ---------------- */

interface ParsedDoc {
  docType: string;
  uuid: string;
  records: Array<{ type: string; id: string; payload: any }>;
}

function parseObj(text: string, i: number): [any, number] {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let j = i; j < text.length; j++) {
    const ch = text[j];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return [JSON.parse(text.slice(i, j + 1)), j + 1];
    }
  }
  throw new Error(`位置 ${i} 处的 JSON 没闭合`);
}

/**
 * DOCHEAD 记录头。
 *
 * 刻意用正则而不是常量字符串 `{"type":"DOCHEAD"`：空格风格各家不一样。
 * 我们自己的 Python 写回（tools/kicad_pcb_ir.py）产出的是 `{"type": "DOCHEAD"`，
 * 立创导出的文件同样带空格。以前拿常量去 indexOf，读到这类文件会一条文档都找不到，
 * 而且**不报错**——返回空数组，上层以为「这文件没东西」。往返测试就是撞在这上面。
 */
const DOCHEAD_RE = /\{\s*"type"\s*:\s*"DOCHEAD"/g;

/** 位置 p 处是不是一个 DOCHEAD 记录头（用于切段循环里的提前退出判断） */
function docHeadAt(text: string, p: number): boolean {
  return /^\{\s*"type"\s*:\s*"DOCHEAD"/.test(text.slice(p, p + 40));
}

export function parseEpru(text: string): ParsedDoc[] {
  // 真实工程里偶尔会有解析器不认识的记录（例如某些版本的图元写法），
  // 逐条推进会被带偏，所以先按 DOCHEAD 把文件切成段，每段独立解析；
  // 某一段解析失败只丢这一段，不会把后面的符号/器件库一起吞掉。
  const starts: number[] = [];
  DOCHEAD_RE.lastIndex = 0;
  for (let m = DOCHEAD_RE.exec(text); m; m = DOCHEAD_RE.exec(text)) starts.push(m.index);

  const docs: ParsedDoc[] = [];
  for (let k = 0; k < starts.length; k++) {
    const start = starts[k];
    const end = k + 1 < starts.length ? starts[k + 1] : text.length;
    try {
      const [, afterHead] = parseObj(text, start);
      let p = afterHead;
      while (p < end && (text[p] === "|" || /\s/.test(text[p]))) p++;
      if (p >= end) continue;
      const [meta, afterMeta] = parseObj(text, p);
      p = afterMeta;
      // DOCHEAD 的元信息同样以 `|` 收尾，先吃掉它再进入记录循环
      while (p < end && /\s/.test(text[p])) p++;
      if (text[p] === "|") p++;

      const records: ParsedDoc["records"] = [];
      while (p < end) {
        while (p < end && /\s/.test(text[p])) p++;
        if (p >= end || docHeadAt(text, p)) break;
        const [rh, rhEnd] = parseObj(text, p);
        // 记录格式固定为 head||payload|；payload 可以为空（真实工程里有
        // `...}|||` 这种空负载记录）。这里必须按分隔符逐个推进：
        // 若像以前那样把所有 `|` 一并跳过，空负载记录会把下一条记录的
        // head 当成自己的 payload，解析从这条起永久错位。
        let q = rhEnd;
        while (q < end && /\s/.test(text[q])) q++;
        if (text[q] === "|") q++;
        while (q < end && /\s/.test(text[q])) q++;
        if (text[q] === "|") q++;
        let payload: any = null;
        if (text[q] === "|") {
          q++;
        } else if (text[q] === "{") {
          const [pl, plEnd] = parseObj(text, q);
          payload = pl;
          q = plEnd;
          if (text[q] === "|") q++;
        }
        records.push({ type: rh.type, id: rh.id, payload });
        p = q;
      }
      docs.push({ docType: meta.docType, uuid: meta.uuid, records });
    } catch {
      // 该段格式不认识：跳过，继续下一份文档
    }
  }
  return docs;
}

export interface EpruCheckOptions {
  /**
   * 必须连到导线的引脚（"R1.1" 形式）。真实设计里没接网络的上拉/悬空脚是正常的，
   * 传了这个集合就只对「本来该连」的引脚做悬空判断。
   */
  required?: Set<string>;
  /** 期望的页数；多页导出用它防止「页丢了但自检仍然通过」 */
  expectedPages?: number;
}

export interface EpruCheck {
  ok: boolean;
  problems: string[];
  /** 本来就没接网络的引脚（"R1.1" 形式），不算错误 */
  unconnected: string[];
  stats: {
    docs: number;
    pages: number;
    components: number;
    nets: number;
    pins: number;
    footprints: number;
    symbols: number;
    devices: number;
  };
}

/** 结构自检：组件 → 器件 → 符号/封装 是否闭环，引脚与焊盘是否一一对应 */
export function checkEpru(text: string, opts: EpruCheckOptions = {}): EpruCheck {
  const problems: string[] = [];
  const unconnected: string[] = [];
  const docs = parseEpru(text);
  const byUuid = new Map(docs.filter((d) => d.uuid).map((d) => [d.uuid, d]));

  const symbols = docs.filter((d) => d.docType === "SYMBOL");
  const footprints = docs.filter((d) => d.docType === "FOOTPRINT");
  const devices = docs.filter((d) => d.docType === "DEVICE");
  const pages = docs.filter((d) => d.docType === "SCH_PAGE");
  const sch = docs.find((d) => d.docType === "SCH");
  if (!sch) problems.push("缺少 SCH 文档");
  if (!docs.some((d) => d.docType === "BOARD")) problems.push("缺少 BOARD 文档");
  if (!pages.length) problems.push("缺少 SCH_PAGE 页");
  if (opts.expectedPages !== undefined && pages.length !== opts.expectedPages) {
    problems.push(`页数不符：期望 ${opts.expectedPages} 页，实际 ${pages.length} 页`);
  }
  if (sch) {
    const board = sch.records.find((r) => r.type === "META")?.payload?.board;
    if (board && !byUuid.has(board)) problems.push(`SCH 引用的 BOARD ${board} 不存在`);
  }

  let components = 0;
  let nets = 0;
  let pins = 0;
  /** 位号跨页重复 = 同一个器件被画了两遍，转 PCB 会重复出料 */
  const designatorPage = new Map<string, string>();
  for (const page of pages) {
    const meta = page.records.find((r) => r.type === "META")?.payload;
    if (!meta?.title) problems.push(`页 ${page.uuid} 缺少页名`);
    if (!meta?.schematic || !byUuid.has(meta.schematic)) problems.push(`页 ${meta?.title} 的 schematic 引用无效`);
    const comps = page.records.filter((r) => r.type === "COMPONENT");
    components += comps.length;
    const pinPoints: Array<{ label: string; at: string }> = [];
    for (const comp of comps) {
      const attrs = page.records.filter((r) => r.type === "ATTR" && r.payload?.parentId === comp.id);
      const grab = (k: string) => attrs.find((a) => a.payload.key === k)?.payload.value;
      const devUuid = grab("Device");
      const dev = devUuid ? byUuid.get(devUuid) : undefined;
      if (!dev) {
        problems.push(`组件 ${comp.id} 的 Device 引用无效（${devUuid ?? "空"}）`);
        continue;
      }
      const a = dev.records[0]?.payload?.attributes ?? {};
      if (!a.Footprint || !byUuid.get(a.Footprint)) problems.push(`器件 ${a.SymbolName ?? dev.uuid} 的 Footprint 引用无效`);
      if (!a.Symbol || !byUuid.get(a.Symbol)) problems.push(`器件 ${dev.uuid} 的 Symbol 引用无效`);
      const designator = grab("Designator");
      if (designator === undefined) {
        problems.push(`组件 ${comp.id} 缺少 Designator`);
      } else {
        const prev = designatorPage.get(designator);
        if (prev !== undefined) problems.push(`位号 ${designator} 同时出现在页 ${prev} 与 ${meta?.title}`);
        else designatorPage.set(designator, meta?.title ?? page.uuid);
      }

      // 引脚热端落在导线端点集合里，才算「没有悬空引脚」
      const sym = a.Symbol ? byUuid.get(a.Symbol) : undefined;
      const pos = comp.payload ?? {};
      if (sym && (pos.rotation ?? 0) === 0 && !pos.isMirror) {
        for (const pin of sym.records.filter((r) => r.type === "PIN")) {
          const num = sym.records.find(
            (r) => r.type === "ATTR" && r.payload?.parentId === pin.id && r.payload.key === "Pin Number",
          )?.payload?.value;
          pinPoints.push({
            label: `${grab("Designator") ?? comp.id}.${num ?? "?"}`,
            at: `${pos.x + pin.payload.x},${pos.y + pin.payload.y}`,
          });
        }
      }
    }
    const wires = page.records.filter((r) => r.type === "WIRE");
    nets += wires.length;
    for (const w of wires) {
      const lines = page.records.filter((r) => r.type === "LINE" && r.payload?.lineGroup === w.id);
      if (!lines.length) problems.push(`导线 ${w.id} 没有任何 LINE 图元`);
      const net = page.records.find((r) => r.type === "ATTR" && r.payload?.parentId === w.id && r.payload.key === "NET");
      if (!net) problems.push(`导线 ${w.id} 没有 NET 属性`);
    }
    const ends = new Set(
      page.records
        .filter((r) => r.type === "LINE")
        .flatMap((r) => [`${r.payload.startX},${r.payload.startY}`, `${r.payload.endX},${r.payload.endY}`]),
    );
    for (const pin of pinPoints) {
      if (ends.has(pin.at)) continue;
      // 没有 required 时保持严格：所有引脚都必须连到导线（v2 切片的反向验证依赖这条）
      if (!opts.required || opts.required.has(pin.label)) {
        problems.push(`引脚 ${pin.label} 悬空（${pin.at} 处没有导线端点）`);
      } else {
        unconnected.push(pin.label);
      }
    }
    pins += pinPoints.length;
  }

  for (const sym of symbols) {
    const pins = sym.records.filter((r) => r.type === "PIN");
    const part = sym.records.find((r) => r.type === "PART")?.payload;
    if (!part?.title) problems.push(`符号 ${sym.uuid} 缺少 PART`);
    for (const pin of pins) {
      const num = sym.records.find(
        (r) => r.type === "ATTR" && r.payload?.parentId === pin.id && r.payload.key === "Pin Number",
      )?.payload?.value;
      if (!num) problems.push(`符号 ${sym.uuid} 引脚 ${pin.id} 缺少 Pin Number`);
    }
  }

  for (const dev of devices) {
    const a = dev.records[0]?.payload?.attributes ?? {};
    const fp = a.Footprint ? byUuid.get(a.Footprint) : undefined;
    const sym = a.Symbol ? byUuid.get(a.Symbol) : undefined;
    if (!fp || !sym) continue;
    const pads = new Set(fp.records.filter((r) => r.type === "PAD").map((r) => r.payload.num));
    const pins = new Set(
      sym.records
        .filter((r) => r.type === "ATTR" && r.payload?.key === "Pin Number")
        .map((r) => r.payload.value),
    );
    for (const n of pins) if (!pads.has(n)) problems.push(`${a.FootprintName ?? dev.uuid} 缺少引脚 ${n} 对应的焊盘`);
  }

  return {
    ok: problems.length === 0,
    problems,
    unconnected,
    stats: {
      docs: docs.length,
      pages: pages.length,
      components,
      nets,
      pins,
      footprints: footprints.length,
      symbols: symbols.length,
      devices: devices.length,
    },
  };
}

/* ---------------- 最小切片：3 个器件 ---------------- */

export function sliceParts(): EpruPart[] {
  return [
    {
      name: "RES-0402",
      designator: "R1",
      value: "10kΩ",
      footprintName: "R0402",
      body: [-10, -4, 10, 4],
      pins: [
        { number: "1", x: -20, y: 0, length: 10, rotation: 0 },
        { number: "2", x: 20, y: 0, length: 10, rotation: 180 },
      ],
      pads: [
        { number: "1", x: -17.04, y: 0, w: 22.27, h: 21.26, shape: "RECT", layerId: 1 },
        { number: "2", x: 17.04, y: 0, w: 22.27, h: 21.26, shape: "RECT", layerId: 1 },
      ],
    },
    {
      name: "CAP-0402",
      designator: "C1",
      value: "1uF",
      footprintName: "C0402",
      body: [-10, -5, 10, 5],
      pins: [
        { number: "1", x: -20, y: 0, length: 10, rotation: 0 },
        { number: "2", x: 20, y: 0, length: 10, rotation: 180 },
      ],
      pads: [
        { number: "1", x: -17.04, y: 0, w: 22.27, h: 23.62, shape: "RECT", layerId: 1 },
        { number: "2", x: 17.04, y: 0, w: 22.27, h: 23.62, shape: "RECT", layerId: 1 },
      ],
    },
    {
      name: "HDR-1X02-2.54",
      designator: "J1",
      value: "2.54mm 1x2",
      footprintName: "HDR-TH_1X2-P2.54",
      body: [-10, -8, 10, 8],
      pins: [
        { number: "1", x: -20, y: 0, length: 10, rotation: 0 },
        { number: "2", x: 20, y: 0, length: 10, rotation: 180 },
      ],
      pads: [
        { number: "1", x: -50, y: 0, w: 67, h: 67, shape: "ELLIPSE", hole: { w: 39.37, h: 39.37 }, layerId: 12 },
        { number: "2", x: 50, y: 0, w: 67, h: 67, shape: "ELLIPSE", hole: { w: 39.37, h: 39.37 }, layerId: 12 },
      ],
    },
  ];
}
