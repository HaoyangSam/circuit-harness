import { createProvider, type ChatMessage, type ImagePart } from "./index.js";

/**
 * 需求澄清（intake）：小白只说一句「我想做个能测温度的小玩意儿」时，
 * 分几轮把影响电路设计的关键信息问清楚，再交给生成器。
 *
 * - 每轮 1~4 个选择题，最多 6 轮；模型判断信息够了就 ready。
 * - 支持图片/文档附件：用户拍的作业、讲义先让模型读懂，再决定还缺什么。
 * - 每轮都带上已答内容，模型不能重复问。
 */

export interface IntakeQuestion {
  id: string;
  question: string;
  options: string[];
}

export interface IntakeAnswer {
  question: string;
  answer: string;
}

export interface IntakeResult {
  ready: boolean;
  questions: IntakeQuestion[];
  /** 当前是第几轮（从 1 开始） */
  round: number;
  maxRounds: number;
  note?: string;
}

export const MAX_INTAKE_ROUNDS = 6;
/** 第一轮多问一点，后面收敛到 3 题，避免疲劳 */
const PER_ROUND = { first: 4, later: 3 };

const SYSTEM = `你是硬件需求澄清助手，帮不懂硬件的用户把想法变成可设计的电路需求。

只输出一个 JSON 对象，不要解释：
{"ready": true|false,
 "questions": [{"id":"power","question":"供电从哪来？","options":["USB 5V","锂电池 3.7V","12V 适配器","不确定"]}]}

规则：
1. 共最多 6 轮；每轮只问 1~3 个真正卡住设计的问题，按重要性排序。
2. 每题给 2~4 个具体选项，都是选择题；不要开放题，不要问已答过的问题。
3. 优先覆盖：供电、所需电压/电流、核心功能、对外接口/调试口、尺寸或安装限制、成本与采购渠道。
4. 用户上传了图片或资料时，先理解里面的内容（型号、引脚、题目要求），把这些当成已知条件，不要重问。
5. 已经能开始设计、或继续问也问不出关键信息时，ready=true 且 questions 为空数组。
6. 不要为了凑轮次而追问；信息够就说够了。`;

/** 模型不可用或输出不合法时的兜底问卷（不阻塞流程） */
const FALLBACK: IntakeQuestion[][] = [
  [
    { id: "power", question: "供电从哪来？", options: ["USB 5V", "锂电池 3.7V", "12V 适配器", "还不确定"] },
    { id: "rail", question: "板上需要几伏的电源？", options: ["只要 5V", "只要 3.3V", "5V 和 3.3V 都要", "还不确定"] },
    { id: "core", question: "核心功能是哪一类？", options: ["采集传感器数据", "带屏幕显示", "无线通信（WiFi/蓝牙）", "驱动电机或继电器"] },
  ],
  [
    { id: "io", question: "需要哪些对外接口？", options: ["只要电源输入", "还要调试口（SWD/串口）", "USB 数据", "排针引出 IO"] },
    { id: "size", question: "板子尺寸有要求吗？", options: ["没要求", "小于 30mm", "30~60mm", "要塞进外壳（后面再给尺寸）"] },
  ],
];

function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("没有 JSON");
  return JSON.parse(body.slice(start, end + 1));
}

function normalizeAnswers(history: unknown): IntakeAnswer[] {
  if (!Array.isArray(history)) return [];
  return history
    .map((a) => ({
      question: String((a as IntakeAnswer)?.question ?? "").trim(),
      answer: String((a as IntakeAnswer)?.answer ?? "").trim(),
    }))
    .filter((a) => a.question && a.answer);
}

function sameQuestion(a: string, b: string): boolean {
  const strip = (s: string) => s.replace(/[\s，。？！、,.?!!:：]/g, "");
  const x = strip(a);
  const y = strip(b);
  return x === y || (x.length > 6 && y.length > 6 && (x.includes(y) || y.includes(x)));
}

function clampRound(round: unknown): number {
  const n = Number(round);
  if (!Number.isFinite(n)) return 1;
  return Math.max(1, Math.min(MAX_INTAKE_ROUNDS, Math.floor(n)));
}

function buildUserText(
  prompt: string,
  history: IntakeAnswer[],
  round: number,
  imageCount: number,
): string {
  const lines = [`用户原始需求：\n${prompt}`];
  if (imageCount) lines.push(`用户还提供了 ${imageCount} 张相关图片（见消息，可能是作业、讲义或器件照片），请先读懂。`);
  if (history.length) {
    lines.push(`已经确认的信息（不要重复问）：\n${history.map((h) => `- ${h.question}：${h.answer}`).join("\n")}`);
  }
  lines.push(
    `现在进行第 ${round} 轮澄清（最多 ${MAX_INTAKE_ROUNDS} 轮）。如果信息已经够开始设计，返回 ready=true；否则只问这一轮最关键的 ${PER_ROUND.later} 个以内的问题。`,
  );
  return lines.join("\n\n");
}

export interface IntakeOptions {
  history?: IntakeAnswer[];
  round?: number;
  images?: ImagePart[];
}

export async function buildIntake(prompt: string, opts: IntakeOptions = {}): Promise<IntakeResult> {
  const round = clampRound(opts.round);
  const history = normalizeAnswers(opts.history);
  const images = opts.images ?? [];
  const base = { round, maxRounds: MAX_INTAKE_ROUNDS };

  // 已经问满上限，直接开始设计
  if (round >= MAX_INTAKE_ROUNDS) {
    return { ...base, ready: true, questions: [], note: "已问满 6 轮，直接开始设计" };
  }
  const provider = createProvider();
  // 没有模型就没法生成，别让用户白答问卷
  if (!provider) return { ...base, ready: true, questions: [], note: "未配置模型" };
  // 第一轮就写得很细且没附件，不必再问
  if (round === 1 && !history.length && !images.length && prompt.trim().length >= 160) {
    return { ...base, ready: true, questions: [] };
  }

  const messages: ChatMessage[] = [
    { role: "system", content: SYSTEM },
    {
      role: "user",
      content: images.length
        ? [{ type: "text", text: buildUserText(prompt, history, round, images.length) }, ...images]
        : buildUserText(prompt, history, round, 0),
    },
  ];

  try {
    const raw = await provider.chat(messages);
    const json = extractJson(raw) as { ready?: boolean; questions?: unknown };
    if (json.ready === true) return { ...base, ready: true, questions: [] };

    const limit = round === 1 ? PER_ROUND.first : PER_ROUND.later;
    const questions = Array.isArray(json.questions)
      ? (json.questions as Array<Record<string, unknown>>)
          .slice(0, limit)
          .map((q, i) => ({
            id: String(q.id ?? `q${i}`),
            question: String(q.question ?? "").trim(),
            options: Array.isArray(q.options) ? q.options.slice(0, 4).map(String) : [],
          }))
          .filter((q) => q.question && q.options.length >= 2)
          .filter((q) => !history.some((h) => sameQuestion(h.question, q.question)))
      : [];

    // 模型这轮问不出新东西了，说明信息已够
    if (!questions.length) return { ...base, ready: true, questions: [] };
    return { ...base, ready: false, questions };
  } catch {
    const fallback = FALLBACK[round - 1];
    if (fallback?.length) {
      return {
        ...base,
        ready: false,
        questions: fallback.filter((q) => !history.some((h) => sameQuestion(h.question, q.question))),
        note: "模型输出不合法，用内置问卷",
      };
    }
    return { ...base, ready: true, questions: [], note: "模型不可用，用已有信息直接设计" };
  }
}
