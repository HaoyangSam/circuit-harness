import { allParts, coreParts, type PartDef, type PartKind } from "./parts.js";

/**
 * 器件检索：把「整库塞进提示词」换成「按需求取候选」。
 *
 * 为什么要有这个文件：system prompt 原来把 386 个器件全列出来（36 KB ≈ 9.5k token，
 * 占提示词 85%），而每轮重试都要重发一次。器件到 300 个以上时，这条路的成本是平方级增长的。
 *
 * 这里的实现是确定性的纯打分，不联网、不调模型，因此可以被回归脚本精确断言。
 * 排序不是「猜哪个好」，而是「谁更可能被这需求用到」，理由都写进 why 便于排查。
 */

export interface PartHit {
  part: PartDef;
  score: number;
  why: string[];
  /** 常备件：需求隐含要用，不受每类配额限制 */
  staple?: boolean;
}

export interface SearchOptions {
  /** 取前多少个候选，默认 40 */
  limit?: number;
  /** 只要这些类别的器件 */
  kinds?: PartKind[];
  /** 每类最多占几个名额，默认 12：不让 84 个电阻把 40 个候选位全占了 */
  perKind?: number;
}

/** 中文需求词 → 器件类别。宁可多映射，不要漏：漏了就是「库里明明有却选不到」 */
const KIND_RULES: Array<{ re: RegExp; kinds: PartKind[]; label: string }> = [
  { re: /电阻|上拉|下拉|限流|分压|采样电阻|resistor|\bres\b|\br\d/i, kinds: ["resistor"], label: "电阻类" },
  { re: /电容|去耦|旁路|滤波|储能|退耦|capacitor|\bcap\b/i, kinds: ["capacitor"], label: "电容类" },
  { re: /电感|磁珠|inductor|ferrite|\bbead\b/i, kinds: ["inductor"], label: "电感类" },
  { re: /二极管|整流|防反接|肖特基|续流|tvs|esd|diode/i, kinds: ["diode"], label: "二极管类" },
  { re: /led|发光|指示灯|照明/i, kinds: ["led"], label: "LED" },
  { re: /晶振|晶体|振荡器|crystal|oscillator|xtal/i, kinds: ["crystal"], label: "晶振" },
  { re: /稳压|ldo|降压|升压|电源芯片|电源管理|regulator|buck|boost|dcdc/i, kinds: ["regulator"], label: "电源类" },
  { re: /排针|排母|连接器|插座|母座|端子|接线|header|connector|usb-?c|type-?c|jst|xh\d/i, kinds: ["connector"], label: "连接器" },
  { re: /mcu|单片机|主控|微控制|处理器|芯片|\bic\b|蜂鸣|按键|开关|mos|三极管|传感器/i, kinds: ["ic"], label: "芯片/分立" },
];

/**
 * 常备件：某些需求天然需要它们，但字面上不出现具体型号（比如「I2C」必然要上拉电阻）。
 * 这些直接加权进候选，避免模型因为候选里没有 4.7k 而自己编一个型号。
 */
const STAPLES: Array<{ re: RegExp; ids: string[]; why: string }> = [
  { re: /i2c|sda|scl|上拉|pull-?up/i, ids: ["R-0402-4K7", "R-0402-10K"], why: "I2C 上拉常备件" },
  { re: /下拉|pull-?down|boot|en\b/i, ids: ["R-0402-10K", "R-0402-100K"], why: "下拉/配置常备件" },
  { re: /led|发光|指示灯|照明|灯/, ids: ["LED-0805", "R-0402-220R", "R-0402-1K"], why: "LED 指示常备件" },
  { re: /去耦|滤波|旁路|电源|ldo|稳压|usb/i, ids: ["C-0402-100N", "C-0603-10U", "C-0603-1U"], why: "去耦/储能常备件" },
  { re: /晶振|晶体|xtal|osc/i, ids: ["C-0805-22P", "C-0805-33P"], why: "晶振负载电容常备件" },
  { re: /排针|引出|调试|接口|header|swd|uart|串口/i, ids: ["HDR-1X02", "HDR-1X04", "HDR-1X06"], why: "排针常备件" },
  { re: /usb|type-?c|充电|供电/i, ids: ["USB-C-16P", "USB-C-24P"], why: "USB-C 接口常备件" },
  { re: /复位|reset|按键|按钮/i, ids: ["SW-PUSH"], why: "复位按键常备件" },
  { re: /防反接|肖特基|保护/i, ids: ["D-SCH-B5817W"], why: "防反接常备件" },
];

/** 提取检索词：英文/型号片段（>=2 字符）+ 中文二字词（用于匹配描述） */
export function tokenize(text: string): { ascii: string[]; cjk: string[] } {
  const lower = text.toLowerCase();
  const ascii = [...new Set((lower.match(/[a-z0-9][a-z0-9._+-]*/g) ?? []).filter((t) => t.length >= 2))];
  const cjkRuns = lower.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  const cjk = new Set<string>();
  for (const run of cjkRuns) for (let i = 0; i + 2 <= run.length; i++) cjk.add(run.slice(i, i + 2));
  return { ascii, cjk: [...cjk] };
}

