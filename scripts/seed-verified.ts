/**
 * 写入经 lcsc.com 商品页核验过的料号（2026-12-13 抓取），价格单位 USD。
 * 未核验到的型号不写入，保持 BOM 中「待核对」。
 */
import { saveDb, type LcscBinding, type LcscDb } from "../src/library/lcsc.js";

const V = (
  lcsc: string,
  mpn: string,
  price: number,
  stock: number | undefined,
  footprint?: string,
): LcscBinding => ({
  lcsc,
  mpn,
  price,
  stock,
  footprint,
  verified: true,
  source: "easyeda",
  verifiedAt: "2026-12-13",
});

const parts: Record<string, LcscBinding> = {
  STM32F103C8T6: V("C8734", "STM32F103C8T6", 1.4605, undefined, "LQFP-48(7x7)"),
  "R-0402": V("C11702", "0402WGF1001TCE", 0.001, 11796400, "0402"),
  "R-0603": V("C98220", "RC0603FR-0710KL", 0.0023, 6088000, "0603"),
  "C-0402-100N": V("C1525", "CL05B104KO5NNNC", 0.0021, 5524800, "0402"),
  "C-0603-10U": V("C19702", "CL10A106KP8NNNC", 0.0099, 873500, "0603"),
  "C-0805-22P": V("C1804", "CL21C220JBANNNC", 0.0098, 18250, "0805"),
  "R-0402-220R": V("C25091", "0402WGF2200TCE", 0.002, 226700, "0402"),
  "R-0402-4K7": V("C25900", "0402WGF4701TCE", 0.0012, 3540800, "0402"),
  "R-0402-10K": V("C25744", "0402WGF1002TCE", 0.001, 10241600, "0402"),
  "R-0402-100K": V("C25741", "0402WGF1003TCE", 0.001, 6508200, "0402"),
  "C-0805-33P": V("C309034", "TCC0805COG330J500BT", 0.006, 258690, "0805"),
  "C-0603-1U": V("C15849", "CL10A105KB8NNNC", 0.0088, 3413450, "0603"),
  "L-0603-10U": V("C194437", "MLZ1608N100LT000", 0.0475, 18970, "0603"),
  "D-SOD323": V("C81598", "1N4148W", 0.0124, undefined, "SOD-123"),
  "XTAL-8M": V("C2682774", "X32258MSB4SI", 0.193, 180640, "SMD3225-4P"),
  "AMS1117-3.3": V("C5120765", "AMS1117-3.3V", 0.0494, 245670, "SOT-223"),
  "HDR-1X04": V("C2691448", "PZ254V-11-04P", 0.0248, 704060, "Through Hole,P=2.54mm"),
  "HDR-1X02": V("C492401", "PZ254V-11-02P", 0.0163, 337600, "Through Hole,P=2.54mm"),
  "SW-PUSH": V("C318884", "TS-1187A-B-A-B", 0.0198, 121660, "SMD-4P,5.1x5.1mm"),
  "LED-0805": V("C2295", "KT-0805R", 0.0107, 16400, "0805"),
};

const db: LcscDb = { version: 1, updatedAt: "", parts };
saveDb(db);
console.log(`已写入 ${Object.keys(parts).length} 条核验记录`);
