import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/**
 * 模型配置：只存一份「当前生效」的配置，够用且不至于让 UI 变成配置表。
 * 密钥以明文存在本地 data/models.json（已被 .gitignore 排除），对外的接口一律打码。
 */

export type ProviderKind = "openai" | "anthropic" | "gemini";

/** 关闭 / 低 / 中 / 高：映射到各家的思考参数，见 agent/index.ts */
export type ThinkingLevel = "off" | "low" | "medium" | "high";

export const THINKING_LEVELS: ThinkingLevel[] = ["off", "low", "medium", "high"];

export interface ModelProfile {
  /** 供应商种类，决定请求格式 */
  kind: ProviderKind;
  /** 预设名，仅用于显示与回填 */
  preset: string;
  baseURL: string;
  model: string;
  apiKey: string;
  thinking: ThinkingLevel;
  /**
   * 该模型是否接受思考参数。
   * 不支持思考的模型（如 gpt-4o-mini、claude-3-haiku）收到这些字段会直接 400，所以必须显式关掉。
   */
  reasoning: boolean;
}

export interface ProviderPreset {
  id: string;
  label: string;
  kind: ProviderKind;
  baseURL: string;
  model: string;
  /** 默认是否勾上「支持思考参数」 */
  reasoning: boolean;
  note?: string;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    kind: "openai",
    baseURL: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    reasoning: false,
    note: "o 系列 / gpt-5 系列才支持 reasoning_effort",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    kind: "openai",
    baseURL: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    reasoning: false,
    note: "deepseek-reasoner 自带思考，不需要额外参数",
  },
  {
    id: "qwen",
    label: "通义千问（DashScope 兼容模式）",
    kind: "openai",
    baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
    reasoning: false,
    note: "思考等级会以 reasoning_effort 传递，模型不认就关掉开关",
  },
  {
    id: "zhipu",
    label: "智谱 GLM",
    kind: "openai",
    baseURL: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-4-plus",
    reasoning: false,
  },
  {
    id: "moonshot",
    label: "月之暗面 Kimi",
    kind: "openai",
    baseURL: "https://api.moonshot.cn/v1",
    model: "moonshot-v1-8k",
    reasoning: false,
  },
  {
    id: "ollama",
    label: "本地 Ollama",
    kind: "openai",
    baseURL: "http://localhost:11434/v1",
    model: "qwen2.5:7b",
    reasoning: false,
    note: "本地模型无需密钥，Key 随便填",
  },
  {
    id: "anthropic",
    label: "Anthropic Claude",
    kind: "anthropic",
    baseURL: "https://api.anthropic.com",
    model: "claude-sonnet-4-5",
    reasoning: true,
    note: "思考等级映射到 thinking.budget_tokens",
  },
  {
    id: "gemini",
    label: "Google Gemini",
    kind: "gemini",
    baseURL: "https://generativelanguage.googleapis.com",
    model: "gemini-2.5-flash",
    reasoning: true,
    note: "思考等级映射到 thinkingBudget（2.5 系列支持）",
  },
];

export interface ModelConfig {
  version: number;
  profile: ModelProfile | null;
}

const CONFIG_PATH = () => resolve("data", "models.json");

let cache: ModelConfig | null = null;

export function loadModelConfig(): ModelConfig {
  if (cache) return cache;
  const p = CONFIG_PATH();
  if (!existsSync(p)) {
    cache = { version: 1, profile: null };
    return cache;
  }
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<ModelConfig>;
    cache = { version: raw.version ?? 1, profile: raw.profile ?? null };
  } catch {
    cache = { version: 1, profile: null };
  }
  return cache;
}

export function saveModelConfig(cfg: ModelConfig): void {
  const p = CONFIG_PATH();
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  cache = cfg;
}

/** 当前生效的配置：优先本地文件，其次环境变量，都没有返回 null */
export function activeProfile(): ModelProfile | null {
  const fromFile = loadModelConfig().profile;
  if (fromFile && fromFile.apiKey.trim() && fromFile.model.trim()) return fromFile;
  return profileFromEnv();
}

function profileFromEnv(): ModelProfile | null {
  const key = process.env.CIRCUIT_API_KEY ?? process.env.OPENAI_API_KEY ?? process.env.ANTHROPIC_API_KEY;
  if (!key) return null;
  const raw = (process.env.CIRCUIT_PROVIDER ?? "openai").toLowerCase();
  const kind: ProviderKind = raw === "anthropic" ? "anthropic" : raw === "gemini" || raw === "google" ? "gemini" : "openai";
  const preset = PROVIDER_PRESETS.find((p) => p.kind === kind);
  const thinking = (process.env.CIRCUIT_THINKING as ThinkingLevel) ?? "off";
  return {
    kind,
    preset: preset?.id ?? "custom",
    baseURL: process.env.CIRCUIT_API_BASE ?? preset?.baseURL ?? "https://api.openai.com/v1",
    model: process.env.CIRCUIT_MODEL ?? preset?.model ?? "gpt-4o-mini",
    apiKey: key,
    thinking,
    reasoning: process.env.CIRCUIT_REASONING ? process.env.CIRCUIT_REASONING !== "0" : thinking !== "off",
  };
}

/** 对外展示用：密钥只留头尾几位，前端拿不到原文 */
export function maskKey(key: string): string {
  const k = key.trim();
  if (!k) return "";
  if (k.length <= 8) return "••••";
  return `${k.slice(0, 3)}••••${k.slice(-4)}`;
}

export interface PublicProfile extends Omit<ModelProfile, "apiKey"> {
  apiKey: string;
  hasKey: boolean;
}

export function publicConfig(): { profile: PublicProfile | null; presets: ProviderPreset[] } {
  const p = loadModelConfig().profile;
  return {
    profile: p ? { ...p, apiKey: maskKey(p.apiKey), hasKey: Boolean(p.apiKey.trim()) } : null,
    presets: PROVIDER_PRESETS,
  };
}

/** 保存时把打码值还原成旧密钥，避免前端回写把真 Key 冲掉 */
export function mergeProfile(next: ModelProfile): ModelProfile {
  const prev = loadModelConfig().profile;
  const key = next.apiKey.trim();
  const masked = prev ? maskKey(prev.apiKey) : "";
  const apiKey = !key || (masked && key === masked) ? (prev?.apiKey ?? "") : key;
  return { ...next, apiKey };
}
