"use strict";

const $ = (id) => document.getElementById(id);

const state = {
  presets: [],
  running: false,
  abort: null,
  currentBubble: null,
  runInfo: null,
  manifest: null,
  design: null,
  sheets: [],
  activeSheet: 0,
  currentView: "schematic",
  attachList: [],
};

/* ---------------- DOM 小工具 ---------------- */

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k === "dataset") Object.assign(el.dataset, v);
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, String(v));
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

function setText(el, text) {
  if (el) el.textContent = text == null ? "" : String(text);
}

function scrollMsgs() {
  const box = $("msgs");
  requestAnimationFrame(() => {
    box.scrollTop = box.scrollHeight;
  });
}

let toastTimer = 0;
function toast(text, cls) {
  const el = $("toast");
  el.textContent = text;
  el.className = "toast show" + (cls ? " " + cls : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = "toast" + (cls ? " " + cls : "");
  }, 2600);
}

function formatMs(ms) {
  if (ms == null || !Number.isFinite(ms)) return "–";
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function formatInt(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return "–";
  return num.toLocaleString("zh-CN");
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function formatTokens(n) {
  const num = Number(n) || 0;
  if (num >= 10000) return `${(num / 1000).toFixed(1)}k`;
  return String(num);
}

function isAbortError(e, signal) {
  return Boolean(signal && signal.aborted) || (e && e.name === "AbortError");
}

function abortError() {
  try {
    return new DOMException("Aborted", "AbortError");
  } catch {
    const e = new Error("Aborted");
    e.name = "AbortError";
    return e;
  }
}

/* ---------------- 缩放预览 ---------------- */

class ZoomView {
  constructor(stage, img, empty, labelSelector) {
    this.stage = stage;
    this.img = img;
    this.empty = empty;
    this.emptyTemplate = empty.cloneNode(true);
    this.label = stage.querySelector(labelSelector || '.zoombar button[data-z="fit"]');
    this.scale = 1;
    this.tx = 0;
    this.ty = 0;
    this.src = "";
    this.fittedSrc = "";
    this.dragging = false;
    this.lastX = 0;
    this.lastY = 0;

    img.addEventListener("load", () => {
      img.style.display = "block";
      empty.style.display = "none";
      this.fittedSrc = "";
      if (this.visible()) this.fit();
    });
    img.addEventListener("error", () => {
      img.style.display = "none";
      empty.style.display = "flex";
      setText(empty, "预览加载失败，请检查输出文件或重新生成");
    });

    stage.addEventListener(
      "wheel",
      (e) => {
        if (!this.hasImage() || !this.visible()) return;
        e.preventDefault();
        const rect = stage.getBoundingClientRect();
        this.zoomBy(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX - rect.left, e.clientY - rect.top);
      },
      { passive: false },
    );

    stage.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || e.target.closest(".zoombar") || !this.hasImage()) return;
      this.dragging = true;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      stage.classList.add("dragging");
      e.preventDefault();
    });
    window.addEventListener("mousemove", (e) => {
      if (!this.dragging) return;
      this.tx += e.clientX - this.lastX;
      this.ty += e.clientY - this.lastY;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.fittedSrc = "";
      this.apply();
    });
    window.addEventListener("mouseup", () => {
      if (!this.dragging) return;
      this.dragging = false;
      stage.classList.remove("dragging");
    });

    stage.querySelectorAll(".zoombar button").forEach((b) => {
      b.addEventListener("click", () => {
        const z = b.dataset.z;
        if (z === "in") this.zoomBy(1.2);
        else if (z === "out") this.zoomBy(1 / 1.2);
        else this.fit();
      });
    });

    window.addEventListener("resize", () => {
      if (this.visible() && this.img.style.display === "block" && this.fittedSrc === this.src) this.fit();
    });
  }

  restoreEmpty() {
    const clone = this.emptyTemplate.cloneNode(true);
    this.empty.replaceChildren(...clone.childNodes);
    this.empty.style.display = "flex";
    this.empty.style.removeProperty("color");
  }

  setSrc(url) {
    if (!url) {
      this.clear();
      return;
    }
    if (this.src === url && this.img.style.display === "block") return;
    this.src = url;
    this.fittedSrc = "";
    this.img.style.display = "none";
    this.img.src = url;
    this.restoreEmpty();
    this.empty.style.display = "flex";
  }

  clear() {
    this.src = "";
    this.fittedSrc = "";
    this.img.removeAttribute("src");
    this.img.style.display = "none";
    this.restoreEmpty();
  }

  visible() {
    return this.stage.offsetParent !== null && this.stage.clientWidth > 0 && this.stage.clientHeight > 0;
  }

  hasImage() {
    return this.img.style.display === "block" && this.img.naturalWidth > 0 && this.img.naturalHeight > 0;
  }

  fit() {
    if (!this.hasImage()) return;
    const sw = this.stage.clientWidth;
    const sh = this.stage.clientHeight;
    const nw = this.img.naturalWidth;
    const nh = this.img.naturalHeight;
    const pad = 36;
    let s = Math.min((sw - pad) / nw, (sh - pad) / nh);
    if (!Number.isFinite(s) || s <= 0) s = 1;
    s = Math.max(0.05, Math.min(s, 1.5));
    this.scale = s;
    this.tx = (sw - nw * s) / 2;
    this.ty = (sh - nh * s) / 2;
    this.fittedSrc = this.src;
    this.apply();
  }

  fitIfNeeded() {
    if (!this.visible() || !this.hasImage()) return;
    if (this.fittedSrc !== this.src) this.fit();
  }

  zoomBy(factor, cx, cy) {
    if (!this.hasImage()) return;
    const next = Math.max(0.05, Math.min(6, this.scale * factor));
    if (next === this.scale) return;
    const px = cx == null ? this.stage.clientWidth / 2 : cx;
    const py = cy == null ? this.stage.clientHeight / 2 : cy;
    const ix = (px - this.tx) / this.scale;
    const iy = (py - this.ty) / this.scale;
    this.scale = next;
    this.tx = px - ix * next;
    this.ty = py - iy * next;
    this.fittedSrc = "";
    this.apply();
  }

  apply() {
    this.img.style.transform = `translate(${this.tx}px, ${this.ty}px) scale(${this.scale})`;
    if (this.label) this.label.textContent = `${Math.round(this.scale * 100)}%`;
  }
}

