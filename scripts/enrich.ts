/**
 * 联网核验料号：逐个器件查 EasyEDA 公开商品接口，只写入真实命中的结果。
 * 用法：npx tsx scripts/enrich.ts
 */
import { allParts } from "../src/library/parts.js";
import { onlineLookup, saveDb, type LcscDb } from "../src/library/lcsc.js";

const db: LcscDb = { version: 1, updatedAt: "", parts: {} };
let hit = 0;
let miss = 0;

for (const p of allParts()) {
  try {
    const b = await onlineLookup(p.mpn);
    if (b) {
      db.parts[p.id] = b;
      hit++;
      console.log(
        `✓ ${p.id.padEnd(18)} ${b.lcsc.padEnd(10)} ${(b.mpn ?? "").padEnd(24)} ¥${b.price ?? "?"}  库存 ${b.stock ?? "?"}`,
      );
    } else {
      miss++;
      console.log(`· ${p.id.padEnd(18)} 未命中（${p.mpn}）`);
    }
  } catch (e) {
    miss++;
    console.log(`✗ ${p.id.padEnd(18)} 查询失败：${e instanceof Error ? e.message : e}`);
  }
  await new Promise((r) => setTimeout(r, 500));
}

saveDb(db);
console.log(`\n完成：命中 ${hit}，未命中 ${miss}，已写入 data/lcsc.json`);
