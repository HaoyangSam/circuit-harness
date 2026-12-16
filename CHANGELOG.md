# 变更记录

> 本文件记录**已完成**的事项；`ROADMAP.md` 只保留未完成项与条件触发项，不再同时维护两套状态。
> 最新在上。

## 0.2.0（2026-12-16）

- Web 工作台重做：`web/` 拆成 `index.html` + `app.css` + `app.js`，重排对话/工作台布局、问答卡片、预览缩放、模型弹窗与响应式；接上已有后端能力的停止生成、耗时/token/轮数/会话摘要展示、网页报告入口与分组下载中心。
- 输出按项目命名：`/api/build` 写到 `out/preview/<项目 slug>/`，立创工程为 `<项目>.epro2`、KiCad 工程打成 `<项目>-KiCad工程.zip`（内部保持 `design.*` 标准名），下载走项目清单接口并返回带项目前缀的中文文件名（`<项目>-BOM.csv` 等）；新增 `scripts/web-artifacts-check.ts` 纳入 `npm test`。
- 文档新鲜度门禁：`rules-registry-check.ts --check` 对比 `docs/RULES.md` 与注册表，纳入 `npm test`；
  重新生成 `docs/RULES.md`（63 个编号 / 已实现 61，含 `DFM-ANT-001`）；修正 README 的产物名、`--kicad` 说明与
  「能下单」过度承诺，ROADMAP 完成项移入本文件。
- Agent 评测：新增独立 `examples/eval/holdout.json`（10 条：改写措辞/隐藏必需件/相近型号与阻值 `forbid` 陷阱/图片输入/多页）；
  `agent-eval` 分回归与 holdout 两套报表，`--generate` 记录合法率、语义正确率、需求项通过率、错料次数、轮数、token、耗时，
  明细写 `out/eval/last-run.json`；检索漏召回写 `out/eval/misses.json`；真实模型基线表模板见 `docs/EVAL_BASELINE.md`；
  夜间工作流传 `--suite=all` 并上传评测结果 artifact。
- 导入器第三方夹具：新增 `scripts/import-fixture-check.ts`，合成 90/180/270°、镜像、镜像+90° 夹具逐网对比，
  两页同名 `NET_LABEL` 局部网名不跨页短接，多 unit 重复位号显式 warning；导入器把 `NET_LABEL/NETFLAG` 限定为页内局部网络、`GLOBAL_LABEL`/电源端口/导线 NET 跨页合并。
- 器件库 provenance 清单：`docs/LIBRARY_PROVENANCE.md` + `docs/library-provenance.json`（386 件：手写 27 / 导入 359，按来源工程汇总并标注许可证待确认），`library:provenance:check` 纳入 `npm test`。
- 工程小修：`ERC002` 挂结构化 `partId`（`widenHits` 优先读 `partId`、保留正则兜底）；生成会话目录带毫秒并用独占 `mkdir` 防同秒并发碰撞。

## 2026-12 之前（从 ROADMAP 移入）

### 器件库与导入
- 导入器从 DEVICE 属性抽 `CL / Vf / Imax / Vmax / Vout / VinMin / 额定功率` 写入 `attrs`。
- 导入器解析 `FOOTPRINT` 文档，把 `PAD` 几何落成 `src/library/imported-footprints.ts`
  （232 个封装名 / 253 份变体），`.epro2` 覆盖率 178 → 375 个器件；官方库没有的封装在出板时生成本地 `.kicad_mod`。
- 真实 `.epro2` 解析器修正空负载记录（`...}|||`）错位；SuperHUB 6 页 / Mocintosh 8 页 / Pager 与 yuzuki 单页可完整读回。

### 自检与设计能力
- ERC025 晶振 CL 核算、ERC029 去耦细化、ERC030 USB-C VBUS 保护；规则注册表统一管理，`rules:doc` 生成 `docs/RULES.md`。
- 多页 IR（`sheets[]` / 跨页同名合并 / `local: true`）、多板 IR（`boards[]` / `boardLinks[]` / ERC039~040）、
  复用块（`reuseBlocks` / `reuseInstances` / ERC041~042）、7 个参数化模板、总线对象（I2C/SPI/UART / ERC035~038）。
- 多板/多页下游打通：修复按 anchor 定位、总线展开按 `bus.sheet`、规则按板取电源/地/上拉；
  `epro2` / `pcb` / `auto` 按板各出一份产物。

### 导出与制造（黄金路径）
- `.epro2` 多页导出：每板一个 SCH + 每页一份 SCH_PAGE，跨页同名 NET；双页样本已导入立创并人工核对。
- PCB 布局评审 `pcb-layout-report.json`（重叠/越界/间距/连接器贴边/去耦距离）；`test:pcb` 回归。
- 一键制造包 `fab.zip`（Gerber/钻孔 + JLCPCB BOM/CPL + `manufacturing.json` + 统一 sha256）；`test:fab` 回归。
- 全自动 PCB：天线禁布区（`DFM-ANT-001`）、安装孔、双面铺铜 + 缝合孔、自动清退化线/多分支锐角倒角、
  丝印避让；黄金路径 70.484×30.302mm、KiCad DRC 0 错误 0 警告 0 未连接、12/12 连通。
- 制造包 `manufacturing.json` 与 `run-manifest.json` 记录 Node/KiCad/Freerouting/Java 版本与文件 SHA-256。
- CI 与固定工具链：`.github/workflows/ci.yml`（Node 22.23.2 + KiCad 10.0.8 + Freerouting 2.6.0 + Java 25）跑
  `npm run test:full`（工具链版本核对 + `STRICT=1` 全量测试 + `test:golden-pcb` 黄金路径 PCB 回归）；
  夜间 `.github/workflows/nightly-eval.yml` 跑 `eval:agent --generate`（缺密钥明确失败）。

### 回归与工程
- `test:rules`（正反例 + 自动修复后 0 error）、`test:boards`、`test:epro2`、`test:footprints`、`test:pcb`、`test:fab`、
  `test:import`（IR → `.epro2` → IR 无损往返 + 网名标签中点回归 + 只有 PCB 的工程明确拒绝）、`test:roundtrip`。
- 按需检索注入（40 候选）替代整库摘要；Agent 多轮收敛、补丁模式（扁平设计）、会话落盘、传输层取消/重试/token 记账。
- 后端路径可配置：`KICAD_CLI` / `KICAD_PYTHON` 优先，`circuit doctor` 输出实际路径、Java 与环境变量。
- 样本获取脚本 `npm run fetch:samples -- owner/repo` 与 `examples/real/` 正例、`examples/negative/` 反例。