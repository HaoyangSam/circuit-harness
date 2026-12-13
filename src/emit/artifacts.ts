import type { DesignModel } from "../model.js";
import type { Issue, Severity } from "../ir/issues.js";
import type { SchematicLayout } from "../layout/schematic.js";
import { cropSvg } from "../render/schematic.js";

const esc = (s: string) => s.replace(/\|/g, "\\|");

export function bomRows(model: DesignModel) {
  const map = new Map<
    string,
    {
      mpn: string;
      footprint: string;
      value: string;
      refs: string[];
      lcsc: string | null;
      verified: boolean;
      stock?: number;
      price?: number;
      desc: string;
    }
  >();
  for (const c of model.components) {
    const key = `${c.part.id}|${c.value}`;
    const row = map.get(key) ?? {
      mpn: c.part.mpn,
      footprint: c.footprint,
      value: c.value,
      refs: [],
      lcsc: c.lcsc,
      verified: c.lcscVerified,
      stock: c.stock,
      price: c.price,
      desc: c.part.desc ?? "",
    };
    row.refs.push(c.ref);
    map.set(key, row);
  }
  return [...map.values()].sort((a, b) => b.refs.length - a.refs.length);
}

export function bomCsv(model: DesignModel): string {
  const head = "位号,型号,参数,封装,数量,立创编号,单价,库存,核验,说明";
  const rows = bomRows(model).map((r) =>
    [
      r.refs.join(" "),
      r.mpn,
      r.value,
      r.footprint,
      r.refs.length,
      r.lcsc ?? "",
      r.price ?? "",
      r.stock ?? "",
      r.verified ? "已核验" : "待核对",
      r.desc,
    ]
      .map((v) => `"${String(v).replace(/"/g, '""')}"`)
      .join(","),
  );
  return [head, ...rows].join("\n") + "\n";
}

export function bomMarkdown(model: DesignModel): string {
  const rows = bomRows(model)
    .map(
      (r) =>
        `| ${r.refs.join(" ")} | ${esc(r.mpn)} | ${esc(r.value)} | ${esc(r.footprint)} | ${r.refs.length} | ${r.lcsc ?? "—"}${r.price ? ` / $${r.price}` : ""} | ${
          r.verified ? `已核验${r.stock ? `·库存 ${r.stock}` : ""}` : "待核对"
        } |`,
    )
    .join("\n");
  return `| 位号 | 型号 | 参数 | 封装 | 数量 | 立创编号 | 状态 |\n|---|---|---|---|---|---|---|\n${rows}`;
}

/**
 * 立创EDA 封装匹配表：导入 KiCad 工程后照这张表在封装管理器里逐个绑定。
 * 立创封装名取自立创商城商品页，KiCad 封装名用于核对焊盘。
 */
export function lcscMapCsv(model: DesignModel): string {
  const head = "位号,立创编号,型号,KiCad封装,立创封装,封装状态";
  // 按立创封装分组排序：封装管理器里可以一次多选同封装的所有位号
  const rows = model.components
    .slice()
    .sort((a, b) => {
      const f = (a.lcscFootprint ?? "~").localeCompare(b.lcscFootprint ?? "~", "en");
      return f !== 0 ? f : a.ref.localeCompare(b.ref, "en");
    })
    .map((c) =>
      [c.ref, c.lcsc ?? "", c.part.mpn, c.footprint, c.lcscFootprint ?? "", c.lcscVerified ? "待绑定" : "缺料号"]
        .map((v) => `"${String(v).replace(/"/g, '""')}"`)
        .join(","),
    );
  return [head, ...rows].join("\n") + "\n";
}

export function pinTableMarkdown(model: DesignModel): string {
  const blocks: string[] = [];
  for (const c of model.components) {
    if (c.part.pins.length <= 2) continue;
    const rows = c.part.pins
      .map((p) => {
        const nets = model.pinToNets.get(`${c.ref}:${p.num}`) ?? [];
        return `| ${p.num} | ${p.name} | ${p.type} | ${nets.join(", ") || "—"} |`;
      })
      .join("\n");
    blocks.push(
      `### ${c.ref} · ${c.part.mpn}\n\n| 引脚 | 名称 | 类型 | 网络 |\n|---|---|---|---|\n${rows}\n`,
    );
  }
  return blocks.join("\n");
}

export function netTableMarkdown(model: DesignModel): string {
  const rows = model.nets
    .map((n) => {
      const v = n.voltage ?? model.railVoltage.get(n.name);
      const nodes = n.nodes.map((nd) => `${nd.ref}.${nd.pin}`).join(" · ");
      return `| ${esc(n.name)} | ${n.class} | ${v !== undefined ? v + "V" : "—"} | ${n.nodes.length} | ${nodes} |`;
    })
    .join("\n");
  return `| 网络 | 类别 | 电压 | 节点数 | 连接 |\n|---|---|---|---|---|\n${rows}`;
}