const schematicZoom = new ZoomView($("stage"), $("canvas"), $("empty"));
const blockZoom = new ZoomView($("blockStage"), $("blockCanvas"), $("blockEmpty"));

/* ---------------- 模型配置 ---------------- */

function fillModelForm(p) {
  $("mBase").value = p.baseURL || "";
  $("mModel").value = p.model || "";
  $("mThink").value = p.thinking || "off";
  $("mReason").checked = Boolean(p.reasoning);
  $("mKey").value = "";
  $("mKey").placeholder = p.hasKey ? `已保存 ${p.apiKey}，留空则沿用` : "粘贴密钥";
}

function profileFromForm() {
  const id = $("mPreset").value;
  return {
    preset: id,
    kind: state.presets.find((p) => p.id === id)?.kind || "openai",
    baseURL: $("mBase").value.trim(),
    model: $("mModel").value.trim(),
    thinking: $("mThink").value,
    reasoning: $("mReason").checked,
    apiKey: $("mKey").value.trim(),
  };
}

function modelMsg(text, cls) {
  const el = $("mMsg");
  el.className = "hint-line" + (cls ? " " + cls : "");
  el.textContent = text;
}

function setModelChip(p) {
  if (!p) {
    setChip("chipModel", "模型", "未配置", "warn");
    return;
  }
  const think = p.thinking && p.thinking !== "off" ? ` · 思考:${p.thinking}` : "";
  setChip("chipModel", "模型", `${p.model}${think}`, p.hasKey ? "ok" : "warn");
}

async function loadModels() {
  try {
    const res = await fetch("/api/models");
    const d = await res.json();
    if (!res.ok || !d.ok) throw new Error(d.error || "加载模型配置失败");
    state.presets = d.presets || [];
    const sel = $("mPreset");
    sel.replaceChildren(
      ...state.presets.map((p) => h("option", { value: p.id, text: p.label })),
      h("option", { value: "custom", text: "自定义" }),
    );
    if (d.profile) {
      sel.value = d.profile.preset || "custom";
      fillModelForm(d.profile);
      setModelChip(d.profile);
    } else {
      const first = state.presets[0];
      if (first) {
        sel.value = first.id;
        $("mBase").value = first.baseURL;
        $("mModel").value = first.model;
        $("mReason").checked = Boolean(first.reasoning);
      }
      setModelChip(null);
    }
  } catch (e) {
    setChip("chipModel", "模型", "配置加载失败", "err");
  }
}

function applyPreset(id) {
  const p = state.presets.find((x) => x.id === id);
  if (!p) return;
  $("mBase").value = p.baseURL;
  $("mModel").value = p.model;
  $("mReason").checked = Boolean(p.reasoning);
  modelMsg(p.note || "已填入预设，按需改模型名与密钥");
}

async function saveModel() {
  modelMsg("保存中…");
  try {
    const res = await fetch("/api/models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profile: profileFromForm() }),
    });
    const d = await res.json();
    if (!d.ok) throw new Error(d.error || "保存失败");
    fillModelForm(d.profile);
    setModelChip(d.profile);
    modelMsg("已保存到本机 data/models.json", "ok");
  } catch (e) {
    modelMsg("保存失败：" + e.message, "err");
  }
}

async function testModel() {
  modelMsg("正在请求模型…");
  try {
    const res = await fetch("/api/models/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profile: profileFromForm() }),
    });
    const d = await res.json();
    if (!d.ok) throw new Error(d.error || "测试失败");
    modelMsg(`连通：${d.model}，${d.ms}ms，返回「${d.reply}」`, "ok");
  } catch (e) {
    modelMsg("测试失败：" + e.message, "err");
  }
}

/* ---------------- 顶栏 / 状态 ---------------- */

function setChip(id, label, value, cls) {
  const el = $(id);
  el.className = "pill" + (cls ? " " + cls : "");
  el.replaceChildren(h("span", { text: label }), h("b", { text: String(value) }));
}

/* ---------------- 附件 ---------------- */

