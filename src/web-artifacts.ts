/**
 * Web 端的项目目录、交付文件命名与下载清单。
 *
 * 管线里的文件名（design.kicad_sch / schematic.svg 等）是 KiCad、指南和报告之间
 * 的相对路径契约，不能直接改；这里在外层按项目名建目录，并给下载文件名加上项目
 * 名前缀，既保持工程能打开，又能让用户在浏览器/磁盘里一眼认出属于哪个项目。
 */
export interface SheetViewInput {
  id: string;
  name: string;
  title?: string;
  board: string;
}

export interface ProjectFileEntry {
  rel: string;
  bytes: number;
}

export interface WebArtifact {
  id: string;
  group: string;
  label: string;
  description: string;
  /** 用户下载时看到的文件名（带项目名前缀） */
  filename: string;
  /** 相对项目目录的真实路径；工程内部相对引用保持不变 */
  relPath: string;
  /** 静态预览/打开地址 */
  url: string;
  /** 带正确 Content-Disposition 的下载地址 */
  downloadUrl: string;
  bytes: number;
  primary: boolean;
}

export interface WebArtifactGroup {
  id: string;
  label: string;
  collapsed: boolean;
  items: WebArtifact[];
}

export interface WebSheetView {
  id: string;
  board: string;
  name: string;
  title?: string;
  label: string;
  url: string;
  downloadUrl?: string;
}

export interface WebViews {
  schematic: { sheets: WebSheetView[]; defaultUrl: string | null };
  block: { url: string | null };
  guide: { url: string | null; downloadUrl?: string };
  report: { url: string | null; downloadUrl?: string };
  design: { url: string | null; downloadUrl?: string };
}

export interface WebProjectManifest {
  project: {
    id: string;
    name: string;
    dir: string;
    builtAt: number;
  };
  views: WebViews;
  groups: WebArtifactGroup[];
  artifacts: WebArtifact[];
}

interface GroupDef {
  id: string;
  label: string;
  collapsed?: boolean;
}

const GROUPS: GroupDef[] = [
  { id: "lceda", label: "立创 EDA 工程" },
  { id: "kicad", label: "KiCad 工程" },
  { id: "preview", label: "图纸与报告" },
  { id: "production", label: "BOM 与生产数据" },
  { id: "docs", label: "说明文档" },
  { id: "data", label: "设计数据与网表" },
  { id: "checks", label: "检查与修复记录" },
  { id: "raw", label: "全部原始文件", collapsed: true },
];

const PRIORITY: Record<string, number> = {
  "schematic.svg": 1,
  block: 2,
  "guide.md": 3,
  "report.html": 4,
  "bom.csv": 10,
  "bom.md": 11,
  "lcsc-map.csv": 12,
  "pin-table.md": 20,
  "net-table.md": 21,
  "design.json": 30,
  "design.net": 31,
  "design.cir": 32,
  "checks.md": 40,
  "checks.json": 41,
  "repair-log.md": 42,
};

/** 项目名 → 可安全用作目录/文件名的 slug；保留中英文与数字 */
export function projectSlug(input: unknown): string {
  const raw = String(input ?? "").trim() || "circuit";
  let slug = raw
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 48)
    .replace(/[._-]+$/g, "");
  if (!slug) slug = "circuit";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(slug)) slug += "-design";
  return slug;
}

export function safeProjectId(id: string): boolean {
  if (!id || id === "." || id === "..") return false;
  if (id.includes("/") || id.includes("\\") || id.includes("\0")) return false;
  return true;
}

function encodeRelPath(rel: string): string {
  return rel.split("/").map(encodeURIComponent).join("/");
}

function filenameSegment(input: string): string {
  return (
    input
      .normalize("NFKC")
      .replace(/[^\p{L}\p{N}._-]+/gu, "-")
      .replace(/-{2,}/g, "-")
      .replace(/^[._-]+|[._-]+$/g, "")
      .slice(0, 32) || "sheet"
  );
}

export function staticFileUrl(slug: string, rel: string, cacheBust?: number): string {
  const base = `/files/${encodeURIComponent(slug)}/${encodeRelPath(rel)}`;
  return cacheBust ? `${base}?t=${cacheBust}` : base;
}

function artifactDownloadUrl(slug: string, id: string): string {
  return `/api/projects/${encodeURIComponent(slug)}/artifacts/${encodeURIComponent(id)}/download`;
}

