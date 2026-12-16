import express from "express";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { buildDesign, writeFiles, verifyWithKicad } from "./pipeline.js";
import { modelForBoard } from "./model.js";
import { allParts } from "./library/parts.js";
import { findKicadCli } from "./backends/kicad.js";
import { mergeProfile, publicConfig, saveModelConfig, loadModelConfig, type ModelProfile } from "./agent/config.js";
import { createProvider } from "./agent/index.js";
import { buildIntake, type IntakeAnswer } from "./agent/intake.js";
import { resolveAttachments, saveAttachment, withTextAttachments } from "./agent/attachments.js";
import { buildDesignEpro2 } from "./emit/epro2-design.js";
import { writeEpro2 } from "./emit/epru.js";
import { writeZip } from "./emit/zip.js";
import {
  buildWebManifest,
  projectSlug,
  safeProjectId,
  type ProjectFileEntry,
  type WebProjectManifest,
} from "./web-artifacts.js";

const app = express();
app.use(express.json({ limit: "12mb" }));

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
    const displayName =
      String(
        (result.design as { meta?: { name?: string }; requirements?: { title?: string } })?.meta?.name ??
          (result.design as { requirements?: { title?: string } })?.requirements?.title ??
          "circuit",
      ).trim() || "circuit";
    const slug = projectSlug(displayName);
    const projectDir = join(OUT, slug);
    writeFiles(projectDir, result.files);

    const relOf = (p: string) => relative(projectDir, p).split(sep).join("/");
    const relFiles = new Set(Object.keys(result.files));
    const eproFiles: string[] = [];

    // 顺手产一份立创原生工程；多板时按板各出一份到 <board>/ 下，失败只跳过这一份产物
    let epro2Note = "";
    const boards = result.model.design.boards;
    const targets = boards.length
      ? boards.map((b) => ({ board: b.id, model: modelForBoard(result.model, b.id), dir: join(projectDir, b.id) }))
      : [{ board: "", model: result.model, dir: projectDir }];
    for (const t of targets) {
      try {
        const d = buildDesignEpro2(t.model);
        const title = t.board ? `${slug}-${projectSlug(t.board)}` : slug;
        const epro = writeEpro2(t.dir, { title, pages: d.pages });
        const zipRel = relOf(epro.zipPath);
        eproFiles.push(zipRel);
        relFiles.add(zipRel);
        relFiles.add(relOf(epro.epruPath));
      } catch (e) {
        epro2Note = (e as Error).message.split("\n")[0];
      }
    }

    // KiCad 工程打成一个项目名 zip；包内维持 design.* / harness.kicad_sym 标准名，保证解压即可打开
    let kicadZipRel: string | undefined;
    const kicadEntries = [...relFiles]
      .filter((rel) => {
        const base = rel.split("/").pop() ?? "";
        return /\.(kicad_sch|kicad_pro|kicad_sym)$/.test(base) || base === "sym-lib-table";
      })
      .sort();
    if (kicadEntries.length) {
      kicadZipRel = `${slug}-KiCad工程.zip`;
      writeZip(
        join(projectDir, kicadZipRel),
        kicadEntries.map((rel) => ({ name: rel, path: join(projectDir, rel) })),
      );
      relFiles.add(kicadZipRel);
    }

    let kicad = null;
    if (verify) kicad = await verifyWithKicad(projectDir);

    const entries: ProjectFileEntry[] = [...relFiles].sort().map((rel) => {
      let bytes = 0;
      try {
        bytes = statSync(join(projectDir, rel)).size;
      } catch {
        /* 不存在的资产按 0 字节列在原始文件里，下载时再报 404 */
      }
      return { rel, bytes };
    });
    const builtAt = Date.now();
    const manifest: WebProjectManifest = buildWebManifest({
      slug,
      displayName,
      entries,
      sheets: result.sheets.map((s) => ({
        id: s.id,
        name: s.name,
        title: s.title,
        board: s.board,
      })),
      multiBoard: boards.length > 0,
      eproFiles,
      kicadZipRel,
      builtAt,
    });
    writeFileSync(join(projectDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");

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
      sheets: result.sheets.map((s) => ({ id: s.id, name: s.name, title: s.title, board: s.board })),
      kicad,
      epro2Note,
      files: manifest.artifacts.map((a) => a.url),
      project: manifest.project,
      views: manifest.views,
      groups: manifest.groups,
      artifacts: manifest.artifacts,
      design: result.design,
    });
  } catch (e) {
    res.status(400).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

/* ---------------- 项目文件下载（项目名前缀 + 中文文件名） ---------------- */

app.get("/api/projects/:id/manifest", (req, res) => {
  const id = req.params.id;
  if (!safeProjectId(id)) return res.status(400).json({ ok: false, error: "非法项目 ID" });
  const projectDir = resolve(OUT, id);
  if (projectDir !== OUT && !projectDir.startsWith(OUT + sep)) {
    return res.status(400).json({ ok: false, error: "非法项目路径" });
  }
  const manifestPath = join(projectDir, "manifest.json");
  if (!existsSync(manifestPath)) return res.status(404).json({ ok: false, error: "项目清单不存在" });
  try {
    res.json({ ok: true, ...(JSON.parse(readFileSync(manifestPath, "utf8")) as WebProjectManifest) });
  } catch (e) {
    res.status(500).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

app.get("/api/projects/:id/artifacts/:key/download", (req, res) => {
  const id = req.params.id;
  if (!safeProjectId(id)) return res.status(400).json({ ok: false, error: "非法项目 ID" });
  const projectDir = resolve(OUT, id);
  if (projectDir === OUT || !projectDir.startsWith(OUT + sep)) {
    return res.status(400).json({ ok: false, error: "非法项目路径" });
  }
  const manifestPath = join(projectDir, "manifest.json");
  if (!existsSync(manifestPath)) return res.status(404).json({ ok: false, error: "项目清单不存在" });
  let manifest: WebProjectManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as WebProjectManifest;
  } catch (e) {
    return res.status(500).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
  const art = manifest.artifacts.find((a) => a.id === req.params.key);
  if (!art) return res.status(404).json({ ok: false, error: "交付文件不存在" });
  const filePath = resolve(projectDir, art.relPath);
  if (filePath === projectDir || !filePath.startsWith(projectDir + sep)) {
    return res.status(403).json({ ok: false, error: "非法文件路径" });
  }
  if (!existsSync(filePath)) return res.status(404).json({ ok: false, error: "文件已不存在，请重新生成" });
  res.download(filePath, art.filename, (err) => {
    if (err && !res.headersSent) res.status(500).json({ ok: false, error: "下载失败" });
  });
});

/* ---------------- 模型配置 ---------------- */

app.get("/api/models", (_req, res) => {
  res.json({ ok: true, ...publicConfig() });
});

app.post("/api/models", (req, res) => {
  try {
    const incoming = req.body?.profile as ModelProfile | undefined;
    if (!incoming) throw new Error("缺少 profile");
    const profile = mergeProfile({
      kind: incoming.kind,
      preset: String(incoming.preset ?? "custom"),
      baseURL: String(incoming.baseURL ?? "").trim(),
      model: String(incoming.model ?? "").trim(),
      apiKey: String(incoming.apiKey ?? ""),
      thinking: incoming.thinking ?? "off",
      reasoning: Boolean(incoming.reasoning),
    });
    if (!profile.baseURL) throw new Error("BaseURL 不能为空");
    if (!profile.model) throw new Error("模型名不能为空");
    saveModelConfig({ ...loadModelConfig(), profile });
    res.json({ ok: true, ...publicConfig() });
  } catch (e) {
    res.status(400).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

app.post("/api/models/test", async (req, res) => {
  const started = Date.now();
  try {
    const incoming = req.body?.profile as ModelProfile | undefined;
    const profile = incoming ? mergeProfile(incoming) : loadModelConfig().profile;
    const provider = createProvider(profile);
    if (!provider) throw new Error("密钥为空，无法测试");
    const reply = await provider.chat([{ role: "user", content: "只回复两个字：正常" }]);
    res.json({ ok: true, ms: Date.now() - started, model: `${provider.name}:${provider.model}`, reply: reply.slice(0, 40) });
  } catch (e) {
    res.json({ ok: false, ms: Date.now() - started, error: e instanceof Error ? e.message : String(e) });
  }
});

/* ---------------- 附件上传 ---------------- */

app.post("/api/upload", (req, res) => {
  try {
    const name = String(req.body?.name ?? "").trim();
    const mime = String(req.body?.mime ?? "");
    const data = String(req.body?.data ?? "");
    if (!name) throw new Error("缺少文件名");
    if (!data) throw new Error("附件内容为空");
    const att = saveAttachment(name, mime, data);
    res.json({
      ok: true,
      attachment: {
        id: att.id,
        name: att.name,
        mime: att.mime,
        kind: att.kind,
        bytes: att.bytes,
        note: att.note,
        preview: att.kind === "text" ? att.text?.slice(0, 300) : undefined,
      },
    });
  } catch (e) {
    res.status(400).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

/* ---------------- 需求澄清 ---------------- */

app.post("/api/intake", async (req, res) => {
  try {
    const prompt = String(req.body?.prompt ?? "").trim();
    if (!prompt) throw new Error("需求描述不能为空");
    const ids = Array.isArray(req.body?.attachments) ? req.body.attachments.map(String) : [];
    const { images, notes } = resolveAttachments(ids);
    const history = Array.isArray(req.body?.history) ? (req.body.history as IntakeAnswer[]) : [];
    const result = await buildIntake(prompt, { history, round: req.body?.round, images });
    res.json({ ok: true, ...result, attachmentNotes: notes });
  } catch (e) {
    res.status(400).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

/* ---------------- 需求 → 设计（SSE 逐轮推送） ---------------- */

app.post("/api/generate", async (req, res) => {
  const rawPrompt = String(req.body?.prompt ?? "").trim();
  const rounds = Number(req.body?.rounds ?? 4);
  // 追问的答案拼成结构化约束，再交给生成器
  const answers = Array.isArray(req.body?.answers) ? (req.body.answers as Array<{ question?: string; answer?: string }>) : [];
  const extra = answers
    .filter((a) => String(a.answer ?? "").trim())
    .map((a) => `- ${String(a.question ?? "").trim()}：${String(a.answer).trim()}`)
    .join("\n");
  const withAnswers = extra ? `${rawPrompt}\n\n补充信息（来自需求追问，必须遵守）：\n${extra}` : rawPrompt;

  // 附件：文本类拼进提示词，图片走多模态
  const ids = Array.isArray(req.body?.attachments) ? (req.body.attachments as unknown[]).map(String) : [];
  const resolved = resolveAttachments(ids);
  const prompt = withTextAttachments(withAnswers, resolved.texts);

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  // 浏览器断开就别再烧上游调用了：SSE 的 close 事件是唯一可靠信号
  const ctrl = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) ctrl.abort();
  });

  try {
    if (!prompt) throw new Error("需求描述不能为空");
    const { generateConverged } = await import("./agent/index.js");
    const g = await generateConverged(prompt, {
      maxRounds: rounds,
      images: resolved.images,
      signal: ctrl.signal,
      onRound: (r) => {
        send("round", {
          round: r.round,
          repaired: r.repaired,
          errors: r.errors.map((e) => ({ code: e.code, title: e.title, detail: e.detail })),
        });
      },
    });
    send("done", {
      ok: g.ok,
      model: g.model,
      rounds: g.rounds,
      design: g.design,
      candidates: g.candidates,
      stats: g.stats,
      elapsedMs: g.elapsedMs,
      sessionDir: g.sessionDir,
      patches: g.patches ?? 0,
      mode: g.mode ?? "full",
    });
  } catch (e) {
    send("error", { error: e instanceof Error ? e.message : String(e) });
  }
  res.end();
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
// 默认只监听本机回环：这个服务能改设计、能读本地文件、还没有鉴权，
// 绑 0.0.0.0 等于把编辑器和 API Key 一起暴露到局域网。
// 确实要从别的机器访问时，显式设 HOST=0.0.0.0 并自己承担风险。
const host = process.env.HOST ?? "127.0.0.1";
app.listen(port, host, () => {
  const where = host === "127.0.0.1" || host === "localhost" ? `http://localhost:${port}` : `http://${host}:${port}`;
  console.log(`circuit-harness server → ${where}`);
  if (host !== "127.0.0.1" && host !== "localhost") {
    console.log(`警告：监听在 ${host}，本服务没有鉴权，同网段的人可以直接调用接口。`);
  }
  if (!findKicadCli()) console.log("提示：未检测到 kicad-cli，官方 ERC 校验暂不可用");
});
