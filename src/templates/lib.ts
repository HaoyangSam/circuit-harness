import { allParts, coreParts, type PartDef, type PartKind } from "../library/parts.js";
import type { TemplateCtx, TemplateDef, TemplateOptionDef } from "./types.js";

/** 模板层唯一允许抛出的错误类型：消息直接给人和模型看 */
export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateError";
  }
}

/** 手写件优先于导入件：同样的角色尽量落到已验证过的料号上 */
const CORE = coreParts();
const CORE_IDS = new Set(CORE.map((p) => p.id));

function pool(): PartDef[] {
  return [...CORE, ...allParts().filter((p) => !CORE_IDS.has(p.id))];
}

function fmtOhm(ohm: number): string {
  if (ohm >= 1e6) return `${Number((ohm / 1e6).toFixed(2))}M`;
  if (ohm >= 1e3) return `${Number((ohm / 1e3).toFixed(2))}k`;
  return `${Number(ohm.toFixed(2))}`;
}

function fmtFarad(f: number): string {
  if (f >= 1e-6) return `${Number((f * 1e6).toFixed(2))}uF`;
  if (f >= 1e-9) return `${Number((f * 1e9).toFixed(1))}nF`;
  return `${Number((f * 1e12).toFixed(0))}pF`;
}

/** 按对数距离挑最接近的候选，2k 与 1k/4k 等距时取前者（库里顺序） */
function nearest<T>(list: T[], value: (t: T) => number, target: number): T {
  let best = list[0];
  let bestScore = Math.abs(Math.log(value(best) / target));
  for (const item of list) {
    const score = Math.abs(Math.log(value(item) / target));
    if (score < bestScore) {
      best = item;
      bestScore = score;
    }
  }
  return best;
}

function coerce(id: string, spec: TemplateOptionDef, raw: unknown): string | number | boolean {
  if (spec.type === "number") {
    const n = typeof raw === "number" ? raw : Number(String(raw).trim());
    if (!Number.isFinite(n)) {
      throw new TemplateError(`模板 ${id} 的选项 ${spec.name} 需要数字，收到 ${JSON.stringify(raw)}`);
    }
    return n;
  }
  if (spec.type === "boolean") {
    if (typeof raw === "boolean") return raw;
    if (raw === "true" || raw === "false") return raw === "true";
    throw new TemplateError(`模板 ${id} 的选项 ${spec.name} 需要 true/false，收到 ${JSON.stringify(raw)}`);
  }
  if (typeof raw === "string" || typeof raw === "number") return String(raw);
  throw new TemplateError(`模板 ${id} 的选项 ${spec.name} 需要字符串，收到 ${JSON.stringify(raw)}`);
}

/**
 * 一次模板展开的上下文：选项校验 + 库内选料。
 * 所有选料失败都抛 TemplateError，消息里带上可用候选，便于模型自我纠正。
 */
export class BuildContext implements TemplateCtx {
  private readonly val = new Map<string, string | number | boolean>();

  constructor(
    private readonly def: TemplateDef,
    given: Record<string, unknown>,
  ) {
    for (const [name, raw] of Object.entries(given)) {
      const spec = this.def.options.find((o) => o.name === name);
      if (!spec) {
        const list = this.def.options.map((o) => o.name).join(" / ") || "（该模板没有选项）";
        throw new TemplateError(`模板 ${this.def.id} 没有选项 "${name}"，可用：${list}`);
      }
      this.val.set(name, coerce(this.def.id, spec, raw));
    }
    for (const o of this.def.options) if (!this.val.has(o.name)) this.val.set(o.name, o.default);
  }

  private get(name: string): string | number | boolean {
    const v = this.val.get(name);
    if (v === undefined) throw new TemplateError(`模板 ${this.def.id} 的选项 ${name} 未定义（模板实现有误）`);
    return v;
  }
  opt(name: string) {
    return this.get(name);
  }
  str(name: string) {
    return String(this.get(name));
  }
  num(name: string) {
    return Number(this.get(name));
  }
  bool(name: string) {
    return Boolean(this.get(name));
  }

  pins(part: PartDef, name: string | RegExp): string[] {
    const source = typeof name === "string" ? `^${name}$` : name.source;
    const flags = typeof name === "string" ? "i" : name.flags.replace("g", "");
    const re = new RegExp(source, flags);
    const nums = part.pins.filter((p) => re.test(p.name)).map((p) => p.num);
    if (!nums.length) {
      throw new TemplateError(
        `模板 ${this.def.id}：${part.id}(${part.mpn}) 没有 ${String(name)} 引脚，实际引脚 ${part.pins
          .map((p) => `${p.num}:${p.name}`)
          .join(" ")}`,
      );
    }
    return nums;
  }

  pinNum(part: PartDef, num: string): string {
    const hit = part.pins.find((p) => p.num === num);
    if (!hit) {
      throw new TemplateError(
        `模板 ${this.def.id}：${part.id}(${part.mpn}) 没有 ${num} 号引脚，实际引脚 ${part.pins
          .map((p) => `${p.num}:${p.name}`)
          .join(" ")}`,
      );
    }
    return hit.num;
  }

  leads(part: PartDef): [string, string] {    if (part.pins.length < 2) {
      throw new TemplateError(`模板 ${this.def.id}：${part.id} 少于两个引脚，不能当两端器件用`);
    }
    return [part.pins[0].num, part.pins[1].num];
  }

  pick(kind: PartKind | PartKind[], what: string, test: (p: PartDef) => boolean): PartDef {
    const kinds = Array.isArray(kind) ? kind : [kind];
    const list = pool().filter((p) => kinds.includes(p.kind));
    const hit = list.find(test);
    if (hit) return hit;
    const sample = list
      .slice(0, 10)
      .map((p) => `${p.id}(${p.mpn}${p.value ? " " + p.value : ""})`)
      .join("、");
    throw new TemplateError(
      `模板 ${this.def.id} 需要${what}，但库里 ${list.length} 个 ${kinds.join("/")} 都不满足；候选：${sample}${
        list.length > 10 ? "…" : ""
      }`,
    );
  }

  resistor(ohm: number): { part: PartDef; value: string } {
    // 同阻值时优先 0402：与提示词里的选料习惯一致，也少一种封装
    const cands = pool()
      .filter((p) => p.kind === "resistor" && p.attrs?.resistance)
      .sort((a, b) => Number(!/0402/.test(a.id)) - Number(!/0402/.test(b.id)));
    if (!cands.length) throw new TemplateError(`模板 ${this.def.id}：器件库里没有带阻值的电阻`);
    const part = nearest(cands, (p) => p.attrs!.resistance!, Math.max(ohm, 1));
    return { part, value: fmtOhm(part.attrs!.resistance!) };
  }

  capacitor(farad: number, minVmax?: number): { part: PartDef; value: string } {
    const cands = pool().filter(
      (p) =>
        p.kind === "capacitor" &&
        p.attrs?.capacitance &&
        (minVmax === undefined || (p.attrs.vmax ?? 0) >= minVmax),
    );
    if (!cands.length) {
      throw new TemplateError(
        `模板 ${this.def.id}：库里没有${minVmax === undefined ? "" : `耐压 ≥${minVmax}V 的`}电容，无法满足该子电路`,
      );
    }
    const part = nearest(cands, (p) => p.attrs!.capacitance!, Math.max(farad, 1e-15));
    return { part, value: fmtFarad(part.attrs!.capacitance!) };
  }
}
