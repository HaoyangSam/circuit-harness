import type { DesignModel } from "../model.js";
import type { Issue } from "../ir/issues.js";
import type { RepairLogEntry } from "../check/repair.js";
import { bomRows, pinTableMarkdown, netTableMarkdown } from "./artifacts.js";
import { esc } from "../render/schematic.js";
import { buildDay } from "../util/clock.js";

const SEV_LABEL: Record<string, string> = { error: "错误", warning: "警告", info: "提示" };

/** 把 markdown 表格转成 HTML 表格（只处理我们自己的简单表格） */
function mdTableToHtml(md: string): string {
  const lines = md.split("\n").filter((l) => l.trim().startsWith("|"));
  if (lines.length < 2) return "";
  const cells = (l: string) =>
    l
      .trim()
      .replace(/^\||\|$/g, "")
      .split("|")
      .map((c) => c.trim());
  const head = cells(lines[0]);
  const body = lines.slice(2).map(cells);
  return `<table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${body
    .map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`)
    .join("")}</tbody></table>`;
}

export interface ReportInput {
  model: DesignModel;
  schematicSvg: string;
  /** 多页 / 多板时每一页的 SVG；缺省只嵌 schematicSvg */
  sheets?: Array<{ board: string; name: string; svg: string }>;
  blockSvg: string;
  steps: Record<string, string>;
  issues: Issue[];
  repairs: RepairLogEntry[];
}

/** 单文件 HTML 交付物：双击即可看，不依赖 KiCad、不依赖网络 */
export function buildReportHtml(input: ReportInput): string {
  const { model, schematicSvg, sheets, blockSvg, steps, issues, repairs } = input;
  const req = model.design.requirements;
  const errors = issues.filter((i) => i.severity === "error");

  const bom = bomRows(model)
    .map(
      (r) => `<tr>
      <td class="mono">${r.refs.join(" ")}</td>
      <td>${esc(r.mpn)}</td>
      <td>${esc(r.value)}</td>
      <td class="mono">${esc(r.footprint)}</td>
      <td class="num">${r.refs.length}</td>
      <td class="mono">${r.lcsc ?? "—"}</td>
      <td>${r.verified ? "已核验" : '<span class="tag">待核对</span>'}</td>
    </tr>`,
    )
    .join("");

  const issueHtml = issues.length
    ? issues
        .map(
          (i) => `<li class="issue ${i.severity}">
        <div class="ih"><span class="badge ${i.severity}">${SEV_LABEL[i.severity]}</span>
        <span class="mono code">${i.code}</span>${esc(i.title)}</div>
        <div class="id">${esc(i.detail)}</div>
        ${i.hint ? `<div class="hint">→ ${esc(i.hint)}</div>` : ""}
      </li>`,
        )
        .join("")
    : `<li class="pass">检查通过，没有发现问题。</li>`;

  const stepHtml = Object.entries(steps)
    .map(([name, svg], i) => `<figure><figcaption>第 ${i + 1} 步</figcaption>${svg}</figure>`)
    .join("");

  // 多页 / 多板：离线报告里也要能看到每一页，而不是只有第 1 页
  const sheetFigures =
    sheets && sheets.length > 1
      ? sheets
          .map(
            (s) =>
              `<figure><figcaption>${esc(
                s.board && s.board !== "main" ? `${s.board} · ${s.name}` : s.name,
              )}</figcaption><div class="card">${s.svg}</div></figure>`,
          )
          .join("")
      : `<div class="card">${schematicSvg}</div>`;

  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${esc(model.design.meta.name)} · 电路设计交付包</title>
<style>
  :root{--ink:#111827;--muted:#6B7280;--line:#E5E7EB;--bg:#F9FAFB;--card:#fff;
        --accent:#0F5132;--err:#B42318;--warn:#B54708;--info:#175CD3}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);
       font:15px/1.65 "Inter","PingFang SC",system-ui,-apple-system,"Segoe UI",sans-serif}
  .wrap{max-width:1120px;margin:0 auto;padding:36px 28px 80px}
  header{border-bottom:1px solid var(--line);padding-bottom:20px;margin-bottom:28px}
  h1{margin:0 0 6px;font-size:26px;letter-spacing:-.2px}
  .sub{color:var(--muted);font-size:14px}
  .chips{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px}
  .chip{font-size:12px;padding:4px 11px;border:1px solid var(--line);border-radius:999px;
        background:#fff;color:var(--muted)}
  .chip b{color:var(--ink)}
  .chip.bad{color:var(--err);border-color:#F3C0BB;background:#FDF3F2}
  .chip.good{color:#067647;border-color:#B9E3CB;background:#F1F9F4}
  section{margin:34px 0}
  h2{font-size:17px;margin:0 0 12px;padding-bottom:8px;border-bottom:1px solid var(--line)}
  .card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;overflow:auto}
  .card svg{display:block;width:100%;height:auto}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top}
  th{font-weight:600;color:var(--muted);background:#FAFAFB;font-size:12px}
  td.num{text-align:right;font-variant-numeric:tabular-nums}
  .mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px}
  .mono.code{background:#F2F4F7;padding:1px 6px;border-radius:4px;margin-right:6px;color:var(--muted)}
  .tag{font-size:11px;color:var(--warn);background:#FEF7F0;border:1px solid #F5D6B8;
       padding:1px 7px;border-radius:999px}
  .issues{list-style:none;margin:0;padding:0}
  .issue{padding:12px 14px;border:1px solid var(--line);border-radius:10px;margin-bottom:8px;background:#fff}
  .issue .ih{display:flex;align-items:center;gap:8px;font-weight:600;font-size:14px}
  .issue .id{color:var(--muted);font-size:13px;margin-top:4px}
  .issue .hint{color:var(--info);font-size:13px;margin-top:2px}
  .badge{font-size:11px;padding:1px 8px;border-radius:999px;font-weight:500}
  .badge.error{background:#FDF3F2;color:var(--err);border:1px solid #F3C0BB}
  .badge.warning{background:#FEF7F0;color:var(--warn);border:1px solid #F5D6B8}
  .badge.info{background:#EFF6FF;color:var(--info);border:1px solid #C7DDFB}
  .pass{color:#067647;background:#F1F9F4;border:1px solid #B9E3CB;padding:12px 14px;border-radius:10px}
  figure{margin:0 0 18px}
  figcaption{font-size:12px;color:var(--muted);margin-bottom:6px}
  footer{margin-top:60px;padding-top:16px;border-top:1px solid var(--line);color:var(--muted);font-size:12px}
  @media print{
    body{background:#fff} .wrap{max-width:none;padding:0}
    section{break-inside:avoid} .card{border:1px solid #ddd}
    h2{break-after:avoid}
  }
</style></head>
<body><div class="wrap">
<header>
  <h1>${esc(model.design.meta.name)}</h1>
  <div class="sub">${esc(req.title)}　${esc(req.summary)}</div>
  <div class="chips">
    <span class="chip">版本 <b>Rev ${model.design.meta.rev}</b></span>
    <span class="chip">器件 <b>${model.components.length}</b></span>
    <span class="chip">网络 <b>${model.nets.length}</b></span>
    <span class="chip ${errors.length ? "bad" : "good"}">检查 <b>${errors.length} 错误</b></span>
    ${model.design.requirements.rails.map((r) => `<span class="chip">${esc(r.name)} <b>${r.voltage}V</b></span>`).join("")}
    <span class="chip">目标 <b>${model.design.meta.targets.join(" / ")}</b></span>
  </div>
</header>

<section>
  <h2>1. 电路原理图</h2>
  ${sheetFigures}
</section>

<section>
  <h2>2. 系统框图</h2>
  <div class="card">${blockSvg}</div>
</section>

<section>
  <h2>3. 物料清单</h2>
  <div class="card"><table>
    <thead><tr><th>位号</th><th>型号</th><th>参数</th><th>封装</th><th>数量</th><th>立创编号</th><th>状态</th></tr></thead>
    <tbody>${bom}</tbody>
  </table></div>
</section>

<section>
  <h2>4. 引脚分配</h2>
  <div class="card">${mdTableToHtml(pinTableMarkdown(model))}</div>
</section>

<section>
  <h2>5. 网络连接</h2>
  <div class="card">${mdTableToHtml(netTableMarkdown(model))}</div>
</section>

<section>
  <h2>6. 检查结果</h2>
  <ul class="issues">${issueHtml}</ul>
  ${
    repairs.length
      ? `<div class="card" style="margin-top:12px"><table>
      <thead><tr><th>轮次</th><th>规则</th><th>自动修复动作</th></tr></thead>
      <tbody>${repairs.map((r) => `<tr><td class="num">${r.round}</td><td class="mono">${r.code}</td><td>${esc(r.label)}</td></tr>`).join("")}</tbody>
    </table></div>`
      : ""
  }
</section>

${
  stepHtml
    ? `<section><h2>7. 分步复刻</h2>${stepHtml}</section>`
    : ""
}

<footer>
  由 circuit-harness 生成 · ${buildDay()}<br/>
  本文件为单文件交付包，不依赖任何 EDA 软件或网络即可查看。配套文件：design.kicad_sch（KiCad 工程）、bom.csv、guide.md。
</footer>
</div></body></html>`;
}