function renderAttachBar() {
  const bar = $("attachBar");
  bar.replaceChildren(
    ...state.attachList.map((a) => {
      const chip = h(
        "span",
        { class: "att" + (a.state === "uploading" ? " uploading" : "") + (a.state === "bad" ? " bad" : ""), title: a.note || a.name },
        h("span", { class: "kind", text: a.kind === "image" ? "图片" : "文本" }),
        h("span", { class: "nm", text: a.name }),
        h("button", {
          type: "button",
          class: "rm",
          "aria-label": "移除附件",
          text: "×",
          onclick: () => {
            state.attachList = state.attachList.filter((x) => x.key !== a.key);
            renderAttachBar();
          },
        }),
      );
      return chip;
    }),
  );
}

function uploadFile(file) {
  const item = {
    key: Math.random().toString(36).slice(2),
    name: file.name,
    kind: file.type.startsWith("image/") ? "image" : "text",
    state: "uploading",
  };
  state.attachList.push(item);
  renderAttachBar();

  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onerror = () => {
      item.state = "bad";
      item.note = "读取文件失败";
      renderAttachBar();
      resolve();
    };
    reader.onload = async () => {
      const dataUrl = String(reader.result || "");
      const data = dataUrl.split(",")[1] || "";
      try {
        const res = await fetch("/api/upload", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: file.name, mime: file.type, data }),
        });
        const d = await res.json();
        if (!res.ok || !d.ok) throw new Error(d.error || "上传失败");
        Object.assign(item, d.attachment, { key: item.key, state: "ok" });
        if (item.note) setText($("composerHint"), `${item.name}：${item.note}`);
      } catch (e) {
        item.state = "bad";
        item.note = e.message;
        setText($("composerHint"), "附件失败：" + e.message);
      }
      renderAttachBar();
      resolve();
    };
    reader.readAsDataURL(file);
  });
}

/* ---------------- 对话渲染 ---------------- */

function hideWelcome() {
  const w = $("welcome");
  if (w) w.remove();
}

function addUser(text, atts) {
  hideWelcome();
  const bubble = h("div", { class: "bubble", text });
  if (atts && atts.length) {
    bubble.append(
      h(
        "div",
        { class: "user-atts" },
        atts.map((a) => h("span", { class: "user-att", text: `${a.kind === "image" ? "图片" : "文档"} · ${a.name}` })),
      ),
    );
  }
  const el = h("div", { class: "msg user" }, bubble);
  $("msgs").append(el);
  scrollMsgs();
}

function addRun(rounds, label) {
  hideWelcome();
  const el = h(
    "div",
    { class: "msg bot" },
    h("div", { class: "bot-mark", text: "CH" }),
    h(
      "div",
      { class: "run-card" },
      h(
        "div",
        { class: "run-head" },
        h("span", { class: "dot pulse" }),
        h("span", { class: "state", text: label || "生成中…" }),
        h("span", { class: "run-meta", text: `最多 ${rounds} 轮` }),
      ),
      h("ol", { class: "rounds" }),
      h("div", { class: "run-body" }),
    ),
  );
  $("msgs").append(el);
  scrollMsgs();
  return el.querySelector(".run-card");
}

function resetBubble(bubble, label, meta) {
  bubble.querySelector(".dot").className = "dot pulse";
  bubble.querySelector(".state").textContent = label;
  bubble.querySelector(".run-meta").textContent = meta || "";
  bubble.querySelector(".rounds").replaceChildren();
  bubble.querySelector(".run-body").replaceChildren();
}

function runRound(bubble, d) {
  const ol = bubble.querySelector(".rounds");
  const li = h("li");
  if (!d.errors || !d.errors.length) {
    li.className = "good";
    li.textContent = `第 ${d.round} 轮：0 error` + (d.repaired ? `，自动修复 ${d.repaired} 处` : "");
  } else {
    li.className = "bad";
    li.append(`第 ${d.round} 轮：${d.errors.length} 个 error，回灌模型`);
    const detail = h("div", { class: "round-errors" });
    d.errors.slice(0, 3).forEach((e) => {
      detail.append(h("div", {}, h("code", { text: e.code || "ERR" }), e.title || ""));
    });
    li.append(detail);
  }
  ol.append(li);
  bubble.querySelector(".run-meta").textContent = `第 ${d.round} 轮自检`;
  scrollMsgs();
}

function finishRun(bubble, ok, rounds, model) {
  const dot = bubble.querySelector(".dot");
  dot.className = "dot " + (ok ? "ok" : "err");
  bubble.querySelector(".state").textContent = ok ? "已收敛" : "未收敛";
  bubble.querySelector(".run-meta").textContent = `${model || "模型"} · ${rounds} 轮`;
}

function markStopped(bubble) {
  if (!bubble) return;
  bubble.querySelector(".dot").className = "dot";
  bubble.querySelector(".state").textContent = "已停止";
  bubble.querySelector(".run-meta").textContent = "本次任务已取消";
  const body = bubble.querySelector(".run-body");
  body.replaceChildren(
    h("div", { class: "warn-note" }, "已停止本次生成。已经返回或落盘的会话内容会保留，可修改需求后重新发送。"),
  );
  scrollMsgs();
}

