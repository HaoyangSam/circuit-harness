import { existsSync } from "node:fs";
import { join } from "node:path";
import { writeZip } from "./zip.js";

/**
 * 立创EDA 导入包。
 *
 * 依据官方文档（prodocs.lceda.cn/cn/schematic/design-update-convert-schematic-to-pcb/）：
 * 立创在「指定封装」时把封装的唯一 ID 记录在原理图里，第三方文件没有这个 ID，
 * 所以只导原理图再转 PCB 会报「元件 XX 缺少封装属性」。
 * 但官方同时说明：原理图与 PCB 一起压缩导入时，会自动关联封装。
 *
 * 我们把同一块板的两份 KiCad 文件打成一个 zip，就是为了走这条自动关联路径。
 */
const LCEDA_BUNDLE = [
  "design.kicad_sch",
  "design.kicad_pcb",
  "design.kicad_pro",
  "harness.kicad_sym",
  "sym-lib-table",
  "lcsc-map.csv",
];

export function writeLcedaBundle(dir: string): { path: string; included: string[] } | null {
  const files = LCEDA_BUNDLE.filter((n) => existsSync(join(dir, n))).map((n) => ({
    name: n,
    path: join(dir, n),
  }));
  if (!files.some((f) => f.name === "design.kicad_sch")) return null;
  const path = join(dir, "lceda-import.zip");
  const included = writeZip(path, files);
  return { path, included };
}