interface Described {
  group: string;
  label: string;
  description: string;
  filename: string;
  primary: boolean;
  priority: number;
  board: string;
}

function describeArtifact(
  rel: string,
  slug: string,
  opts: {
    eproFiles: Set<string>;
    kicadZipRel?: string;
    sheetNames: Map<string, string>;
    hasSheetSvgFiles: boolean;
  },
): Described {
  const parts = rel.split("/");
  const base = parts.pop() ?? rel;
  const board = parts.join("/");
  const scoped = board ? `${board} · ` : "";
  const filePrefix = (stem: string, ext: string) =>
    `${slug}-${board ? `${filenameSegment(board)}-` : ""}${stem}.${ext}`;
  const raw = (label: string): Described => ({
    group: "raw",
    label: `${scoped}${label}`,
    description: "工程内部文件（建议使用上方的工程包/原始交付文件）",
    filename: `${slug}-${board ? `${filenameSegment(board)}-` : ""}${base}`,
    primary: false,
    priority: 900,
    board,
  });

  if (opts.eproFiles.has(rel)) {
    return {
      group: "lceda",
      label: `${scoped}立创 EDA 工程`,
      description: "可直接用立创 EDA 专业版打开；内含原理图与 PCB，封装已关联",
      filename: base,
      primary: true,
      priority: 0,
      board,
    };
  }
  if (opts.kicadZipRel && rel === opts.kicadZipRel) {
    return {
      group: "kicad",
      label: "KiCad 工程包",
      description: "解压后打开 design.kicad_sch；内部保持标准文件名，符号库与层级图可直接加载",
      filename: base,
      primary: true,
      priority: 0,
      board,
    };
  }

  if (base === "schematic.svg") {
    // 多页/多板时首页内容已有分页文件；根目录的 schematic.svg 作为原始副本收起
    if (opts.hasSheetSvgFiles) return raw("schematic.svg（首页副本）");
    return {
      group: "preview",
      label: `${scoped}原理图（SVG）`,
      description: "矢量原理图，可直接打开、嵌入文档或打印",
      filename: filePrefix("原理图", "svg"),
      primary: true,
      priority: PRIORITY["schematic.svg"],
      board,
    };
  }
  const sheetMatch = /^schematic-(.+)\.svg$/.exec(base);
  if (sheetMatch) {
    const sid = sheetMatch[1];
    const sname =
      opts.sheetNames.get(`${board}|${sid}`) ??
      opts.sheetNames.get(`${board || "main"}|${sid}`) ??
      opts.sheetNames.get(`|${sid}`) ??
      sid;
    return {
      group: "preview",
      label: `${scoped}原理图 · ${sname}`,
      description: "分页原理图（SVG）",
      filename: `${slug}-${board ? `${filenameSegment(board)}-` : ""}原理图-${filenameSegment(sname)}.svg`,
      primary: true,
      priority: 1,
      board,
    };
  }
  if (base === "block.svg") {
    return {
      group: "preview",
      label: `${scoped}系统框图（SVG）`,
      description: "功能模块与供电关系框图",
      filename: filePrefix("系统框图", "svg"),
      primary: true,
      priority: PRIORITY.block,
      board,
    };
  }
  if (base === "guide.md") {
    return {
      group: "preview",
      label: `${scoped}复刻手册`,
      description: "从 BOM、布局到上电检查的复刻步骤",
      filename: filePrefix("复刻手册", "md"),
      primary: true,
      priority: PRIORITY["guide.md"],
      board,
    };
  }
  if (base === "report.html") {
    return {
      group: "preview",
      label: `${scoped}网页报告`,
      description: "包含原理图、BOM、检查结果与修复记录的完整报告",
      filename: filePrefix("网页报告", "html"),
      primary: true,
      priority: PRIORITY["report.html"],
      board,
    };
  }
  if (base === "bom.csv") {
    return {
      group: "production",
      label: `${scoped}BOM（CSV）`,
      description: "位号 / 型号 / 数量 / 封装，可直接导入表格软件",
      filename: filePrefix("BOM", "csv"),
      primary: true,
      priority: PRIORITY["bom.csv"],
      board,
    };
  }
  if (base === "bom.md") {
    return {
      group: "production",
      label: `${scoped}BOM 清单（Markdown）`,
      description: "便于阅读和粘贴到文档的 BOM",
      filename: filePrefix("BOM", "md"),
      primary: true,
      priority: PRIORITY["bom.md"],
      board,
    };
  }
  if (base === "lcsc-map.csv") {
    return {
      group: "production",
      label: `${scoped}立创料号对照（CSV）`,
      description: "器件与立创商城料号的对应关系",
      filename: filePrefix("立创料号对照", "csv"),
      primary: true,
      priority: PRIORITY["lcsc-map.csv"],
      board,
    };
  }
  if (base === "pin-table.md") {
    return {
      group: "docs",
      label: `${scoped}引脚分配表`,
      description: "各器件引脚与网络的对应表",
      filename: filePrefix("引脚分配表", "md"),
      primary: true,
      priority: PRIORITY["pin-table.md"],
      board,
    };
  }
  if (base === "net-table.md") {
    return {
      group: "docs",
      label: `${scoped}网表说明`,
      description: "网络列表与连接关系",
      filename: filePrefix("网表说明", "md"),
      primary: true,
      priority: PRIORITY["net-table.md"],
      board,
    };
  }
  if (base === "design.json") {
    return {
      group: "data",
      label: "设计数据（Design IR）",
      description: "可编辑、可回灌重建的板级设计数据（JSON）",
      filename: filePrefix("设计数据", "json"),
      primary: true,
      priority: PRIORITY["design.json"],
      board,
    };
  }
  if (base === "design.net") {
    return {
      group: "data",
      label: `${scoped}KiCad 网表`,
      description: "KiCad 格式的电路网表",
      filename: filePrefix("KiCad网表", "net"),
      primary: true,
      priority: PRIORITY["design.net"],
      board,
    };
  }
  if (base === "design.cir") {
    return {
      group: "data",
      label: `${scoped}SPICE 网表`,
      description: "用于 SPICE 仿真的电路网表",
      filename: filePrefix("SPICE网表", "cir"),
      primary: true,
      priority: PRIORITY["design.cir"],
      board,
    };
  }
  if (base === "checks.md") {
    return {
      group: "checks",
      label: "检查报告（Markdown）",
      description: "ERC / 布局 / DFM 检查结果与修复记录",
      filename: filePrefix("检查报告", "md"),
      primary: true,
      priority: PRIORITY["checks.md"],
      board,
    };
  }
  if (base === "checks.json") {
    return {
      group: "checks",
      label: "检查报告（JSON）",
      description: "结构化的问题列表，便于脚本处理",
      filename: filePrefix("检查报告", "json"),
      primary: true,
      priority: PRIORITY["checks.json"],
      board,
    };
  }
  if (base === "repair-log.md") {
    return {
      group: "checks",
      label: "自动修复记录",
      description: "本轮自动修复与被拒绝的修复动作",
      filename: filePrefix("自动修复记录", "md"),
      primary: true,
      priority: PRIORITY["repair-log.md"],
      board,
    };
  }
  if (base.startsWith("step-") && base.endsWith(".svg")) {
    return raw(`复刻手册步骤图 ${base.slice(5, -4)}`);
  }
  if (base.endsWith(".kicad_sch")) return raw(`KiCad 原理图 ${base}`);
  if (base.endsWith(".kicad_pro")) return raw("KiCad 工程文件 design.kicad_pro");
  if (base.endsWith(".kicad_sym")) return raw("KiCad 符号库");
  if (base === "sym-lib-table") return raw("KiCad 符号库索引");
  if (base.endsWith(".epru")) return raw("立创 EDA 源文件（.epru）");
  return raw(`原始文件 ${base}`);
}