function failRun(bubble, message) {
  if (!bubble) return;
  bubble.querySelector(".dot").className = "dot err";
  bubble.querySelector(".state").textContent = "失败";
  const body = bubble.querySelector(".run-body");
  body.replaceChildren(
    h(
      "div",
      { class: "issue error" },
      h("div", { class: "t" }, h("span", { class: "code", text: "ERROR" }), h("span", { text: "请求失败" })),
      h("div", { class: "d", text: message || "未知错误" }),
    ),
  );
  scrollMsgs();
}

function statCard(label, value, cls) {
  return h("div", { class: "stat-card" + (cls ? " " + cls : "") }, h("span", { text: label }), h("b", { text: String(value) }));
}

function issueCard(i) {
  return h(
    "div",
    { class: "issue" + (i.severity === "error" ? " error" : "") },
    h("div", { class: "t" }, h("span", { class: "code", text: i.code || "ISSUE" }), h("span", { text: i.title || "" })),
    i.detail ? h("div", { class: "d", text: i.detail }) : null,
    i.hint ? h("div", { class: "h", text: "建议：" + i.hint }) : null,
  );
}

function renderBuildResult(bubble, data, runInfo) {
  const body = bubble.querySelector(".run-body");
  body.replaceChildren();
  const s = data.summary;
  const primaryCount = (data.artifacts || []).filter((a) => a.primary).length;

  body.append(
    h(
      "div",
      { class: "summary-grid" },
      statCard("器件", s.components),
      statCard("网络", s.nets),
      statCard("错误", s.errors, s.errors ? "err" : "ok"),
      statCard("警告", s.warnings, s.warnings ? "warn" : ""),
    ),
  );

  const perf = [];
  if (runInfo) {
    if (runInfo.model) perf.push(runInfo.model);
    if (runInfo.rounds != null) perf.push(`${runInfo.rounds} 轮`);
    if (runInfo.elapsedMs != null) perf.push(`用时 ${formatMs(runInfo.elapsedMs)}`);
    if (runInfo.stats) {
      perf.push(`Token 入 ${formatTokens(runInfo.stats.inputTokens)} / 出 ${formatTokens(runInfo.stats.outputTokens)}`);
    }
    if (runInfo.patches) perf.push(`补丁 ${runInfo.patches} 处`);
    if (runInfo.mode === "patch") perf.push("增量补丁");
  }
  if (s.repairs) perf.push(`自动修复 ${s.repairs} 处`);
  if (perf.length) {
    body.append(h("div", { class: "perf-line" }, perf.map((p) => h("span", { text: p }))));
  }

  const problems = (data.issues || []).filter((i) => i.severity !== "info");
  if (!problems.length) {
    body.append(h("div", { class: "pass-note", text: "检查通过：0 错误 / 0 警告" + (s.repairs ? ` · 已自动修复 ${s.repairs} 处` : "") }));
  } else {
    const sec = h("div", { class: "run-section" });
    sec.append(h("div", { class: "run-section-title", text: `发现 ${problems.length} 个问题（错误 ${s.errors} / 警告 ${s.warnings}）` }));
    const list = h("div", { class: "issues-inline" });
    problems.slice(0, 6).forEach((i) => list.append(issueCard(i)));
    sec.append(list);
    if (problems.length > 6) {
      sec.append(h("div", { class: "perf-line" }, h("span", { text: `还有 ${problems.length - 6} 条，详见检查报告` })));
    }
    body.append(sec);
  }

  if (data.epro2Note) {
    body.append(h("div", { class: "warn-note", text: "立创 EDA 工程未完整生成：" + data.epro2Note }));
  }

  const out = h("div", { class: "output-note" });
  out.append(h("span", { text: "输出目录" }), h("code", { text: data.project.dir }));
  if (runInfo && runInfo.sessionDir) {
    const short = String(runInfo.sessionDir).split(/[\\/]/).filter(Boolean).slice(-2).join("/");
    out.append(h("span", { text: `· 会话 ${short}`, title: runInfo.sessionDir }));
  }
  body.append(out);

  const actions = h("div", { class: "run-actions" });
  actions.append(
    h("button", { type: "button", class: "btn small", text: "查看原理图", onclick: () => showView("schematic") }),
    h("button", { type: "button", class: "btn small", text: "复刻手册", onclick: () => showView("guide") }),
    h("button", { type: "button", class: "btn small primary", text: `交付文件 (${primaryCount})`, onclick: () => showView("files") }),
  );
  const reportUrl = data.views && data.views.report && data.views.report.url;
  if (reportUrl) {
    actions.append(
      h("a", { class: "btn small", href: reportUrl, target: "_blank", rel: "noopener", text: "打开网页报告 ↗" }),
    );
  }
  body.append(actions);
  scrollMsgs();
}

/* ---------------- 需求澄清 + 生成 ---------------- */

function autoGrow(el) {
  el.style.height = "auto";
  el.style.height = Math.min(170, el.scrollHeight) + "px";
}

function setRunning(running) {
  state.running = running;
  $("btnGen").disabled = running;
  $("btnStop").hidden = !running;
  $("btnStop").disabled = false;
  $("runBadge").hidden = !running;
  if (running) setText($("composerHint"), "正在处理，可点击「停止」取消本次任务");
}

