import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

/**
 * 立创料号绑定表。
 * 这是唯一允许出现 C 号的地方 —— 库里的料号一律留空，
 * 只有「人工填写」或「联网核验过」的条目才会标成 verified。
 */
export interface LcscBinding {
  /** 立创商城编号，如 C8734 */
  lcsc: string;
  /** 立创商品名 / 型号，用于交叉核对 */
  mpn?: string;
  /** 立创封装名 */
  footprint?: string;
  /** 厂家名（联网查询所得，如 Samsung Electro-Mechanics） */
  manufacturer?: string;
  stock?: number;
  price?: number;
  verified: boolean;
  source: "manual" | "easyeda";
  verifiedAt?: string;
}

export interface LcscDb {
  version: number;
  updatedAt: string;
  parts: Record<string, LcscBinding>;
}

const DB_PATH = () => resolve("data", "lcsc.json");

let cache: LcscDb | null = null;

export function loadDb(): LcscDb {
  if (cache) return cache;
  const p = DB_PATH();
  if (!existsSync(p)) {
    cache = { version: 1, updatedAt: "", parts: {} };
    return cache;
  }
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<LcscDb>;
    cache = {
      version: raw.version ?? 1,
      updatedAt: raw.updatedAt ?? "",
      parts: raw.parts ?? {},
    };
  } catch {
    cache = { version: 1, updatedAt: "", parts: {} };
  }
  return cache;
}

export function saveDb(db: LcscDb): void {
  db.updatedAt = new Date().toISOString();
  const p = DB_PATH();
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(db, null, 2) + "\n", "utf8");
  cache = db;
}

export function getBinding(partId: string): LcscBinding | undefined {
  return loadDb().parts[partId];
}

export function setBinding(partId: string, b: LcscBinding): void {
  const db = loadDb();
  db.parts[partId] = b;
  saveDb(db);
}

/** 立创编号基本格式校验，拦住手滑和幻觉 */
export function isValidCnum(s: string): boolean {
  return /^C\d{3,}$/i.test(s.trim());
}

export interface BindingStatus {
  partId: string;
  mpn: string;
  lcsc: string | null;
  verified: boolean;
  stock?: number;
  price?: number;
}

export function currentBindings(partIds: { id: string; mpn: string }[]): BindingStatus[] {
  return partIds.map((p) => {
    const b = getBinding(p.id);
    return {
      partId: p.id,
      mpn: p.mpn,
      lcsc: b && isValidCnum(b.lcsc) ? b.lcsc : null,
      verified: Boolean(b?.verified && b && isValidCnum(b.lcsc)),
      stock: b?.stock,
      price: b?.price,
    };
  });
}

/**
 * 联网查询（仅在显式 --online 时调用）。
 * 走 EasyEDA 公开商品检索接口，返回第一条匹配项。
 */
export async function onlineLookup(mpn: string): Promise<LcscBinding | null> {
  const url = `https://easyeda.com/api/eda/product/list?keyword=${encodeURIComponent(mpn)}&currPage=1&pageSize=5`;
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`查询失败 HTTP ${res.status}`);
  const json = (await res.json()) as {
    result?: { productList?: Array<{ productModel?: string; productCode?: string; stockNumber?: number; productPrice?: number }> };
  };
  const list = json.result?.productList ?? [];
  const hit = list.find((x) => (x.productModel ?? "").toUpperCase() === mpn.toUpperCase()) ?? list[0];
  if (!hit?.productCode) return null;
  return {
    lcsc: hit.productCode,
    mpn: hit.productModel,
    stock: hit.stockNumber,
    price: hit.productPrice,
    verified: true,
    source: "easyeda",
    verifiedAt: new Date().toISOString(),
  };
}
