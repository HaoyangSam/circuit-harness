import type { DesignModel } from "../model.js";
import type { LayoutConstraint } from "../ir/schema.js";
import { deriveLayoutConstraints, mergeConstraints } from "./pcb-constraints.js";
import { footprintFor, isOfficialFootprint, rfKeepoutsFor, type FootprintGeom, type FootprintKeepout } from "./footprints.js";
import { generatedFootprintName } from "./kicad-fp.js";

/**
 * PcbSpec 的契约版本。
 *
 * 这份 spec 是 TS → Python（tools/pcb_layout.py）的主契约，之前是唯一没有版本号的
 * 跨语言文件：字段含义一旦分叉（比如宽度从 mm 改成别的单位），Python 那边不会报错，
 * 只会安静地产出一块尺寸不对的板。现在两端都带上版本，对不上就当场停。
 * 改字段时先想清楚是加字段（兼容，版本不变）还是改含义（必须升版本）。
 */
export const PCB_SPEC_SCHEMA = "circuit-harness/pcb-spec@1" as const;

/**
 * PCB 布局输入：把 IR 的器件与网络整理成 pcbnew 能直接吃的规格。
 * 封装优先用 KiCad 官方库命名；官方库没有的（导入器件的 LCSC 封装）
 * 用真实工程里的焊盘几何生成本地 .kicad_mod，出板时优先加载本地库。
 */
export interface PcbSpec {
  schema: typeof PCB_SPEC_SCHEMA;
  width: number;
  components: Array<{
    ref: string;
    footprint: string;
    pads: Record<string, string>;
    /** 封装禁布区（mm，与 KiCad 封装局部坐标一致）：天线净空等，布局/铺铜/布线都要避开 */
    keepouts?: FootprintKeepout[];
  }>;
  /** layoutHints.constraints：布局约束，由 pcb_layout.py 执行并复核 */
  constraints: LayoutConstraint[];
  /** 从网表自动推导的约束说明（为什么加这条），写进布局报告 */
  constraintNotes?: string[];
  /** 电源/地网络名：pcb_layout.py 用来区分去耦电容和普通信号电容 */
  powerNets?: string[];
  /**
   * 电源网的默认线宽（mm）。不填时 pcb_layout.py 用 0.32。
   * 这个字段以前只在 Python 侧被读取、TS 侧根本没声明——契约测试就是这么发现它的。
   */
  powerWidthMm?: number;
  /** 出板收尾：安装孔、圆角、GND 铺铜、丝印整理；不写则全部默认开启 */
  finish?: PcbFinishOptions;
  /** 本地生成的封装库（lib 名 → 目录），由 buildPcb 写盘后填入 */
  footprintLibs?: Record<string, string>;
  /** 需要生成 .kicad_mod 的封装；只在本进程内用，不写进 pcb-spec.json */
  generated?: FootprintGeom[];
  /**
   * 本该用官方封装、但本机 KiCad 库里找不到，退回样本几何的器件。
   * 写进日志让人知道「这块板的哪个器件用的不是官方库」。
   */
  fallbackNotes?: string[];
}

export interface PcbFinishOptions {
  /** 四角 M2 安装孔；板小于 25×25mm 时自动跳过 */
  mountingHoles: boolean;
  /** 板框圆角半径（mm）；0 表示直角 */
  cornerRadiusMm: number;
  /** 顶层/底层 GND 铺铜 */
  gndPour: boolean;
  /** 铺铜后打 GND 缝合过孔 */
  stitchVias: boolean;
  /** 位号移出焊盘/过孔并水平摆放 */
  silkCleanup: boolean;
}

/**
 * 粗略估算板宽：按器件数量扩容，避免一列排到底
 *
 * @param opts.footprintExists 判断「这个官方封装名在本机 KiCad 库里是否真的存在」。
 *   不传时假定都存在（纯函数行为不变）；真正出板时由 backends/pcb.ts 传真实实现。
 */
export function buildPcbSpec(
  model: DesignModel,
  opts: { footprintExists?: (name: string) => boolean } = {},
): PcbSpec {
  const n = model.components.length;
  const width = n <= 12 ? 55 : n <= 25 ? 65 : 90;

  const exists = opts.footprintExists ?? (() => true);
  const generated = new Map<string, FootprintGeom>();
  const missing: string[] = [];
  const fallbackNotes: string[] = [];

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

      let footprint = c.footprint;
      let keepouts: FootprintKeepout[] = [];
      const official = isOfficialFootprint(footprint);
      // 名字像官方封装还不够，得确认这台机器的 KiCad 库里真有这个件。
      // 升级 KiCad 会改名/删件，只按名字判断会在建板时炸在 Python 里。
      const officialUsable = official && exists(footprint);
      if (!officialUsable) {
        try {
          const geom = footprintFor(footprint, {
            pins: c.part.pins.map((p) => p.num),
            sourceName: c.part.footprintSource,
          });
          const file = generatedFootprintName(geom.name);
          generated.set(file, geom);
          footprint = `gen:${file}`;
          keepouts = geom.keepouts ?? [];
          if (official) {
            fallbackNotes.push(
              `${c.ref}（${c.part.id}）的官方封装 ${c.footprint} 在本机 KiCad 库里不存在，` +
                `改用样本几何生成（${geom.pads.length} 个焊盘）`,
            );
          }
        } catch (e) {
          missing.push(`${c.ref}（${c.part.id}）${e instanceof Error ? `：${e.message}` : ""}`);
        }
      } else {
        // 官方封装直接用时 footprintFor 不会被调用，禁布区要按封装名单独查表
        keepouts = rfKeepoutsFor(footprint);
        if (!keepouts.length && c.part.footprintSource) keepouts = rfKeepoutsFor(c.part.footprintSource);
      }

      return keepouts.length
        ? { ref: c.ref, footprint, pads, keepouts }
        : { ref: c.ref, footprint, pads };
    });

  if (missing.length) {
    throw new Error(
      `以下器件没有可用的封装几何，无法出板：\n  - ${missing.slice(0, 8).join("\n  - ")}` +
        (missing.length > 8 ? `\n  …共 ${missing.length} 个` : ""),
    );
  }

  // 布局约束 = 用户显式写的 + 网表推导出来的。
  // 用户只写“哪个器件用哪个封装”也必须能出可用的板，所以晶振/去耦/复位/
  // USB 这些“必须贴脚”的关系由工具自己认，不指望人记得补。
  const derived = deriveLayoutConstraints(model);
  const userConstraints = model.design.layoutHints?.constraints ?? [];
  const merged = mergeConstraints(userConstraints, derived.constraints);

  return {
    schema: PCB_SPEC_SCHEMA,
    width,
    components,
    constraints: merged.constraints,
    constraintNotes: [
      ...derived.notes,
      ...(derived.constraints.length
        ? [`共推导 ${derived.constraints.length} 条关键约束，其中新增 ${merged.added} 条、并入用户约束 ${merged.merged} 条`]
        : []),
    ],
    powerNets: model.nets
      .filter((n) => n.class === "power" || n.class === "ground")
      .map((n) => n.name),
    finish: {
      mountingHoles: true,
      cornerRadiusMm: 2.0,
      gndPour: true,
      stitchVias: true,
      silkCleanup: true,
    },
    generated: [...generated.values()],
    fallbackNotes,
  };
}