export function buildWebManifest(input: {
  slug: string;
  displayName: string;
  entries: ProjectFileEntry[];
  sheets: SheetViewInput[];
  multiBoard: boolean;
  eproFiles: string[];
  kicadZipRel?: string;
  builtAt: number;
}): WebProjectManifest {
  const { slug, displayName, entries, sheets, builtAt, multiBoard } = input;
  const eproSet = new Set(input.eproFiles);
  const sheetNames = new Map<string, string>();
  for (const s of sheets) {
    const name = s.name || s.title || s.id;
    sheetNames.set(`${s.board}|${s.id}`, name);
    if (s.board === "main") sheetNames.set(`|${s.id}`, name);
  }
  const hasSheetSvgFiles = entries.some((e) => /(^|\/)schematic-.+\.svg$/.test(e.rel));

  const idCounts = new Map<string, number>();
  const baseId = (rel: string, group: string) => {
    const rawId = `${group}-${rel.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase()}`;
    const prev = idCounts.get(rawId) ?? 0;
    idCounts.set(rawId, prev + 1);
    return prev === 0 ? rawId : `${rawId}-${prev + 1}`;
  };

  const withMeta = entries
    .filter((e) => e.rel !== "manifest.json")
    .map((e) => {
      const d = describeArtifact(e.rel, slug, {
        eproFiles: eproSet,
        kicadZipRel: input.kicadZipRel,
        sheetNames,
        hasSheetSvgFiles,
      });
      const id = baseId(e.rel, d.group);
      return {
        artifact: {
          id,
          group: d.group,
          label: d.label,
          description: d.description,
          filename: d.filename,
          relPath: e.rel,
          url: staticFileUrl(slug, e.rel, builtAt),
          downloadUrl: artifactDownloadUrl(slug, id),
          bytes: e.bytes,
          primary: d.primary,
        } satisfies WebArtifact,
        priority: d.priority,
        board: d.board,
      };
    });

  withMeta.sort(
    (a, b) =>
      a.priority - b.priority ||
      a.board.localeCompare(b.board) ||
      a.artifact.label.localeCompare(b.artifact.label),
  );
  const artifacts: WebArtifact[] = withMeta.map((x) => x.artifact);

  const byGroup = new Map<string, WebArtifact[]>();
  for (const a of artifacts) {
    const list = byGroup.get(a.group) ?? [];
    list.push(a);
    byGroup.set(a.group, list);
  }
  const groups: WebArtifactGroup[] = GROUPS.filter((g) => byGroup.has(g.id)).map((g) => ({
    id: g.id,
    label: g.label,
    collapsed: Boolean(g.collapsed),
    items: byGroup.get(g.id)!,
  }));

  const byRel = new Map(artifacts.map((a) => [a.relPath, a]));
  const sheetRel = (s: SheetViewInput, index: number): string => {
    if (multiBoard) {
      const board = s.board || "main";
      return `${board}/schematic-${s.id}.svg`;
    }
    if (sheets.length > 1) return `schematic-${s.id}.svg`;
    return "schematic.svg";
  };
  const sheetViews: WebSheetView[] = sheets.map((s, i) => {
    const rel = sheetRel(s, i);
    const labelParts = [multiBoard ? s.board : "", s.name || s.title || `第 ${i + 1} 页`].filter(Boolean);
    const art = byRel.get(rel);
    return {
      id: s.id,
      board: s.board,
      name: s.name,
      title: s.title,
      label: labelParts.join(" · "),
      url: staticFileUrl(slug, rel, builtAt),
      downloadUrl: art?.downloadUrl,
    };
  });

  const existingRel = new Set(entries.map((e) => e.rel));
  const defaultSheetRel = sheets.length ? sheetRel(sheets[0], 0) : existingRel.has("schematic.svg") ? "schematic.svg" : null;

  const viewFor = (rel: string) => {
    if (!existingRel.has(rel)) return { url: null, downloadUrl: undefined };
    return { url: staticFileUrl(slug, rel, builtAt), downloadUrl: byRel.get(rel)?.downloadUrl };
  };
  const block = viewFor("block.svg");
  const guide = viewFor("guide.md");
  const report = viewFor("report.html");
  const design = viewFor("design.json");

  return {
    project: {
      id: slug,
      name: displayName,
      dir: `out/preview/${slug}`,
      builtAt,
    },
    views: {
      schematic: {
        sheets: sheetViews,
        defaultUrl: defaultSheetRel ? staticFileUrl(slug, defaultSheetRel, builtAt) : null,
      },
      block: { url: block.url },
      guide: { url: guide.url, downloadUrl: guide.downloadUrl },
      report: { url: report.url, downloadUrl: report.downloadUrl },
      design: { url: design.url, downloadUrl: design.downloadUrl },
    },
    groups,
    artifacts,
  };
}

/** 清单保存到磁盘时使用，内容与响应一致，无需额外投影 */
export function publicManifest(m: WebProjectManifest): WebProjectManifest {
  return { project: m.project, views: m.views, groups: m.groups, artifacts: m.artifacts };
}