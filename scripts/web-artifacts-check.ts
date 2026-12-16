import {
  buildWebManifest,
  projectSlug,
  safeProjectId,
  type ProjectFileEntry,
} from "../src/web-artifacts.js";

/** Web 输出目录 / 下载文件名 / 分页与多板 URL 的纯函数回归 */

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? `：${detail}` : ""}`);
  if (!ok) failures.push(name);
}

function entries(rels: string[]): ProjectFileEntry[] {
  return rels.map((rel) => ({ rel, bytes: 100 }));
}

// 1) slug 保留中英文、去掉路径字符与保留设备名
{
  check("中文项目名进入目录", projectSlug("STM32F103 最小系统") === "STM32F103-最小系统");
  check("非法字符替换为连字符", projectSlug("a/b:c*d?e") === "a-b-c-d-e", projectSlug("a/b:c*d?e"));
  check("不留下路径穿越", !projectSlug("../../etc/passwd").includes(".."), projectSlug("../../etc/passwd"));
  check("Windows 保留名追加后缀", projectSlug("CON") === "CON-design");
  check("空名称回退 circuit", projectSlug("") === "circuit");
  check("项目 ID 校验拒绝路径分隔", !safeProjectId("../x") && !safeProjectId("a\\b") && safeProjectId("STM32-最小系统"));
}

// 2) 单页设计：下载名带项目前缀，视图 URL 指向项目目录
{
  const slug = projectSlug("stm32-min");
  const epro = `${slug}.epro2`;
  const zip = `${slug}-KiCad工程.zip`;
  const m = buildWebManifest({
    slug,
    displayName: "STM32 最小系统",
    entries: entries([
      "schematic.svg",
      "block.svg",
      "design.json",
      "bom.csv",
      "bom.md",
      "guide.md",
      "report.html",
      "checks.md",
      "design.net",
      "design.kicad_sch",
      "design.kicad_pro",
      "harness.kicad_sym",
      "sym-lib-table",
      epro,
      zip,
      "manifest.json",
    ]),
    sheets: [{ id: "root", name: "Main", board: "main" }],
    multiBoard: false,
    eproFiles: [epro],
    kicadZipRel: zip,
    builtAt: 1700000000000,
  });
  const byRel = new Map(m.artifacts.map((a) => [a.relPath, a]));
  check("项目目录为 out/preview/<slug>", m.project.dir === "out/preview/stm32-min");
  check("根清单不进入交付列表", !byRel.has("manifest.json"));
  check("BOM 下载名带项目前缀", byRel.get("bom.csv")?.filename === "stm32-min-BOM.csv");
  check("原理图下载名带项目前缀", byRel.get("schematic.svg")?.filename === "stm32-min-原理图.svg");
  check("立创工程用项目 slug 命名", byRel.get(epro)?.filename === epro && m.groups[0].id === "lceda");
  check("KiCad 工程包用项目 slug 命名", byRel.get(zip)?.filename === zip && byRel.get(zip)?.group === "kicad");
  check("原始文件默认折叠并收在 raw 组", m.groups[m.groups.length - 1].id === "raw" && m.groups[m.groups.length - 1].collapsed);
  check(
    "静态预览 URL 在项目目录下",
    m.views.schematic.sheets[0].url.startsWith("/files/stm32-min/schematic.svg?t="),
    m.views.schematic.sheets[0].url,
  );
  check(
    "下载 URL 走项目清单接口",
    m.views.schematic.sheets[0].downloadUrl === `/api/projects/stm32-min/artifacts/${byRel.get("schematic.svg")?.id}/download`,
    m.views.schematic.sheets[0].downloadUrl || "",
  );
}

// 3) 单板多页：schematic-<id>.svg 的标签/文件名用页名，root 首页副本不进主交付
{
  const slug = projectSlug("power-board");
  const m = buildWebManifest({
    slug,
    displayName: "power-board",
    entries: entries([
      "schematic.svg",
      "schematic-power.svg",
      "schematic-mcu.svg",
      "block.svg",
      "guide.md",
      "report.html",
    ]),
    sheets: [
      { id: "power", name: "电源页", board: "main" },
      { id: "mcu", name: "主控页", board: "main" },
    ],
    multiBoard: false,
    eproFiles: [],
    builtAt: 1,
  });
  const byRel = new Map(m.artifacts.map((a) => [a.relPath, a]));
  check("多页原理图标签使用页名", byRel.get("schematic-power.svg")?.label === "原理图 · 电源页", byRel.get("schematic-power.svg")?.label || "");
  check("多页原理图文件名使用页名", byRel.get("schematic-mcu.svg")?.filename === "power-board-原理图-主控页.svg");
  check("多页时根 schematic.svg 降级为原始副本", byRel.get("schematic.svg")?.primary === false && byRel.get("schematic.svg")?.group === "raw");
  check(
    "页下拉与预览 URL 对应每页 SVG",
    m.views.schematic.sheets.map((s) => s.url.split("?")[0]).join("|") ===
      "/files/power-board/schematic-power.svg|/files/power-board/schematic-mcu.svg",
    m.views.schematic.sheets.map((s) => s.url).join(" | "),
  );
}

// 4) 多板：每板原理图在 <board>/ 下，预览 URL 与下载名均带板名
{
  const slug = projectSlug("multi-board");
  const m = buildWebManifest({
    slug,
    displayName: "multi-board",
    entries: entries([
      "schematic.svg",
      "main/schematic-mcu.svg",
      "main/bom.csv",
      "sensor/schematic-sensor.svg",
      "sensor/bom.csv",
      "main/block.svg",
      "sensor/block.svg",
    ]),
    sheets: [
      { id: "mcu", name: "主控页", board: "main" },
      { id: "sensor", name: "传感器页", board: "sensor" },
    ],
    multiBoard: true,
    eproFiles: [],
    builtAt: 2,
  });
  const byRel = new Map(m.artifacts.map((a) => [a.relPath, a]));
  check(
    "多板预览 URL 带 board 目录",
    m.views.schematic.sheets.map((s) => s.url.split("?")[0]).join("|") ===
      "/files/multi-board/main/schematic-mcu.svg|/files/multi-board/sensor/schematic-sensor.svg",
    m.views.schematic.sheets.map((s) => s.url).join(" | "),
  );
  check("多板 BOM 文件名带板名", byRel.get("sensor/bom.csv")?.filename === "multi-board-sensor-BOM.csv");
  check("多板原理图文件名带板名", byRel.get("main/schematic-mcu.svg")?.filename === "multi-board-main-原理图-主控页.svg");
  check("多板下拉标签带板名", m.views.schematic.sheets[1].label === "sensor · 传感器页");
}

console.log(failures.length ? `\nWeb 清单回归失败 ${failures.length} 项：${failures.join(" / ")}` : "\nWeb 清单回归全部通过");
if (failures.length) process.exit(1);