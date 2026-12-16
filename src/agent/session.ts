import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * 生成会话落盘。
 *
 * 现状：附件只在内存，生成结果靠前端回传，刷新页面就没了；
 * 更麻烦的是「这次花了多少 token、第几轮才过、模型原始输出长什么样」事后无从查证，
 * 调提示词只能靠感觉。每次生成落一个目录，产物是纯 JSON，人不看也行，脚本能读。
 */

export interface SessionMeta {
  prompt: string;
  model?: string;
  /** 附件数量（图片/文本），内容太大不落盘 */
  attachments?: number;
  /** 需求追问的问答，便于复盘「是问题问歪了还是模型没听懂」 */
  answers?: unknown;
}

export interface SessionRound {
  round: number;
  repaired: number;
  errors: Array<{ code: string; title: string; detail: string }>;
}

export interface Session {
  dir: string;
  writeRound(round: number, raw: string, report: SessionRound): void;
  finish(payload: unknown): void;
  fail(error: unknown): void;
}

function slug(text: string, max = 16): string {
  const cleaned = text.replace(/[\s\\/:*?"<>|]+/g, "-").replace(/^-+|-+$/g, "");
  return (cleaned || "session").slice(0, max);
}

function stamp(d = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  // 带毫秒：同一秒内同需求的并发请求不再撞目录；再用独占 mkdir 兜底同毫秒碰撞
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(
    d.getSeconds(),
  )}-${p(d.getMilliseconds(), 3)}`;
}

export function openSession(meta: SessionMeta, root = "out/sessions"): Session {
  mkdirSync(root, { recursive: true });
  const base = resolve(root, `${stamp()}-${slug(meta.prompt)}`);
  let dir = base;
  for (let suffix = 1; ; suffix++) {
    try {
      mkdirSync(dir, { recursive: false });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") {
        dir = `${base}-${suffix}`;
        continue;
      }
      throw e;
    }
  }
  writeFileSync(
    join(dir, "meta.json"),
    JSON.stringify({ ...meta, startedAt: new Date().toISOString() }, null, 2) + "\n",
    "utf8",
  );

  return {
    dir,
    writeRound(round, raw, report) {
      const body = { ...report, raw };
      writeFileSync(join(dir, `round-${String(round).padStart(2, "0")}.json`), JSON.stringify(body, null, 2) + "\n", "utf8");
    },
    finish(payload) {
      writeFileSync(join(dir, "result.json"), JSON.stringify(payload, null, 2) + "\n", "utf8");
    },
    fail(error) {
      const msg = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
      writeFileSync(join(dir, "error.txt"), msg + "\n", "utf8");
    },
  };
}
