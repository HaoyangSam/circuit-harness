import express from "express";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildDesign, writeFiles, verifyWithKicad } from "./pipeline.js";
import { allParts } from "./library/parts.js";
import { findKicadCli } from "./backends/kicad.js";
import { readFileSync } from "node:fs";

const app = express();
app.use(express.json({ limit: "4mb" }));

const OUT = resolve("out", "preview");
const WEB = resolve("web");

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    kicad: findKicadCli(),
    node: process.version,
    parts: allParts().length,
  });
});

app.get("/api/example", (_req, res) => {
  const p = resolve("examples", "stm32-min.json");
  res.json(JSON.parse(readFileSync(p, "utf8")));
});

app.get("/api/parts", (req, res) => {
  const q = String(req.query.q ?? "").toLowerCase();
  res.json(
    allParts().filter(
      (p) => !q || p.id.toLowerCase().includes(q) || p.mpn.toLowerCase().includes(q),
    ),
  );
});

app.post("/api/build", async (req, res) => {
  try {
    const spec = req.body?.spec ?? req.body;
    const verify = Boolean(req.body?.verify);
    const result = buildDesign(spec, { repair: req.body?.repair !== false });
    writeFiles(OUT, result.files);

    let kicad = null;
    if (verify) kicad = await verifyWithKicad(OUT);

    res.json({
      ok: true,
      summary: {
        components: result.model.components.length,
        nets: result.model.nets.length,
        errors: result.issuesAfter.filter((i) => i.severity === "error").length,
        warnings: result.issuesAfter.filter((i) => i.severity === "warning").length,
        repairs: result.repairs.length,
      },
      issues: result.issuesAfter,
      repairs: result.repairs,
      kicad,
      files: Object.keys(result.files).map((name) => `/files/${name}`),
      design: result.design,
    });
  } catch (e) {
    res.status(400).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

app.post("/api/generate", async (req, res) => {
  try {
    const { generateDesign } = await import("./agent/index.js");
    const g = await generateDesign(String(req.body?.prompt ?? ""));
    res.json({ ok: true, design: g.design, model: g.model, attempts: g.attempts });
  } catch (e) {
    res.status(400).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

app.use("/files", express.static(OUT, { maxAge: 0 }));
if (existsSync(WEB)) app.use("/", express.static(WEB));
else
  app.get("/", (_req, res) => {
    res
      .type("text/html")
      .send(
        `<pre style="font:14px/1.6 ui-monospace;padding:24px">circuit-harness API 已启动。
POST /api/build  生成产物
GET  /api/example

前端目录缺失：请确认 web/index.html 存在</pre>`,
      );
  });

const port = Number(process.env.PORT ?? 5178);
app.listen(port, () => {
  console.log(`circuit-harness server → http://localhost:${port}`);
  if (!findKicadCli()) console.log("提示：未检测到 kicad-cli，官方 ERC 校验暂不可用");
});
