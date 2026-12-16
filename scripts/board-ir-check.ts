import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkBoardIrSource, emptyBoardIr, boardFingerprint, type BoardIr } from "../src/pcb/board-ir.js";

/**
 * board-ir.json 来源核对门禁。
 *
 * 要防的是一件很具体的事：`board-ir.json` 是上一块板留下的，人却拿它去解释/检查当前这块板。
 * 以前没有任何字段能区分这两者，旧文件照样能通过所有对账。
 *
 * 这里不需要 KiCad：用一个假板文件 + 手写 IR 就能覆盖全部四种状态。
 * 真正的端到端（PCB → IR → 核对）由 test:pcb 在真机上跑。
 */

const DIR = "out/_board-ir-check";
const BOARD = join(DIR, "fake.kicad_pcb");
const IR = join(DIR, "board-ir.json");

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? `：${detail}` : ""}`);
  if (!ok) failures.push(name);
}

mkdirSync(DIR, { recursive: true });

const boardText = '(kicad_pcb (version 20240108) (generator "test") (general (thickness 1.6)))\n';
writeFileSync(BOARD, boardText, "utf8");
const fp = boardFingerprint(BOARD);

function writeIr(ir: BoardIr): void {
  writeFileSync(IR, JSON.stringify(ir, null, 2), "utf8");
}

function irWith(source: BoardIr["source"]): BoardIr {
  const ir = emptyBoardIr("fake");
  return { ...ir, source };
}

console.log("board-ir.json 来源核对门禁");

// 1. 指纹一致
writeIr(irWith({ kind: "kicad", path: BOARD, bytes: fp.bytes, sha256: fp.sha256 }));
{
  const r = checkBoardIrSource(IR, BOARD);
  check("指纹一致时判 ok", r.status === "ok", `${r.status} / ${r.message}`);
}

// 2. 板文件变了（同一个路径，内容不同）——必须硬冲突
writeFileSync(BOARD, boardText + "; 人工改过一笔\n", "utf8");
{
  const r = checkBoardIrSource(IR, BOARD);
  check("板文件被改过后判 stale", r.status === "stale", `${r.status} / ${r.message}`);
  check("stale 的消息说清了是旧板", /旧板/.test(r.message), r.message);
  check("stale 不带 ok 标记", r.status !== "ok");
  check(
    "stale 同时给出两边的指纹",
    r.expected?.sha256 === fp.sha256 && r.actual?.sha256 !== fp.sha256,
    JSON.stringify({ expected: r.expected?.sha256, actual: r.actual?.sha256 }),
  );
}

// 3. 旧版本 IR：没有指纹
writeIr(irWith({ kind: "kicad", path: BOARD }));
{
  const r = checkBoardIrSource(IR, BOARD);
  check("没有指纹时判 unverified（数据不足不算通过）", r.status === "unverified", `${r.status} / ${r.message}`);
}

// 4. 源板文件不在
writeIr(irWith({ kind: "kicad", path: join(DIR, "gone.kicad_pcb"), bytes: fp.bytes, sha256: fp.sha256 }));
{
  const r = checkBoardIrSource(IR, join(DIR, "gone.kicad_pcb"));
  check("源板文件不存在时判 no-board", r.status === "no-board", `${r.status} / ${r.message}`);
  check("no-board 会说出 IR 里记的指纹", /记的是/.test(r.message), r.message);
}

// 5. IR 本身坏了
writeFileSync(IR, "{ 这不是 JSON", "utf8");
{
  const r = checkBoardIrSource(IR, BOARD);
  check("IR 不是 JSON 时判 no-ir", r.status === "no-ir", `${r.status} / ${r.message}`);
}

// 6. 跨语言键名对账：Python 写出来的键必须就是 TS 读的这两个
{
  const py = readFileSync("tools/kicad_pcb_ir.py", "utf8");
  check('Python 写 source.bytes', /"bytes":\s*src_bytes/.test(py), "tools/kicad_pcb_ir.py 里找不到 \"bytes\": src_bytes");
  check(
    'Python 写 source.sha256',
    /"sha256":\s*src_sha256/.test(py),
    "tools/kicad_pcb_ir.py 里找不到 \"sha256\": src_sha256",
  );
  check("Python 用的是 sha256 而不是别的算法", /hashlib\.sha256\(data\)/.test(py));
}

// 7. 指纹算法两端一致（TS 侧按原字节算 sha256）
{
  const expect = createHash("sha256").update(readFileSync(BOARD)).digest("hex");
  check("TS 的 boardFingerprint 就是文件字节的 sha256", boardFingerprint(BOARD).sha256 === expect);
}

console.log(failures.length ? `\n来源核对门禁失败 ${failures.length} 项：${failures.join(" / ")}` : "\n来源核对门禁全部通过");
if (failures.length) process.exit(1);
