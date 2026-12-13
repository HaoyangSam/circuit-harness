import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import type { ImagePart } from "./index.js";

/**
 * 附件：用户把作业照片、实验讲义、引脚表丢进来，让模型先看懂再设计。
 * 图片保留 base64 直接进多模态；文本类抽成纯文本拼进提示词；
 * PDF/Word 这类二进制文档没有解析器，诚实告知，让用户截图或粘贴文字。
 *
 * 只放内存，进程重启即失效；也避免在 data/ 里堆用户文件。
 */

export type AttachmentKind = "image" | "text" | "other";

export interface Attachment {
  id: string;
  name: string;
  mime: string;
  kind: AttachmentKind;
  bytes: number;
  /** 文本类抽取的内容 */
  text?: string;
  /** 图片 base64（不含 data: 前缀） */
  data?: string;
  note?: string;
}

const store = new Map<string, Attachment>();

const MAX_BYTES = 6 * 1024 * 1024;
const MAX_TEXT = 20_000;
const TEXT_EXT = new Set([
  ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".yaml", ".yml",
  ".log", ".ini", ".cfg", ".c", ".h", ".cpp", ".ino", ".py", ".xml", ".html",
]);
const IMAGE_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

/** 只支持这几种图片格式，别的浏览器多半也传不上去 */
const IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function guessMime(name: string, mime: string): string {
  if (mime && mime !== "application/octet-stream") return mime;
  const ext = extname(name).toLowerCase();
  return IMAGE_EXT[ext] ?? "";
}

export function saveAttachment(name: string, rawMime: string, base64: string): Attachment {
  const cleanName = String(name || "未命名").slice(0, 120);
  const buf = Buffer.from(base64, "base64");
  if (!buf.length) throw new Error("附件内容为空");
  if (buf.length > MAX_BYTES) throw new Error(`附件太大（${(buf.length / 1048576).toFixed(1)}MB），请压到 6MB 以内`);

  const mime = guessMime(cleanName, String(rawMime || ""));
  const ext = extname(cleanName).toLowerCase();
  const att: Attachment = {
    id: randomUUID(),
    name: cleanName,
    mime,
    bytes: buf.length,
    kind: "other",
  };

  if (IMAGE_MIME.has(mime) || (ext in IMAGE_EXT && !mime)) {
    att.kind = "image";
    att.mime = IMAGE_MIME.has(mime) ? mime : IMAGE_EXT[ext];
    att.data = buf.toString("base64");
  } else if (mime.startsWith("text/") || TEXT_EXT.has(ext)) {
    att.kind = "text";
    const text = buf.toString("utf8").replace(/\u0000/g, "").trim();
    att.text = text.slice(0, MAX_TEXT);
    if (text.length > MAX_TEXT) att.note = "内容较长，只读取了前 2 万字符";
  } else {
    att.note = "暂不能直接解析 PDF/Word，请截图关键页或把文字粘贴进来";
  }

  store.set(att.id, att);
  // 会话级缓存，最多留 50 份
  if (store.size > 50) {
    const oldest = store.keys().next().value;
    if (oldest) store.delete(oldest);
  }
  return att;
}

export function getAttachment(id: string): Attachment | undefined {
  return store.get(id);
}

export interface ResolvedAttachments {
  images: ImagePart[];
  texts: Array<{ name: string; text: string; truncated?: boolean }>;
  notes: string[];
  missing: string[];
}

export function resolveAttachments(ids: string[]): ResolvedAttachments {
  const out: ResolvedAttachments = { images: [], texts: [], notes: [], missing: [] };
  for (const id of ids.slice(0, 6)) {
    const att = getAttachment(id);
    if (!att) {
      out.missing.push(id);
      continue;
    }
    if (att.kind === "image" && att.data) {
      out.images.push({ type: "image", mime: att.mime, data: att.data });
    } else if (att.kind === "text" && att.text) {
      out.texts.push({ name: att.name, text: att.text, truncated: Boolean(att.note) });
    } else {
      out.notes.push(`${att.name}：${att.note ?? "无法读取"}`);
    }
  }
  return out;
}

/** 把文本附件和提示词拼在一起；图片走多模态，不拼进文本 */
export function withTextAttachments(prompt: string, texts: ResolvedAttachments["texts"]): string {
  if (!texts.length) return prompt;
  const blocks = texts.map((t) => `【附件：${t.name}】\n${t.text}`);
  return `${prompt}\n\n用户上传的资料（请先理解，必要时从中提取引脚/参数/要求）：\n\n${blocks.join("\n\n")}`;
}
