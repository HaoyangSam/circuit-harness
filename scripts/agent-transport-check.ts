import { createServer, type Server } from "node:http";
import { createProvider } from "../src/agent/index.js";
import { HttpError } from "../src/agent/http.js";
import type { ModelProfile } from "../src/agent/config.js";

/**
 * 传输层回归：超时、重试、取消、token 记账。
 *
 * 这些行为以前全都没有（裸 fetch），而且「没有」是看不出来的——
 * 只要供应商正常回包，一切看起来都好；出事的时候表现为「一直转圈」或「整轮失败」。
 * 这里用本地假服务器把四种坏情况固定下来，不需要真模型、不花钱。
 */

const failures: string[] = [];

function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    console.log(`  PASS ${name}`);
  } else {
    console.log(`  FAIL ${name}${detail ? `：${detail}` : ""}`);
    failures.push(name);
  }
}

function profile(port: number, path: string): ModelProfile {
  return {
    kind: "openai",
    preset: "test",
    baseURL: `http://127.0.0.1:${port}/${path}/v1`,
    model: "fake-model",
    apiKey: "sk-test",
    thinking: "off",
    reasoning: false,
  };
}

const okBody = {
  choices: [{ message: { role: "assistant", content: "{\"hello\":1}" } }],
  usage: { prompt_tokens: 1200, completion_tokens: 340 },
};

/** 假供应商：按路径切换行为，顺带统计每个路径被打了几次 */
function startServer(): Promise<{ server: Server; port: number; hits: Map<string, number> }> {
  const hits = new Map<string, number>();
  const server = createServer((req, res) => {
    const key = req.url ?? "/";
    const mode = key.split("/")[1] ?? "";
    hits.set(mode, (hits.get(mode) ?? 0) + 1);
    const n = hits.get(mode) ?? 1;
    req.resume();

    if (mode === "ok") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(okBody));
      return;
    }
    if (mode === "flaky") {
      // 第一次 429 且带 Retry-After: 0，第二次正常
      if (n === 1) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
        res.end(JSON.stringify({ error: "rate limited" }));
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(okBody));
      }
      return;
    }
    if (mode === "down") {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "upstream down" }));
      return;
    }
    if (mode === "hang") {
      // 永不回包：只挂住 socket，等客户端自己超时
      return;
    }
    if (mode === "slow") {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(okBody));
      }, 400);
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ server, port, hits });
    });
  });
}

async function expectThrow(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return null;
  } catch (e) {
    return e;
  }
}

async function main(): Promise<void> {
  const { server, port, hits } = await startServer();
  const say = [{ role: "user" as const, content: "生成一个 LED 指示板" }];

  try {
    console.log("传输层回归（本地假供应商）");

    // 1. 正常：返回文本 + token 记账
    {
      const p = createProvider(profile(port, "ok"))!;
      const text = await p.chat(say);
      check("正常返回文本", text.includes("hello"), text);
      check("记录 prompt token", p.stats.inputTokens === 1200, String(p.stats.inputTokens));
      check("记录 completion token", p.stats.outputTokens === 340, String(p.stats.outputTokens));
      check("没有多余重试", p.stats.retries === 0, String(p.stats.retries));
      check("耗时被记录", p.stats.lastMs > 0, String(p.stats.lastMs));
    }

    // 2. 429 一次后成功：自动退避重试
    {
      const p = createProvider(profile(port, "flaky"))!;
      const text = await p.chat(say);
      check("429 后重试成功", text.includes("hello"), text);
      check("重试次数记成 1", p.stats.retries === 1, String(p.stats.retries));
      check("供应商真的被打了两次", hits.get("flaky") === 2, String(hits.get("flaky")));
    }

    // 3. 503 一直失败：重试到上限后抛，报错带状态码
    {
      const p = createProvider(profile(port, "down"))!;
      const err = (await expectThrow(() => p.chat(say))) as HttpError;
      check("重试耗尽后抛错", err instanceof Error, String(err));
      check("报错带状态码 503", err instanceof HttpError && err.status === 503, String((err as HttpError)?.status));
      check("默认共尝试 3 次", err instanceof HttpError && err.attempts === 3, String((err as HttpError)?.attempts));
    }

    // 4. 供应商不回包：必须超时，不能挂死
    {
      const p = createProvider(profile(port, "hang"))!;
      const t0 = Date.now();
      const err = (await expectThrow(() => p.chat(say, { timeoutMs: 300, retries: 0 }))) as HttpError;
      const ms = Date.now() - t0;
      check("超时被识别", err instanceof HttpError && err.timedOut, String(err));
      check("超时在设定值附近触发", ms >= 280 && ms < 3000, `${ms}ms`);
    }

    // 5. 外部取消：立刻抛、不重试
    {
      const p = createProvider(profile(port, "slow"))!;
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 50);
      const t0 = Date.now();
      const err = (await expectThrow(() => p.chat(say, { signal: ctrl.signal, timeoutMs: 5000 }))) as HttpError;
      const ms = Date.now() - t0;
      check("取消被识别", err instanceof HttpError && err.aborted, String(err));
      check("取消后立刻返回", ms < 300, `${ms}ms`);
    }

    // 6. 超时也走重试：200ms 超时 / 最多再试 3 次 → 共尝试 4 次后放弃
    {
      const p = createProvider(profile(port, "slow"))!;
      const err = (await expectThrow(() => p.chat(say, { timeoutMs: 200, retries: 3 }))) as HttpError;
      check("超时按 retries 重试到上限", err instanceof HttpError && err.attempts === 4, String((err as HttpError)?.attempts));
      check("确认是超时而不是别的错", err instanceof HttpError && err.timedOut, String(err));
    }
  } finally {
    server.closeAllConnections?.();
    server.close();
  }

  console.log(failures.length ? `\n传输层回归失败 ${failures.length} 项：${failures.join(" / ")}` : "\n传输层回归全部通过");
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.stack : e);
  process.exit(1);
});