function askQuestions(bubble, st, d, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError());
    resetBubble(bubble, `第 ${d.round}/${d.maxRounds} 轮澄清`, `${d.questions.length} 个问题 · 可留空`);
    bubble.querySelector(".dot").className = "dot warn";

    const form = h("div", { class: "intake" });
    if (st.answers.length) {
      const done = h("div", { class: "intake-done" });
      st.answers.forEach((a) => {
        done.append(h("div", {}, h("b", { text: a.question }), "：" + a.answer));
      });
      form.append(done);
    }

    const qBoxes = [];
    d.questions.forEach((q, qi) => {
      const box = h("div", { class: "q" });
      box.dataset.q = q.question;
      box.append(h("div", { class: "qt", text: `${qi + 1}. ${q.question}` }));
      if (q.options && q.options.length) {
        const opts = h("div", { class: "opts" });
        q.options.forEach((opt) => {
          opts.append(
            h(
              "label",
              { class: "opt" },
              h("input", { type: "radio", name: `g${d.round}_${qi}`, value: opt }),
              h("span", { text: opt }),
            ),
          );
        });
        box.append(opts);
      }
      box.append(h("input", { class: "other", placeholder: "其他答案（可留空）" }));
      form.append(box);
      qBoxes.push(box);
    });

    const freeBox = h("div", { class: "q" });
    freeBox.append(
      h("div", { class: "qt", text: "还想补充什么？（可留空）" }),
      h("input", {
        class: "other free",
        placeholder: "例如：这是作业第 3 题，要求 5V 供电、只能用手头的元件",
      }),
    );
    form.append(freeBox);

    let settled = false;
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const submitBtn = h("button", { type: "button", class: "btn primary", text: "提交并继续" });
    const skipBtn = h("button", { type: "button", class: "btn", text: "跳过，直接生成" });
    form.append(
      h(
        "div",
        { class: "intake-actions" },
        submitBtn,
        skipBtn,
        h("span", { class: "hint", text: "最多 6 轮，信息够了会自动开始设计" }),
      ),
    );

    submitBtn.addEventListener("click", () => {
      if (settled) return;
      const answers = [];
      qBoxes.forEach((box) => {
        const picked = box.querySelector("input[type=radio]:checked");
        const other = box.querySelector("input.other").value.trim();
        const answer = other || (picked ? picked.value : "");
        if (answer) answers.push({ question: box.dataset.q, answer });
      });
      const freeText = freeBox.querySelector("input.free").value.trim();
      if (freeText) answers.push({ question: "用户补充说明", answer: freeText });
      settled = true;
      cleanup();
      submitBtn.disabled = true;
      skipBtn.disabled = true;
      resolve({ answers });
    });
    skipBtn.addEventListener("click", () => {
      if (settled) return;
      settled = true;
      cleanup();
      submitBtn.disabled = true;
      skipBtn.disabled = true;
      resolve({ skip: true });
    });

    bubble.querySelector(".run-body").append(form);
    scrollMsgs();
  });
}

async function driveIntake(bubble, st, signal) {
  for (;;) {
    const res = await fetch("/api/intake", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: st.prompt, history: st.answers, round: st.round, attachments: st.ids }),
      signal,
    });
    const d = await res.json();
    if (!res.ok || !d.ok) throw new Error(d.error || "梳理需求失败");
    if (d.ready) {
      await runGenerate(bubble, st.prompt, st.answers, st.ids, signal);
      return;
    }
    const answer = await askQuestions(bubble, st, d, signal);
    if (answer.skip) {
      await runGenerate(bubble, st.prompt, st.answers, st.ids, signal);
      return;
    }
    st.answers.push(...answer.answers);
    st.round = d.round + 1;
  }
}

function parseSseBlock(block) {
  let event = "";
  const dataLines = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
  }
  if (!event || !dataLines.length) return null;
  return { event, data: JSON.parse(dataLines.join("\n")) };
}

async function runGenerate(bubble, text, answers, ids, signal) {
  resetBubble(bubble, "生成中…", `最多 ${$("genRounds").value} 轮`);
  const res = await fetch("/api/generate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      prompt: text,
      rounds: Number($("genRounds").value),
      answers,
      attachments: ids || [],
    }),
    signal,
  });
  if (!res.ok || !res.body) throw new Error((await res.text()).slice(0, 200) || "生成请求失败");

  let done = null;
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done: eof } = await reader.read();
    if (eof) break;
    buf = (buf + dec.decode(value, { stream: true })).replace(/\r\n/g, "\n");
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const parsed = parseSseBlock(block);
      if (!parsed) continue;
      if (parsed.event === "round") runRound(bubble, parsed.data);
      else if (parsed.event === "done") done = parsed.data;
      else if (parsed.event === "error") throw new Error(parsed.data.error || "生成失败");
    }
  }
  buf = (buf + dec.decode()).replace(/\r\n/g, "\n");
  if (buf.trim()) {
    const parsed = parseSseBlock(buf.trim());
    if (parsed) {
      if (parsed.event === "done") done = parsed.data;
      else if (parsed.event === "error") throw new Error(parsed.data.error || "生成失败");
    }
  }
  if (!done) throw new Error("没有收到生成结果");
  if (!done.ok) throw new Error("模型没能收敛，可以补充约束或换更强的模型再试");

  finishRun(bubble, true, done.rounds, done.model);
  state.runInfo = {
    model: done.model,
    rounds: done.rounds,
    stats: done.stats,
    elapsedMs: done.elapsedMs,
    patches: done.patches,
    mode: done.mode,
    sessionDir: done.sessionDir,
  };
  state.design = done.design;
  $("spec").value = JSON.stringify(done.design, null, 2);
  setJsonState("模型生成", "ok");
  await build(bubble, done.design, signal);
}