const SEV_LABEL: Record<Severity, string> = { error: "错误", warning: "警告", info: "提示" };
const SEV_ICON: Record<Severity, string> = { error: "🔴", warning: "🟡", info: "🔵" };

export function issueMarkdown(issues: Issue[]): string {
  if (!issues.length) return "检查通过，没有发现问题。\n";
  const order: Severity[] = ["error", "warning", "info"];
  const sorted = [...issues].sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
  const groups = order
    .map((sev) => {
      const list = sorted.filter((i) => i.severity === sev);
      if (!list.length) return "";
      const items = list
        .map(
          (i) =>
            `- **${SEV_ICON[sev]} ${i.code} ${i.title}**  \n  ${i.detail}${i.hint ? `  \n  → ${i.hint}` : ""}`,
        )
        .join("\n");
      return `### ${SEV_LABEL[sev]}（${list.length}）\n\n${items}\n`;
    })
    .filter(Boolean)
    .join("\n");
  return groups;
}

export interface GuideInput {
  model: DesignModel;
  layout: SchematicLayout;
  fullSvg: string;
  issues: Issue[];
}

/** 复刻手册：分步截图 + 器材 + 坐标 + 连线清单 + 验收点 */
export function buildGuide(input: GuideInput): { markdown: string; steps: Record<string, string> } {
  const { model, layout, fullSvg, issues } = input;
  const steps: Record<string, string> = {};

  const byColumn = new Map<number, typeof layout.components>();
  for (const lc of layout.components) {
    const list = byColumn.get(lc.column) ?? [];
    list.push(lc);
    byColumn.set(lc.column, list);
  }
  const cols = [...byColumn.keys()].sort((a, b) => a - b);

  const STAGE_NAME: Record<number, string> = {
    0: "输入与电源",
    1: "主控与核心",
    2: "外围与接口",
    3: "第 4 级外设",
    4: "第 5 级外设",
  };

  const stepMd: string[] = [];
  cols.forEach((col, idx) => {
    const list = byColumn.get(col)!;
    const minX = Math.min(...list.map((c) => c.x - c.w / 2)) - 50;
    const minY = Math.min(...list.map((c) => c.y - c.h / 2)) - 50;
    const maxX = Math.max(...list.map((c) => c.x + c.w / 2)) + 50;
    const maxY = Math.max(...list.map((c) => c.y + c.h / 2)) + 50;
    const file = `step-${idx + 1}.svg`;
    steps[file] = cropSvg(fullSvg, { x: minX, y: minY, w: maxX - minX, h: maxY - minY });

    const rows = list
      .map((c) => {
        const pos = `(${Math.round((c.x - 90) / 20)}, ${Math.round((c.y - 90) / 20)})`;
        return `| ${c.ref} | ${esc(c.comp.part.mpn)} | ${esc(c.comp.value || "—")} | ${esc(c.comp.footprint)} | ${pos} |`;
      })
      .join("\n");

    stepMd.push(
      `### 第 ${idx + 1} 步：${STAGE_NAME[col] ?? `扩展区 ${col}`}\n\n![第 ${idx + 1} 步](${file})\n\n| 位号 | 型号 | 参数 | 封装 | 建议格点 |\n|---|---|---|---|---|\n${rows}\n`,
    );
  });

  const wireRows = model.nets
    .filter((n) => n.nodes.length > 1)
    .map((n) => {
      const nodes = n.nodes.map((nd) => `${nd.ref}.${nd.pin}`).join(" → ");
      return `| ${esc(n.name)} | ${n.class} | ${nodes} |`;
    })
    .join("\n");

  const checkpoints: string[] = [];
  const errors = issues.filter((i) => i.severity === "error");
  if (errors.length) {
    checkpoints.push(`- 当前仍有 **${errors.length}** 个错误未解决，先按第 4 章修复`);
  } else {
    checkpoints.push("- 自检无 error，连接关系与电源分配已通过自动化校验");
  }
  checkpoints.push(
    "- 逐个电源引脚确认去耦电容就在引脚旁 5mm 内",
    "- 确认所有地网络在 EDA 中合并为同一个 GND（不要出现 AGND/DGND 隐式割裂）",
    "- 对照引脚分配表逐个网络点一遍，重点检查 VDD / VSS / BOOT / NRST",
    "- 用 DRC 跑一次，确认没有未连接引脚与重叠器件",
  );

  const markdown = `# ${model.design.meta.name} · 复刻手册

> ${model.design.requirements.title}
> ${model.design.requirements.summary}

- 版本：Rev ${model.design.meta.rev}
- 器件数：${model.components.length}　网络数：${model.nets.length}
- 目标软件：${model.design.meta.targets.join(" / ")}

## 1. 整图

![原理图总览](schematic.svg)

## 2. 器材清单

${bomMarkdown(model)}

> 立创编号为空表示尚未核验，请在立创商城按 **型号** 搜索后自行确认。

## 3. 分步摆放

${stepMd.join("\n")}

## 4. 连线清单

| 网络 | 类别 | 连接顺序 |
|---|---|---|
${wireRows}

## 5. 上电前验收

${checkpoints.join("\n")}

## 6. 在 EDA 软件里的操作要点

### 嘉立创EDA（专业版）

1. **导入用 lceda-import.zip，不要只导原理图**。这个包里有 design.kicad_sch 与 design.kicad_pcb 两份文件。官方文档明确：原理图与 PCB 一起压缩导入时，立创会**自动关联封装**；只导原理图才需要手工绑。
2. **为什么会报"元件缺少封装属性"**：立创在给器件指定封装时，把封装在自己库里的唯一 ID 记录进了原理图。从 KiCad 来的文件只有封装名字、没有这个 ID，所以单独转 PCB 必然报错。这是导入机制决定的，不是图画错了。
3. **导入步骤**：立创EDA 开始页 → 导入 → KiCad → 选择 lceda-import.zip。
4. **万一仍然要求手工绑定**：打开「封装管理器」，对照 lcsc-map.csv 的「位号 / 立创编号 / 立创封装」三列绑定，位号可多选批量指定。每个符号实例上已经带 LCSC 与 MPN 字段，可以直接按编号搜。
5. **PWR_FLAG 符号**：KiCad 用它满足 ERC，立创会把它当普通符号。若转 PCB 时提示它未指定封装，给它指定一个空封装即可（官方建议）。
6. 官方另有「立创EDA 文件迁移助手」，对整包工程的转换比网页导入更完整，卡住时可以试它。
7. 标着「缺料号」的位号无法自动匹配，需要先在立创商城选型，再用 circuit lcsc set 补录后重新构建。

### KiCad

1. 直接双击 design.kicad_sch 打开，同目录的 harness.kicad_sym 与 sym-lib-table 会自动挂上符号库。
2. 转 PCB 时 KiCad 用的是自己的封装库，图里的封装名都是 KiCad 官方库命名，通常可以直接匹配。
3. 想分享给别人，用本目录的 report.html，对方不需要安装任何软件。

### 通用

1. 先按第 3 章把元件摆到对应区域，再连线，避免边放边连导致走线绕圈。
2. 电源与地全部使用网络标签（3V3 / GND），不要用长距离导线横穿图纸。
3. 引脚分配表见 pin-table.md，网表见 design.net。

## 7. 仿真

同目录的 **design.cir** 是标准 SPICE 网表，可直接喂给 ngspice / LTspice / Multisim / Proteus。

能仿真的是**模拟部分**：电阻、电容、电感、二极管、LED。以下器件不建模，只在网表里留注释：

- 单片机、稳压器、排针、晶振 —— 缺厂商模型，硬编一个参数只会得出错误结论
- 电源轨按理想电压源处理（5V / 3V3 直接给 DC），所以测不出稳压器的压降与纹波

在这份网表上能可靠验证的东西：LED 限流电阻是否合适、上拉阻值、RC 时间常数、去耦前后的纹波差异。测不了的：单片机引脚状态、晶振起振、稳压器效率。

用 ngspice 跑（可选，不装不影响其他产物）：

\`\`\`
ngspice -b design.cir -o sim.log
\`\`\`

## 8. PCB

PCB 不在 build 里默认生成，需要单独跑：

\`\`\`
circuit pcb design.json --route
\`\`\`

它复用 KiCad 自带的 pcbnew 与 Freerouting，不自己画焊盘、不自己写布线算法：

1. 按 KiCad 官方封装库加载每个器件的封装，焊盘由库提供
2. 规则化摆放（大器件优先、货架式排布），生成 2 层板与板框
3. 导出 Specctra DSN
4. Freerouting 布线（Java，需 tools/freerouting.jar）
5. SES 回导，得到已布线的 design.kicad_pcb

注意：这一步的布局是**规则化**的，不是最优布局。器件多、网络交叉多时，先自动布线看结果，再在 KiCad 里手动挪关键器件（晶振靠近 MCU、去耦电容贴着电源脚）重布一次，效果会明显更好。

---

*本手册由 circuit-harness 自动生成，坐标以 (0,0) 为图纸左上角、单位为 2.54mm 网格。*
`;

  return { markdown, steps };
}
