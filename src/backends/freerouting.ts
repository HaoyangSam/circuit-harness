import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Freerouting jar 定位：环境变量优先，其次 tools/ 下最大的 freerouting*.jar。
 * 单独成文件是为了让 toolchain 记录版本时不必反向依赖 pcb.ts（避免循环依赖）。
 */
export function findFreerouting(): string | null {
  if (process.env.FREEROUTING_JAR && existsSync(process.env.FREEROUTING_JAR)) return process.env.FREEROUTING_JAR;
  const dir = resolve("tools");
  if (existsSync(dir)) {
    const jars = readdirSync(dir)
      .filter((f) => /^freerouting.*\.jar$/i.test(f))
      .map((f) => join(dir, f))
      .sort((a, b) => statSync(b).size - statSync(a).size);
    // 取最大的一个，半截下载的小文件不会被误用
    if (jars.length && statSync(jars[0]).size > 20 * 1024 * 1024) return jars[0];
  }
  return null;
}