async function send(overridePrompt) {
  if (state.running) return;
  const text = String(overridePrompt == null ? $("prompt").value : overridePrompt).trim();
  if (!text) {
    $("prompt").focus();
    return;
  }
  if (state.attachList.some((a) => a.state === "uploading")) {
    setText($("composerHint"), "附件还在上传，稍等一下…");
    return;
  }
  const atts = state.attachList.filter((a) => a.state === "ok");
  const ids = atts.map((a) => a.id);
  state.attachList = [];
  renderAttachBar();
  $("prompt").value = "";
  autoGrow($("prompt"));
  addUser(text, atts);

  const useIntake = $("intakeToggle").checked;
  const bubble = addRun(Number($("genRounds").value), useIntake ? "正在梳理需求…" : "生成中…");
  const ctrl = new AbortController();
  state.abort = ctrl;
  state.currentBubble = bubble;
  state.runInfo = null;
  setRunning(true);
  const { signal } = ctrl;

  try {
    if (useIntake) {
      await driveIntake(bubble, { prompt: text, answers: [], round: 1, ids }, signal);
    } else {
      await runGenerate(bubble, text, [], ids, signal);
    }
    setText($("composerHint"), "生成完成，右侧可查看预览与交付文件");
  } catch (e) {
    if (isAbortError(e, signal)) {
      markStopped(bubble);
      setText($("composerHint"), "已停止生成，可修改需求后重新发送");
    } else {
      failRun(bubble, e.message || String(e));
      setText($("composerHint"), "生成失败，可调整需求或模型设置后重试");
    }
  } finally {
    if (state.currentBubble === bubble) {
      state.currentBubble = null;
      state.abort = null;
      setRunning(false);
    }
  }
}

function stopRun() {
  if (!state.abort) return;
  $("btnStop").disabled = true;
  if (state.currentBubble) {
    const stateEl = state.currentBubble.querySelector(".state");
    if (stateEl) stateEl.textContent = "正在停止…";
  }
  state.abort.abort();
}

/* ---------------- 出图 / 工作台 ---------------- */

function setJsonState(text, cls) {
  const el = $("jsonState");
  el.textContent = text;
  el.className = "chip" + (cls ? " " + cls : "");
}

function parseSpec() {
  try {
    const v = JSON.parse($("spec").value);
    setJsonState("JSON 合法", "ok");
    return v;
  } catch (e) {
    setJsonState("JSON 解析失败", "err");
    toast("JSON 解析失败：" + e.message, "err");
    return null;
  }
}

function artByRel(m, rel) {
  return (m && m.artifacts ? m.artifacts : []).find((a) => a.relPath === rel);
}

function setDownloadLink(el, url) {
  if (!el) return;
  if (url) {
    el.href = url;
    el.hidden = false;
  } else {
    el.removeAttribute("href");
    el.hidden = true;
  }
}

function setSchematicSheet() {
  const m = state.manifest;
  if (!m) return;
  const sheets = (m.views && m.views.schematic && m.views.schematic.sheets) || [];
  const sheet = sheets[state.activeSheet];
  const url = (sheet && sheet.url) || (m.views && m.views.schematic && m.views.schematic.defaultUrl) || "";
  schematicZoom.setSrc(url);
  setDownloadLink($("btnDownloadSchematic"), sheet && sheet.downloadUrl);
  setText(
    $("schematicNote"),
    sheet ? `${sheet.label} · 矢量原理图 · 滚轮缩放 / 拖拽平移` : "矢量原理图 · 支持滚轮缩放与拖拽平移",
  );
}

let guideSeq = 0;
async function loadGuide(m) {
  const seq = ++guideSeq;
  const el = $("guideText");
  const url = m.views && m.views.guide && m.views.guide.url;
  if (!url) {
    setText(el, "手册尚未生成。");
    return;
  }
  setText(el, "正在加载复刻手册…");
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error("HTTP " + res.status);
    const text = await res.text();
    if (seq === guideSeq) setText(el, text);
  } catch (e) {
    if (seq === guideSeq) setText(el, "复刻手册加载失败：" + e.message);
  }
}

