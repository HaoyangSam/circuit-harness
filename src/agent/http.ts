/**
 * 模型调用的传输层：超时、退避重试、取消、耗时记账。
 *
 * 为什么单独一层：原来三家 provider 都是裸 `await fetch(...)`，四个问题一起存在——
 *   1. 供应商不回包就永远挂着（用户看到的是「一直在生成」）；
 *   2. 撞到 429/5xx 直接整轮失败，明明退避两秒就能过；
 *   3. 前端断开（SSE close）后上游调用还在烧钱；
 *   4. 花了多少 token 完全不知道，改提示词只能靠感觉。
 * 这一层只做传输，不掺业务；每次调用返回 json + 耗时 + 尝试次数，token 由 provider 自己解析。
 */

export interface HttpOptions {
  /** 单次请求超时（毫秒），默认取 CIRCUIT_TIMEOUT_MS 或 120s */
  timeoutMs?: number;
  /** 首次之外的重试次数，默认取 CIRCUIT_RETRIES 或 2 */
  retries?: number;
  /** 外部取消：前端断开、用户点停止都走这里 */
  signal?: AbortSignal;
  /** 报错信息里的前缀，例如 "Anthropic" */
  label?: string;
}

export class HttpError extends Error {
  status?: number;
  retryable: boolean;
  retryAfterMs?: number;
  timedOut: boolean;
  aborted: boolean;
  attempts: number;

  constructor(
    message: string,
    opts: { status?: number; retryable: boolean; retryAfterMs?: number; timedOut?: boolean; aborted?: boolean; attempts: number },
  ) {
    super(message);
    this.name = "HttpError";
    this.status = opts.status;
    this.retryable = opts.retryable;
    this.retryAfterMs = opts.retryAfterMs;
    this.timedOut = opts.timedOut ?? false;
    this.aborted = opts.aborted ?? false;
    this.attempts = opts.attempts;
  }
}

export interface HttpResult<T> {
  json: T;
  /** 实际尝试次数（含首次） */
  attempts: number;
  /** 总耗时（含重试与退避） */
  ms: number;
  /** 最终这次成功的响应头，便于读取 x-ratelimit 之类 */
  headers: Headers;
}

const retryableStatus = (s: number): boolean => s === 408 || s === 409 || s === 425 || s === 429 || s >= 500;

function backoffMs(attempt: number, retryAfterMs?: number): number {
  if (retryAfterMs !== undefined) return Math.min(retryAfterMs, 10_000);
  const base = Math.min(500 * 2 ** (attempt - 1), 8_000);
  return base + Math.floor(Math.random() * 250);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** 解析 Retry-After：秒数或 HTTP 日期 */
function parseRetryAfter(v: string | null): number | undefined {
  if (!v) return undefined;
  const sec = Number(v);
  if (Number.isFinite(sec)) return Math.max(0, sec * 1000);
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

/**
 * POST JSON，带超时/重试/取消。返回解析后的 JSON 与耗时。
 * 只有「重试有意义」的错误才重试：网络抖动、超时、429、5xx；4xx（除上面几种）立刻抛。
 */
export async function postJson<T>(
  url: string,
  init: { headers: Record<string, string>; body: unknown },
  opts: HttpOptions = {},
): Promise<HttpResult<T>> {
  const timeoutMs = opts.timeoutMs ?? Number(process.env.CIRCUIT_TIMEOUT_MS ?? 120_000);
  const maxRetries = opts.retries ?? Number(process.env.CIRCUIT_RETRIES ?? 2);
  const label = opts.label ?? "模型接口";
  const started = Date.now();
  let attempt = 0;

  for (;;) {
    attempt++;
    let timedOut = false;
    const ctrl = new AbortController();
    const onExternalAbort = () => ctrl.abort();
    opts.signal?.addEventListener("abort", onExternalAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutMs);

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: init.headers,
        body: JSON.stringify(init.body),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
        throw new HttpError(`${label} ${res.status}: ${text.slice(0, 400)}`, {
          status: res.status,
          retryable: retryableStatus(res.status),
          retryAfterMs,
          attempts: attempt,
        });
      }
      const json = (await res.json()) as T;
      return { json, attempts: attempt, ms: Date.now() - started, headers: res.headers };
    } catch (e) {
      const err = toError(e, { label, attempt, timedOut, signal: opts.signal, started });
      const canRetry = err.retryable && attempt <= maxRetries;
      if (!canRetry) throw err;
      await sleep(backoffMs(attempt, err.retryAfterMs), opts.signal).catch(() => {
        throw err;
      });
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onExternalAbort);
    }
  }
}

function toError(
  e: unknown,
  ctx: { label: string; attempt: number; timedOut: boolean; signal?: AbortSignal; started: number },
): HttpError {
  if (e instanceof HttpError) return e;
  if (ctx.signal?.aborted) {
    return new HttpError(`${ctx.label} 调用已取消（用户中断或连接关闭）`, { retryable: false, aborted: true, attempts: ctx.attempt });
  }
  if (ctx.timedOut) {
    return new HttpError(`${ctx.label} 超时（${Date.now() - ctx.started}ms 未返回）`, {
      retryable: true,
      timedOut: true,
      attempts: ctx.attempt,
    });
  }
  const msg = e instanceof Error ? e.message : String(e);
  return new HttpError(`${ctx.label} 请求失败：${msg}`, { retryable: true, attempts: ctx.attempt });
}
