const urls = [
  "https://easyeda.com/api/eda/product/list?keyword=STM32F103C8T6&currPage=1&pageSize=3",
  "https://wmsc.lcsc.com/wmsc/search/global?keyword=STM32F103C8T6&currentPage=1&pageSize=3",
  "https://easyeda.com/api/products/C8734/components",
];

for (const u of urls) {
  try {
    const r = await fetch(u, { headers: { accept: "application/json", "user-agent": "Mozilla/5.0" } });
    const t = await r.text();
    console.log(`\n=== ${u}\nstatus=${r.status} len=${t.length}\n${t.slice(0, 400)}`);
  } catch (e) {
    console.log(`\n=== ${u}\nERR ${e instanceof Error ? e.message : e}`);
  }
}
