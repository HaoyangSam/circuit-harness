/**
 * 生成时间戳的唯一来源。
 *
 * 为什么不让各发射器直接 `new Date()`：`.epro2`、KiCad 工程、原理图、制造包里都带日期，
 * 一旦读到真实时钟，同一份 IR 每次生成的文件都不同——没法做 golden 快照，也没法在
 * review 里看清「这次到底改了哪根线」。
 *
 * 设 `CIRCUIT_BUILD_TIME`（ISO 8601）即可把整套输出钉在某个时刻；不设就是真实时间。
 * 门禁脚本 (`scripts/golden-check.ts`) 固定用 2026-01-01T00:00:00.000Z。
 */
let cached: Date | null = null;

export function buildTime(): Date {
  if (cached) return cached;
  const raw = process.env.CIRCUIT_BUILD_TIME?.trim();
  if (!raw) {
    cached = new Date();
    return cached;
  }
  const t = new Date(raw);
  if (Number.isNaN(t.getTime())) throw new Error(`CIRCUIT_BUILD_TIME 不是合法时间：${raw}`);
  cached = t;
  return cached;
}

/** 毫秒时间戳，用于 `.epro2` 的 updateTime / version */
export function buildTimeMs(): number {
  return buildTime().getTime();
}

/** 完整 ISO，用于制造包 generatedAt 这类需要精确时刻的字段 */
export function buildIso(): string {
  return buildTime().toISOString();
}

/** YYYY-MM-DD，用于图纸日期、页脚 */
export function buildDay(): string {
  return buildIso().slice(0, 10);
}

/** 测试用：清缓存（改了环境变量之后要重新读） */
export function resetBuildTime(): void {
  cached = null;
}