function renderFiles(m) {
  const box = $("files");
  box.replaceChildren();
  if (!m || !m.groups || !m.groups.length) {
    box.append(
      h(
        "div",
        { class: "files-empty" },
        h("b", { text: "还没有交付文件" }),
        h("span", { text: "先完成一次生成，或载入示例查看完整输出。" }),
      ),
    );
    $("btnCopyPath").hidden = true;
    setText($("filesSub"), "生成后在这里按类别下载交付文件；下载文件名自动带项目名前缀。");
    return;
  }

  const safeName = m.project.name === m.project.id ? m.project.id : `${m.project.name}（${m.project.id}）`;
  setText($("filesSub"), `项目 ${safeName} · 输出目录 ${m.project.dir} · 下载文件名自动带项目名前缀`);
  $("btnCopyPath").hidden = false;

  for (const group of m.groups) {
    const body = h("div", { class: "file-group-body" });
    for (const art of group.items) {
      const openable = art.group !== "raw" && art.group !== "lceda" && art.group !== "kicad";
      const actions = h("div", { class: "file-actions" });
      if (openable) {
        actions.append(h("a", { class: "btn small", href: art.url, target: "_blank", rel: "noopener", text: "打开" }));
      }
      actions.append(h("a", { class: "btn small primary", href: art.downloadUrl, text: "下载" }));
      body.append(
        h(
          "div",
          { class: "file-card" },
          h(
            "div",
            { class: "file-info" },
            h("div", { class: "file-label", text: art.label }),
            h("div", { class: "file-desc", text: art.description }),
            h("div", { class: "file-name" }, art.filename, h("span", { text: formatBytes(art.bytes) })),
          ),
          actions,
        ),
      );
    }
    const section = h(
      "section",
      { class: "file-group" + (group.collapsed ? " collapsed" : "") },
      h(
        "button",
        {
          type: "button",
          class: "file-group-head",
          "aria-expanded": String(!group.collapsed),
          onclick: (e) => {
            const collapsed = section.classList.toggle("collapsed");
            e.currentTarget.setAttribute("aria-expanded", String(!collapsed));
          },
        },
        h("span", { class: "chev", text: "▾" }),
        h("span", { text: group.label }),
        h("span", { class: "count", text: `${group.items.length} 个文件` }),
      ),
      body,
    );
    box.append(section);
  }
}

function updateWorkspaceSub(data) {
  const s = data.summary;
  const parts = [
    `${s.components} 器件`,
    `${s.nets} 网络`,
    `${s.errors} 错误 / ${s.warnings} 警告`,
  ];
  if (s.repairs) parts.push(`自动修复 ${s.repairs} 处`);
  if (data.project && data.project.dir) parts.push(`输出 ${data.project.dir}`);
  setText($("workspaceSub"), parts.join(" · "));
}

function applyManifest(data) {
  const m = {
    project: data.project,
    views: data.views || {},
    groups: data.groups || [],
    artifacts: data.artifacts || [],
  };
  const prevId = state.manifest && state.manifest.project ? state.manifest.project.id : "";
  state.manifest = m;

  setText($("projectName"), m.project.name);
  setText($("projectDir"), m.project.dir);
  $("projectIdentity").title = `项目：${m.project.name}\n输出目录：${m.project.dir}`;
  $("projectDot").classList.add("ready");
  document.title = `${m.project.name} · circuit·harness`;
  setText($("workspaceTitle"), m.project.name);
  if (data.summary) updateWorkspaceSub(data);

  const primaryCount = m.artifacts.filter((a) => a.primary).length;
  setText($("tabCount"), primaryCount);
  $("tabCount").hidden = false;
  setText($("fileCountBadge"), primaryCount);
  $("btnGotoFiles").hidden = false;

  const reportUrl = m.views.report && m.views.report.url;
  $("btnOpenReport").hidden = !reportUrl;
  $("btnOpenReport").onclick = () => {
    if (reportUrl) window.open(reportUrl, "_blank", "noopener");
  };

  const sheets = (m.views.schematic && m.views.schematic.sheets) || [];
  if (prevId !== m.project.id) state.activeSheet = 0;
  if (state.activeSheet >= sheets.length) state.activeSheet = 0;
  const sel = $("sheetSel");
  sel.hidden = sheets.length <= 1;
  sel.replaceChildren(...sheets.map((s, i) => h("option", { value: String(i), text: s.label || `第 ${i + 1} 页` })));
  if (sheets.length > 1) sel.value = String(state.activeSheet);
  setSchematicSheet();

  blockZoom.setSrc(m.views.block && m.views.block.url ? m.views.block.url : "");
  setDownloadLink($("btnDownloadBlock"), (artByRel(m, "block.svg") || {}).downloadUrl);
  setDownloadLink($("btnDownloadGuide"), m.views.guide && m.views.guide.downloadUrl);
  setDownloadLink($("btnDownloadDesign"), m.views.design && m.views.design.downloadUrl);
  loadGuide(m);
  renderFiles(m);
}

