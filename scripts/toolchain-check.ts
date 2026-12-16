/**
 * 工具链版本门禁：核对本机/CI 的 Node / KiCad / Freerouting 是否与
 * tools/toolchain.json 里钉死的版本一致。
 *
 * 为什么要查：黄金路径的 DRC 0、板框尺寸、走线条数都绑定在具体版本上
 * （见 docs/GOLDEN_PATH.md）。只跑 test:full 不核对版本，等于把「旧版本
 * 跑通过的数」当成「新版本也通过」。CI 里由 workflow 安装固定版本后再跑本脚本。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { findFreerouting } from "../src/backends/freerouting.js";
import {
  freeroutingVersionString,
  javaVersionString,
  kicadVersionString,
} from "../src/util/toolchain.js";

interface PinnedToolchain {
  schema: string;
  node: string;
  kicad: string;
  freerouting: {
    version: string;
    jar: string;
    url: string;
    sha256: string;
  };
  java: string;
}

let failed = 0;

function check(name: string, ok: boolean, detail: string): void {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : ` -> ${detail}`}`);
}

const pinned = JSON.parse(readFileSync("tools/toolchain.json", "utf8")) as PinnedToolchain;
console.log(`工具链门禁（固定版本：Node ${pinned.node} / KiCad ${pinned.kicad} / Freerouting ${pinned.freerouting.version} / Java ≥ ${pinned.java}）`);

const nodeActual = process.version.replace(/^v/, "");
check("Node 版本", nodeActual === pinned.node, `实际 v${nodeActual}，要求 v${pinned.node}`);

const kicadActual = kicadVersionString();
check(
  "KiCad 版本",
  kicadActual === pinned.kicad,
  `实际 ${kicadActual ?? "未找到 kicad-cli"}，要求 ${pinned.kicad}`,
);

const jar = findFreerouting();
if (!jar) {
  check("Freerouting jar", false, `未找到 tools/freerouting-*.jar 或 FREEROUTING_JAR`);
} else {
  const version = freeroutingVersionString(jar);
  check(
    "Freerouting 版本",
    version === pinned.freerouting.version,
    `实际 ${version ?? "无法从文件名识别"}（${basename(jar)}），要求 ${pinned.freerouting.version}`,
  );
  const sha = createHash("sha256").update(readFileSync(jar)).digest("hex");
  check(
    "Freerouting jar SHA-256",
    sha === pinned.freerouting.sha256,
    `实际 ${sha}，要求 ${pinned.freerouting.sha256}`,
  );
}

const javaActual = javaVersionString();
const javaMajor = javaActual ? Number(javaActual.split(".")[0]) : NaN;
check(
  "Java 主版本",
  Number.isFinite(javaMajor) && javaMajor >= Number(pinned.java),
  `实际 ${javaActual ?? "未找到 java"}，要求主版本 ≥ ${pinned.java}`,
);

if (failed > 0) {
  console.error(`\n${failed} 项工具链版本不符合固定版本（见 tools/toolchain.json）；修好后再跑发布门禁。`);
  process.exit(1);
}
console.log("\n工具链版本与 tools/toolchain.json 完全一致");