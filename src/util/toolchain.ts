import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { findKicadCli } from "../backends/kicad.js";
import { findFreerouting } from "../backends/freerouting.js";

/**
 * 工具链 provenance：把跑出这份结果用的 Node / KiCad / Freerouting / Java
 * 版本写进制造包和 run manifest。
 *
 * 为什么要记：黄金路径的 DRC 0、板框尺寸、走线条数都绑定在具体版本上
 * （见 docs/GOLDEN_PATH.md 与 tools/toolchain.json），换一个 KiCad 小版本
 * 就可能多一条 DRC 警告或少几根线。只写「通过」不写版本，事后无法复现。
 */
export interface ToolchainInfo {
  node: string;
  kicad: string | null;
  freerouting: string | null;
  java: string | null;
}

let cached: ToolchainInfo | undefined;

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? "";
}

export function kicadVersionString(): string | null {
  const cli = findKicadCli();
  if (!cli) return null;
  try {
    const r = spawnSync(cli, ["version"], { encoding: "utf8", timeout: 20000, windowsHide: true });
    if (r.status !== 0) return null;
    const line = firstLine(`${r.stdout ?? ""}${r.stderr ?? ""}`);
    return line || null;
  } catch {
    return null;
  }
}

function javaBinary(): string {
  if (process.env.JAVA_HOME) {
    const p = join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "java.exe" : "java");
    if (existsSync(p)) return p;
  }
  return "java";
}

/** 原始首行，给 `circuit doctor` 展示用 */
export function javaVersionLine(): string | null {
  try {
    const r = spawnSync(javaBinary(), ["-version"], { encoding: "utf8", timeout: 10000, windowsHide: true });
    if (r.status !== 0) return null;
    return firstLine(`${r.stderr ?? ""}${r.stdout ?? ""}`) || null;
  } catch {
    return null;
  }
}

/** 只取版本号：`openjdk version "25.0.5" ...` → `25.0.5` */
export function javaVersionString(): string | null {
  const line = javaVersionLine();
  if (!line) return null;
  const m = /version\s+"([^"]+)"/i.exec(line);
  return m ? m[1] : line;
}

/** jar 文件名形如 freerouting-2.6.0.jar；非标准命名返回 null（不猜） */
export function freeroutingVersionString(jarPath: string | null = findFreerouting()): string | null {
  if (!jarPath) return null;
  const m = /^freerouting[-_]v?(\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.-]+)?)\.jar$/i.exec(basename(jarPath));
  return m ? m[1] : null;
}

export function freeroutingJarSha256(jarPath: string | null = findFreerouting()): string | null {
  if (!jarPath || !existsSync(jarPath)) return null;
  try {
    return createHash("sha256").update(readFileSync(jarPath)).digest("hex");
  } catch {
    return null;
  }
}

export function collectToolchain(): ToolchainInfo {
  if (cached) return cached;
  cached = {
    node: process.version,
    kicad: kicadVersionString(),
    freerouting: freeroutingVersionString(),
    java: javaVersionString(),
  };
  return cached;
}

/** 供测试/长驻进程在环境变化后重新探测 */
export function resetToolchainCache(): void {
  cached = undefined;
}