async function build(bubble, specInput, signal) {
  const spec = specInput == null ? state.design : specInput;
  if (!spec) throw new Error("没有可出图的设计数据");
  $("btnBuild").disabled = true;
  if (!bubble) setText($("composerHint"), "正在出图并整理交付文件…");
  try {
    const res = await fetch("/api/build", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ spec, verify: false }),
      signal,
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "出图失败");
    state.design = data.design;
    $("spec").value = JSON.stringify(data.design, null, 2);
    setJsonState("已出图", "ok");
    state.sheets = data.sheets || [];
    applyManifest(data);
    setChip("chipParts", "器件", data.summary.components, "");
    setChip("chipErr", "错误", data.summary.errors, data.summary.errors ? "err" : "ok");
    if (bubble) {
      renderBuildResult(bubble, data, state.runInfo);
      showView("schematic");
    } else if (state.currentView === "ir") {
      showView("schematic");
    } else {
      requestAnimationFrame(() => {
        if (state.currentView === "schematic") schematicZoom.fitIfNeeded();
        if (state.currentView === "block") blockZoom.fitIfNeeded();
      });
    }
    const primaryCount = (data.artifacts || []).filter((a) => a.primary).length;
    toast(`已生成「${data.project.name}」的 ${primaryCount} 个交付文件`);
    return data;
  } finally {
    $("btnBuild").disabled = false;
  }
}

async function rebuildFromEditor() {
  if (state.running) {
    toast("当前任务还没结束，先在左侧停止或等它完成", "err");
    return;
  }
  const spec = parseSpec();
  if (!spec) {
    showView("ir");
    return;
  }
  state.design = spec;
  try {
    await build(null, spec);
    setText($("composerHint"), "已按 Design IR 重新出图");
  } catch (e) {
    if (e && e.name === "AbortError") return;
    setText($("composerHint"), "出图失败：" + e.message);
    setJsonState("出图失败", "err");
    toast("出图失败：" + e.message, "err");
  }
}

function showView(view) {
  state.currentView = view;
  document.querySelectorAll(".view-tab").forEach((t) => {
    const active = t.dataset.view === view;
    t.classList.toggle("active", active);
    t.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".view").forEach((v) => {
    v.classList.toggle("active", v.dataset.view === view);
  });
  requestAnimationFrame(() => {
    if (view === "schematic") schematicZoom.fitIfNeeded();
    if (view === "block") blockZoom.fitIfNeeded();
  });
}

/* ---------------- 事件绑定 ---------------- */

$("btnModel").onclick = () => $("dlgModel").showModal();
$("btnCloseModel").onclick = () => $("dlgModel").close();
$("btnCloseModelX").onclick = () => $("dlgModel").close();
$("dlgModel").addEventListener("click", (e) => {
  if (e.target === $("dlgModel")) $("dlgModel").close();
});
$("btnSaveModel").onclick = saveModel;
$("btnTest").onclick = testModel;
$("mPreset").onchange = () => applyPreset($("mPreset").value);

$("btnGen").onclick = () => send();
$("btnStop").onclick = stopRun;
$("prompt").addEventListener("input", (e) => autoGrow(e.target));
$("prompt").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
});

$("btnAttach").onclick = () => $("fileInput").click();
$("fileInput").onchange = async (e) => {
  const files = Array.from(e.target.files || []);
  e.target.value = "";
  for (const f of files) await uploadFile(f);
  if (files.length) setText($("composerHint"), `已添加 ${state.attachList.length} 个附件`);
};
$("prompt").addEventListener("paste", (e) => {
  const files = Array.from(e.clipboardData?.items || [])
    .map((i) => (i.kind === "file" ? i.getAsFile() : null))
    .filter(Boolean);
  if (!files.length) return;
  e.preventDefault();
  (async () => {
    for (const f of files) await uploadFile(f);
    setText($("composerHint"), `已添加 ${state.attachList.length} 个附件`);
  })();
});

$("btnParse").onclick = parseSpec;
$("btnBuild").onclick = rebuildFromEditor;
$("btnNew").onclick = () => location.reload();
$("btnExample").onclick = async () => {
  if (state.running) {
    toast("当前任务还没结束，先在左侧停止或等它完成", "err");
    return;
  }
  const btn = $("btnExample");
  btn.disabled = true;
  try {
    const res = await fetch("/api/example");
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || "加载示例失败");
    state.design = json;
    $("spec").value = JSON.stringify(json, null, 2);
    setJsonState("已载入示例", "ok");
    setText($("composerHint"), "正在生成示例项目…");
    await build(null, json);
    showView("schematic");
    setText($("composerHint"), "示例已出图，可在右侧查看交付文件");
  } catch (e) {
    setText($("composerHint"), "载入示例失败：" + e.message);
    toast("载入示例失败：" + e.message, "err");
  } finally {
    btn.disabled = false;
  }
};

document.querySelectorAll(".view-tab").forEach((t) => {
  t.addEventListener("click", () => showView(t.dataset.view));
});
$("sheetSel").addEventListener("change", (e) => {
  state.activeSheet = Number(e.target.value) || 0;
  setSchematicSheet();
  requestAnimationFrame(() => schematicZoom.fitIfNeeded());
});
$("btnGotoFiles").onclick = () => showView("files");
$("btnCopyPath").onclick = async () => {
  const dir = state.manifest && state.manifest.project ? state.manifest.project.dir : "";
  if (!dir) return;
  try {
    await navigator.clipboard.writeText(dir);
    toast("已复制输出路径：" + dir);
  } catch {
    toast("复制失败，请手动选择路径：" + dir, "err");
  }
};

$("welcome").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-prompt]");
  if (!b) return;
  const prompt = b.dataset.prompt;
  $("prompt").value = prompt;
  autoGrow($("prompt"));
  send(prompt);
});

loadModels();