const CORE_IDS = new Set(coreParts().map((p) => p.id));

/** 「5.1kΩ」「100nF」「220R」统一成 5.1k / 100n / 220，让需求里的阻容值和库里 value 能对上 */
export function normValue(s: string | undefined): string {
  if (!s) return "";
  return s
    .toLowerCase()
    .replace(/Ω|ω|ohms?/g, "")
    .replace(/\s+/g, "")
    .replace(/f$/, "")
    .replace(/r$/, "");
}

function scorePart(part: PartDef, ascii: string[], cjk: string[], kindHits: Map<PartKind, string>): PartHit | null {
  const why: string[] = [];
  let score = 0;
  const id = part.id.toLowerCase();
  const mpn = part.mpn.toLowerCase();
  const text = `${part.desc ?? ""} ${part.value ?? ""}`.toLowerCase();

  for (const t of ascii) {
    if (id === t) {
      score += 100;
      why.push(`id 精确命中 ${t}`);
    } else if (t.length >= 3 && id.includes(t)) {
      score += 30;
      why.push(`id 含 ${t}`);
    } else if (t.length >= 3 && mpn.includes(t)) {
      score += 28;
      why.push(`mpn 含 ${t}`);
    } else if (t.length >= 2 && text.includes(t)) {
      score += 8;
    }
  }

  const val = normValue(part.value);
  for (const t of ascii) {
    const tv = normValue(t);
    if (val && tv.length >= 2 && val === tv) {
      score += 55;
      why.push(`值 ${part.value}`);
    }
  }

  for (const g of cjk) {
    if (text.includes(g) || id.includes(g)) {
      score += 6;
      why.push(`描述含「${g}」`);
    }
    if (part.id.includes(g)) score += 4;
  }

  const kindLabel = kindHits.get(part.kind);
  if (kindLabel) {
    score += 24;
    why.push(kindLabel);
  }

  if (CORE_IDS.has(part.id)) score += 3;
  if (part.lcscVerified) score += 2;

  if (score <= 0) return null;
  return { part, score, why };
}

/**
 * 按需求文本检索候选器件。分数为 0 的器件不会返回；
 * 常备件即使 0 分也会被加权带上（它们是「需求隐含」而非「字面命中」）。
 */
export function searchParts(query: string, opts: SearchOptions = {}): PartHit[] {
  const limit = opts.limit ?? 40;
  const { ascii, cjk } = tokenize(query);

  const kindHits = new Map<PartKind, string>();
  for (const rule of KIND_RULES) {
    if (!rule.re.test(query)) continue;
    for (const k of rule.kinds) if (!kindHits.has(k)) kindHits.set(k, rule.label);
  }

  const hits = new Map<string, PartHit>();
  for (const part of allParts()) {
    if (opts.kinds && !opts.kinds.includes(part.kind)) continue;
    const hit = scorePart(part, ascii, cjk, kindHits);
    if (hit) hits.set(part.id, hit);
  }

  for (const staple of STAPLES) {
    if (!staple.re.test(query)) continue;
    for (const id of staple.ids) {
      if (opts.kinds) {
        const p = allParts().find((x) => x.id === id);
        if (!p || !opts.kinds.includes(p.kind)) continue;
      }
      const hit = hits.get(id);
      if (hit) {
        hit.score += 45;
        hit.why.push(staple.why);
        hit.staple = true;
      } else {
        const part = allParts().find((p) => p.id === id);
        if (part) hits.set(id, { part, score: 45, why: [staple.why], staple: true });
      }
    }
  }

  const sorted = [...hits.values()].sort(
    (a, b) =>
      b.score - a.score ||
      Number(CORE_IDS.has(b.part.id)) - Number(CORE_IDS.has(a.part.id)) ||
      a.part.id.localeCompare(b.part.id),
  );

  // 按类配额：阻容数量远多于芯片，纯按分数排会把二极管、晶振这类「一件顶一用」的挤出去
  const perKind = opts.perKind ?? 12;
  const used = new Map<PartKind, number>();
  const picked: PartHit[] = [];
  for (const h of sorted) {
    if (picked.length >= limit) break;
    const n = used.get(h.part.kind) ?? 0;
    if (n >= perKind && !h.staple) continue;
    used.set(h.part.kind, n + 1);
    picked.push(h);
  }
  // 配额卡掉后还有空位时，按分数补满
  if (picked.length < limit) {
    const have = new Set(picked.map((h) => h.part.id));
    for (const h of sorted) {
      if (picked.length >= limit) break;
      if (!have.has(h.part.id)) picked.push(h);
    }
  }
  return picked;
}

/** 检索结果里没有、但需求确实提到了的型号：给报错信息用，指明「没有这件」而不是含糊地说不在库 */
export function describeMiss(query: string, hits: PartHit[]): string[] {
  const have = new Set(hits.map((h) => h.part.id.toLowerCase()));
  const { ascii } = tokenize(query);
  return ascii.filter((t) => t.length >= 4 && /[a-z]/.test(t) && /\d/.test(t) && !have.has(t)).slice(0, 5);
}
