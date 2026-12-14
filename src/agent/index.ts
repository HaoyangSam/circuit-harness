import { allParts, coreParts } from "../library/parts.js";
import { describeParseError, normalizeDesign } from "../ir/schema.js";
import { templateCatalog } from "../templates/index.js";
import { buildDesign } from "../pipeline.js";
import type { Issue } from "../ir/issues.js";
import { activeProfile, type ModelProfile, type ThinkingLevel } from "./config.js";

export interface TextPart {
  type: "text";
  text: string;
}

/** 图片以 base64 传递，各供应商在发请求时映射成自家格式 */
export interface ImagePart {
  type: "image";
  mime: string;
  data: string;
}

export type ContentPart = TextPart | ImagePart;

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | ContentPart[];
}

/** 从可能多模态的消息里取出纯文本（system 拼接、日志用） */
export function textOf(content: string | ContentPart[]): string {
  if (typeof content === "string") return content;
  return content
    .filter((p): p is TextPart => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

function userMessage(prompt: string, images?: ImagePart[]): ChatMessage {
  if (!images?.length) return { role: "user", content: prompt };
  return { role: "user", content: [{ type: "text", text: prompt }, ...images] };
}

/* 三家接口各自的多模态写法 */
function toAnthropicContent(content: string | ContentPart[]) {
  if (typeof content === "string") return content;
  return content.map((p) =>
    p.type === "text"
      ? { type: "text", text: p.text }
      : { type: "image", source: { type: "base64", media_type: p.mime, data: p.data } },
  );
}

function toGeminiParts(content: string | ContentPart[]) {
  if (typeof content === "string") return [{ text: content }];
  return content.map((p) =>
    p.type === "text" ? { text: p.text } : { inlineData: { mimeType: p.mime, data: p.data } },
  );
}

function toOpenAIContent(content: string | ContentPart[]) {
  if (typeof content === "string") return content;
  return content.map((p) =>
    p.type === "text"
      ? { type: "text", text: p.text }
      : { type: "image_url", image_url: { url: `data:${p.mime};base64,${p.data}` } },
  );
}

export interface Provider {
  name: string;
  model: string;
  chat(messages: ChatMessage[]): Promise<string>;
}

/** 思考等级 → Anthropic 的 thinking.budget_tokens */
const ANTHROPIC_BUDGET: Record<Exclude<ThinkingLevel, "off">, number> = { low: 2048, medium: 8192, high: 16384 };
/** 思考等级 → Gemini 2.5 的 thinkingBudget */
const GEMINI_BUDGET: Record<Exclude<ThinkingLevel, "off">, number> = { low: 1024, medium: 8192, high: 24576 };
/** 思考等级 → OpenAI 的 reasoning_effort */
const OPENAI_EFFORT: Record<Exclude<ThinkingLevel, "off">, string> = { low: "low", medium: "medium", high: "high" };

/**
 * 多模型适配：任何 OpenAI 兼容网关（OpenAI / DeepSeek / 通义 / 智谱 / vLLM / Ollama）
 * 走 /chat/completions，Anthropic 走 /v1/messages，Gemini 走 generateContent。
 *
 * 思考等级只在 profile.reasoning 为真时才发送 —— 不支持思考的模型收到这些字段会 400。
 */
export function createProvider(profile: ModelProfile | null = activeProfile()): Provider | null {
  if (!profile) return null;
  const key = profile.apiKey.trim();
  if (!key) return null;
  const thinking = profile.reasoning && profile.thinking !== "off" ? profile.thinking : null;
  const base = profile.baseURL.replace(/\/$/, "");
  const model = profile.model;

  if (profile.kind === "anthropic") {
    return {
      name: "anthropic",
      model,
      async chat(messages) {
        const system = messages.filter((m) => m.role === "system").map((m) => textOf(m.content)).join("\n\n");
        const rest = messages
          .filter((m) => m.role !== "system")
          .map((m) => ({ role: m.role, content: toAnthropicContent(m.content) }));
        const body: Record<string, unknown> = {
          model,
          max_tokens: thinking ? Math.max(8000, ANTHROPIC_BUDGET[thinking] + 4096) : 8000,
          system,
          messages: rest,
        };
        if (thinking) {
          body.thinking = { type: "enabled", budget_tokens: ANTHROPIC_BUDGET[thinking] };
        } else {
          body.temperature = 0.2;
        }
        const res = await fetch(`${base}/v1/messages`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": key,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error(`Anthropic ${res.status}: ${(await res.text()).slice(0, 400)}`);
        const json = (await res.json()) as { content: Array<{ type: string; text?: string }> };
        return json.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
      },
    };
  }

  if (profile.kind === "gemini") {
    return {
      name: "gemini",
      model,
      async chat(messages) {
        const system = messages.filter((m) => m.role === "system").map((m) => textOf(m.content)).join("\n\n");
        const contents = messages
          .filter((m) => m.role !== "system")
          .map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: toGeminiParts(m.content) }));
        const generationConfig: Record<string, unknown> = { temperature: 0.2 };
        if (thinking) generationConfig.thinkingConfig = { thinkingBudget: GEMINI_BUDGET[thinking], includeThoughts: false };
        const res = await fetch(`${base}/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${key}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents, generationConfig }),
        });
        if (!res.ok) throw new Error(`Gemini ${res.status}: ${(await res.text()).slice(0, 400)}`);
        const json = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
        };
        const parts = json.candidates?.[0]?.content?.parts ?? [];
        return parts.filter((p) => !p.thought).map((p) => p.text ?? "").join("");
      },
    };
  }

  return {
    name: "openai-compatible",
    model,
    async chat(messages) {
      const body: Record<string, unknown> = {
        model,
        messages: messages.map((m) => ({ role: m.role, content: toOpenAIContent(m.content) })),
      };
      if (thinking) body.reasoning_effort = OPENAI_EFFORT[thinking];
      else body.temperature = 0.2;
      const res = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`OpenAI 兼容接口 ${res.status}: ${(await res.text()).slice(0, 400)}`);
      const json = (await res.json()) as {
        choices: Array<{ message: { content: string } }>;
      };
      return json.choices?.[0]?.message?.content ?? "";
    },
  };
}

const NO_MODEL = "未配置模型。请打开网页右上角「模型」填好供应商、模型与密钥，或设置 CIRCUIT_API_KEY 等环境变量。";

function partsCatalog(): string {
  const core = coreParts();
  const coreIds = new Set(core.map((p) => p.id));
  const coreText = core
    .map((p) => {
      const pins = p.pins.map((x) => `${x.num}:${x.name}(${x.type})`).join(" ");
      return `- ${p.id} | ${p.mpn} | ${p.kind} | ${p.footprint} | 引脚: ${pins}`;
    })
    .join("\n");
  // 导入库有两百多个真实器件，逐条列引脚会把提示词撑爆，这里只给摘要
  const importedText = allParts()
    .filter((p) => !coreIds.has(p.id))
    .map((p) => `- ${p.id} | ${p.mpn} | ${p.kind} | ${p.value ?? ""} | ${p.footprint} | ${p.pins.length}脚`)
    .join("\n");
  return `${coreText}\n\n真实工程导入库（摘要；引脚以库中定义为准，不要臆造脚号）：\n${importedText}`;
}

const SYSTEM = `你是一名资深硬件工程师，负责把需求转换成机器可校验的电路设计数据（Design IR）。

你只能输出一个 JSON 对象，不要输出任何解释、Markdown 或代码围栏。

JSON 结构：
{
  "meta": { "name": "设计名", "rev": 1, "targets": ["lceda","kicad"] },
  "requirements": { "title": "一句话标题", "summary": "设计说明", "vin": 5,
                    "rails": [{ "name":"3V3", "voltage":3.3, "imax":0.5 }],
                    "interfaces": ["SWD"], "notes": [] },
  "components": [{ "ref":"U1", "part":"库里存在的 id", "value":"可选" }],
  "nets": [{ "name":"3V3", "class":"power|ground|signal|analog|diff", "voltage":3.3,
             "nodes":[{ "ref":"U1", "pin":"24" }] }],
  "sheets": [{ "id":"power", "name":"电源页", "title":"可选副标题",
               "components":[...], "nets":[...] }],
  "buses": [{ "type":"i2c", "sda":"SDA", "scl":"SCL", "rail":"3V3",
              "members":[{ "ref":"U1" }, { "ref":"J3", "address":"0x3C" }] }],
  "boards": [{ "id":"main", "name":"主控板", "sheets":[{ "id":"mcu", "name":"主控页",
               "components":[...], "nets":[...] }] }],
  "boardLinks": [{ "from":{"board":"main","ref":"J1"}, "to":{"board":"sensor","ref":"J2"},
                   "nets":["3V3","GND","SDA"] }],
  "reuseBlocks": [{ "id":"led-ind", "name":"LED 指示",
                    "ports":[{"name":"3V3","net":"3V3"},{"name":"GND","net":"GND"}],
                    "components":[{"ref":"R1","part":"R-0402-220R"},{"ref":"LED1","part":"LED-0805"}],
                    "nets":[{"name":"3V3","class":"power","nodes":[{"ref":"R1","pin":"1"}]}, "..."] }],
  "reuseInstances": [{ "id":"pwr", "block":"led-ind", "refs":{"R1":"R1","LED1":"LED1"} }],
  "blocks": [{ "id":"mcu", "label":"主控", "kind":"mcu", "refs":["U1"] }],
  "links": [{ "from":"power", "to":"mcu", "label":"3V3", "arrow":"to" }]
}

硬性规则：
1. 只能用下面器件库里的 part id，不能自造型号。
2. 每个电源引脚都必须接入电源网络；每个地引脚都必须接入 class=ground 的网络。
3. 每条电源轨至少一颗去耦电容，电容一端接电源、一端接地。
4. 复位/启动类引脚必须有上拉电阻。
5. 网络名不要重复；位号不要重复；引脚号必须是该器件真实存在的引脚。
6. 不要编造立创编号。
7. 一个 (ref, pin) 在所有网络的 nodes 里只能出现一次。如果某个引脚要连到多条线，那是同一个网络内的多个节点，不能把它拆进两个网络。
8. 输出前自查一遍：把所有 nodes 的 ref+pin 列出来，确认没有任何一对重复。
9. 阻值与容值按用途选，优先用这些专用件：
   - LED 限流：R-0402-220R（3.3V 下约 5.9mA）
   - 上拉/下拉：R-0402-10K，需要更强驱动时 R-0402-4K7，弱下拉 R-0402-100K
   - 20pF 负载电容的晶振：两脚各一颗 C-0805-33P
   - 电源去耦：C-0402-100N 为主，C-0603-1U 或 C-0603-10U 做储能。
10. SWD 调试口至少要有 SWDIO、SWCLK、GND 三根线。排针脚数不够时先删 3V3，不能牺牲 SWCLK。
11. 必要时可在 layoutHints.constraints 里写布局硬约束，程序会执行并复核：
    {"kind":"near","a":"Y1","b":"U1","maxMm":6} 表示两者包围盒间距不超过 6mm；
    {"kind":"edge","ref":"J1"} 表示该器件必须贴板边。
    只写确有必要的（晶振、去耦、连接器），宁少勿多，写多了会互相挤占导致无解。
12. 器件较多或明显分成电源 / 主控 / 接口等子系统时可以用 sheets 分页：
    用 sheets 后顶层 components 和 nets 必须留空，器件与网络都写进对应页；
    位号跨页也要全局唯一；同名网络默认跨页合并（3V3 / GND / SDA 这类直接同名即可），
    只在本页使用的网络加 "local": true。
13. 常用子电路优先用参数化模板，不要手写这段连线（程序按库里真实料号选件、自动分配位号，并与同名网络合并）：
    "templates": [{ "template": "ldo", "options": { "vin": "5V", "voutRail": "3V3" } },
                  { "template": "usb-c-sink", "refs": { "j": "J1" }, "options": { "vbus": "5V" } }]
    - 位号可省略（自动分配），要固定时写 "refs": { "角色": "位号" }；
    - 多页设计里每条模板必须写 "sheet"；
    - 模板只声明外部网络名（3V3 / GND / SDA / NRST…），设计里同名网络会自动连上，所以别重复写这些器件；
    - 可选模板与选项见下方清单，选项名写错会直接报错。
14. I2C / SPI / UART 用 buses 声明总线，程序会自动补 I2C 上拉并做地址、接线、电平与上升时间检查：
    "buses": [{ "type": "i2c", "sda": "SDA", "scl": "SCL", "rail": "3V3", "speed": 400000,
                "members": [{ "ref": "U1" }, { "ref": "J3", "address": "0x3C", "vdd": "3V3" }] },
               { "type": "spi", "sck": "SPI_SCK", "mosi": "SPI_MOSI", "miso": "SPI_MISO",
                 "members": [{ "ref": "U1" }, { "ref": "J5" }] },
               { "type": "uart", "tx": "UART_TX", "rx": "UART_RX",
                 "members": [{ "ref": "U1" }, { "ref": "J4" }] }]
    - members 里的 ref 必须是设计里真实存在的位号，且该器件要接到对应信号线；
    - i2c 默认从 rail 经 4.7k 自动补上拉（已有上拉不会重复加），"pullup" 可改阻值或写 false 关闭；
    - 地址写 7 位（"0x3C" 或 60），同一总线地址不能重复；
    - 多页设计里 "sheet" 只是标注，总线跨页仍靠同名网络合并；
    - SPI / UART 不自动加串联电阻（串阻要拆网络，属于设计决策），只做接线检查。
15. 两块及以上独立 PCB 时用 boards 多板，不要把所有板塞进同一个 sheets：
    "boards": [{ "id": "main", "name": "主控板", "sheets": [{ "id": "mcu", "name": "主控页", "components": [...], "nets": [...] }] }]
    - 用了 boards 后顶层 components / nets / sheets 必须留空；每块板至少一页；
    - 位号跨板全局唯一，页 id 也跨板唯一（导出文件按页命名）；
    - 不同板的同名网络不会自动合并（各是独立 PCB），板间连接必须写 "boardLinks"：
      "boardLinks": [{ "from": { "board": "main", "ref": "J1" }, "to": { "board": "sensor", "ref": "J2" },
                       "nets": ["3V3", "GND", "SDA"] }]
      两端 ref 必须是各自板上真实存在的连接器，且该连接器确实接到这些网络；
    - 多板里的 buses 必须写 "sheet" 指明在哪一页补上拉；同名网络跨板但没在 boardLinks 声明会告警（ERC040）。
16. 同一段子电路要放多份时，别复制粘贴，用 reuseBlocks 定义一次、reuseInstances 实例化：
    "reuseBlocks": [{ "id": "led-ind", "name": "LED 指示",
                      "ports": [{ "name": "3V3", "net": "3V3" }, { "name": "GND", "net": "GND" }],
                      "components": [{ "ref": "R1", "part": "R-0402-220R" }, { "ref": "LED1", "part": "LED-0805" }],
                      "nets": [{ "name": "3V3", "class": "power", "nodes": [{ "ref": "R1", "pin": "1" }] }, "..."] }],
    "reuseInstances": [{ "id": "pwr", "block": "led-ind", "refs": { "R1": "R1", "LED1": "LED1" },
                         "portNets": { "GND": "GND" } }]
    - 块内位号是局部的，实例化时自动换成本设计唯一位号；refs 可显式指定位号；
    - ports 把块内网络暴露出去，端口名默认就是外部网络名，可用 portNets 改名；
    - 块内非端口网络自动加实例前缀并设成 local，多个实例之间不会串线；
    - 多页 / 多板必须写 "sheet"；实例的端口要真的连到实例外的器件，否则告警（ERC041）。

器件库：
`;

/** 系统提示词 = 规则 + 器件库 + 模板清单，保证三份清单与实际代码一致 */
function systemPrompt(): string {
  return `${SYSTEM}${partsCatalog()}\n\n子电路模板（templates）：\n${templateCatalog()}`;
}

function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("模型没有返回 JSON");
  return JSON.parse(body.slice(start, end + 1));
}

export interface GenerateResult {
  design: unknown;
  model: string;
  attempts: number;
  raw?: string;
}

/** 需求 → Design IR，失败会把 schema 报错回灌给模型再试一次 */
export async function generateDesign(userPrompt: string, images?: ImagePart[]): Promise<GenerateResult> {
  const provider = createProvider();
  if (!provider) throw new Error(NO_MODEL);

  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt() },
    userMessage(userPrompt, images),
  ];

  let lastError = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    const raw = await provider.chat(messages);
    try {
      const design = normalizeDesign(extractJson(raw));
      return { design, model: `${provider.name}:${provider.model}`, attempts: attempt, raw };
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
      messages.push({ role: "assistant", content: raw });
      messages.push({
        role: "user",
        content: `上面这份 JSON 不合法，报错：${lastError}\n请修正后重新输出完整 JSON。`,
      });
    }
  }
  throw new Error(`模型两次都没能给出合法设计数据：${lastError}`);
}

export interface RoundReport {
  round: number;
  errors: Issue[];
  repaired: number;
}

export interface ConvergeResult {
  design: unknown;
  model: string;
  rounds: number;
  history: RoundReport[];
  ok: boolean;
  raw?: string;
}

function feedback(issues: Issue[], previous: unknown): string {
  const list = issues
    .slice(0, 12)
    .map((i, k) => {
      const at = i.anchor?.ref ? `${i.anchor.ref}${i.anchor.pin ? "." + i.anchor.pin : ""}` : "-";
      return `${k + 1}. [${i.code}] ${i.title}（位号 ${at}）\n   依据：${i.detail}${i.hint ? `\n   建议：${i.hint}` : ""}`;
    })
    .join("\n");

  return `你上一版输出的设计结构合法，但没通过电气/参数校验，有 ${issues.length} 个错误：

${list}

要求：
1. 在上一版基础上只修改必要的部分，不要改动已经正确的连接。
2. 仍然只能使用器件库里已有的 part id。
3. 输出完整 JSON，不要输出解释。

上一版 JSON：
${JSON.stringify(previous)}`;
}

/**
 * 生成 + 收敛：LLM 出稿 → 四道关校验 → 错误回灌 → 重出稿。
 * 每次重试都带着上一版完整 IR，避免模型把已经对的部分推倒重来。
 */
export async function generateConverged(
  userPrompt: string,
  opts: { maxRounds?: number; onRound?: (r: RoundReport) => void; images?: ImagePart[] } = {},
): Promise<ConvergeResult> {
  const provider = createProvider();
  if (!provider) throw new Error(NO_MODEL);

  const maxRounds = opts.maxRounds ?? 4;
  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt() },
    userMessage(userPrompt, opts.images),
  ];
  const history: RoundReport[] = [];

  let schemaError = "";
  for (let round = 1; round <= maxRounds; round++) {
    const raw = await provider.chat(messages);
    let design: unknown;
    try {
      design = normalizeDesign(extractJson(raw));
    } catch (e) {
      schemaError = describeParseError(e);
      messages.push({ role: "assistant", content: raw });
      messages.push({
        role: "user",
        content: `这份 JSON 不合法：${schemaError}\n请修正结构后重新输出完整 JSON。`,
      });
      history.push({ round, errors: [], repaired: 0 });
      continue;
    }

    const built = buildDesign(design, { repair: true });
    const errors = built.issuesAfter.filter((i) => i.severity === "error");
    const report: RoundReport = { round, errors, repaired: built.repairs.length };
    history.push(report);
    opts.onRound?.(report);

    if (errors.length === 0) {
      return { design, model: `${provider.name}:${provider.model}`, rounds: round, history, ok: true, raw };
    }

    messages.push({ role: "assistant", content: raw });
    messages.push({ role: "user", content: feedback(errors, design) });

    if (round === maxRounds) {
      return { design, model: `${provider.name}:${provider.model}`, rounds: round, history, ok: false, raw };
    }
  }

  throw new Error(`模型 ${maxRounds} 轮都未能给出合法设计数据：${schemaError}`);
}
