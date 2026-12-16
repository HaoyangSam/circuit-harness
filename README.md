# circuit-harness

从「器件 + 网络」这一层意图，生成**可导入、可检查、可复现**的 EDA 产物（目标如此；「能下单」目前只到制造包自检，还没有经过真实打样验证）。核心是一条纪律：

> **Design IR 是唯一真相源。模型只描述电路，不产出任何坐标和图形。**

所有坐标、封装、走线、铺铜都由确定性代码从 IR 推导出来。这样出错时能二分定位（是 IR 错了、还是渲染错了），而不是对着一坨模型生成的几何猜。

## 产品范围（2026-12 收窄）

当前**唯一主产品**是黄金路径：

> **≤ 50 器件、两层、单板：从 Design IR 自动布局/布线/收尾/DFM，产出制造包（未经真实打样验证），并写回可在立创 EDA / KiCad 打开的工程。**

其余能力按定位管理，不和主线抢排期：

- **主线**：Design IR → 规则检查 → 原理图/BOM → 自动布局布线 → 制造包 → `.epro2` 写回（就是黄金路径）。
- **支撑能力**：立创工程导入器、`board-ir.json`、DFM/几何/连通性检查、器件库与检索——为出板和审板服务，不单独扩张产品面。
- **实验能力**：LLM 一句话生成、补丁/多轮收敛、多页/多板/复用块；可用但不作为出板承诺。
- **条件触发（暂不排期）**：100~300 器件、多板、高速接口（差分对/等长/阻抗）。触发条件：先在 50 器件以内拿到真实板（打样/上电）与真实用户反馈，再评估是否投入。

更细的取舍记录见 [`ROADMAP.md`](ROADMAP.md)。

## 现在能做什么

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| 设计 IR 解析与校验 | 可用 | 器件/网络/多页/多板/复用块/总线对象；规则数量与清单只维护一份，见 [`docs/RULES.md`](docs/RULES.md)（自动生成） |
| SVG 原理图、框图、引脚表、复刻手册 | 可用 | 纯代码渲染，无外部依赖 |
| KiCad 原理图 / PCB 导出 | 可用 | 需要 KiCad 的 Python（pcbnew） |
| 立创 EDA `.epro2` 导出 | 可用，需人工确认 | 原理图页 + 板框 + 焊盘 + 走线 + 铺铜写回 |
| 自动布局（两轮 + 约束推导） | 可用，限小板 | 舒适区约 50 器件以内；连接器会补一次「板框定稿后贴边」 |
| 自动布线 | 可用，质量有限 | 黄金路径 12 网络全通、DRC 0 错；复杂板仍需人工重布 |
| Gerber / 钻孔 / BOM / CPL / 制造包 | 可用 | 需要 KiCad CLI |
| 自研几何/DFM 检查 | **仅供辅助** | 第三方工程会有误报，见下 |
| LLM 一句话生成设计 | 实验性 | 20~30 器件可用，再大就超上下文 |

## 5 分钟跑起来

```bash
npm install
npm run doctor                      # 看本机缺什么后端
npx tsx src/cli.ts build examples/stm32-min.json --out out/stm32-min
npx tsx src/cli.ts pcb examples/stm32-min.json --out out/stm32-min-pcb
npm test
```

想看完整一条龙（含自动布线 + 制造包），跑黄金路径：

```bash
npx tsx src/cli.ts pcb examples/golden-path.json --out out/golden --route
```

21 器件 / 12 网络 / 70.48×30.30mm 两层板，实测 KiCad DRC 0 错误 0 警告 0 未连接，
全流程约 100 秒。数字和复现命令都在 [`docs/GOLDEN_PATH.md`](docs/GOLDEN_PATH.md)。

产物在 `--out` 目录：`schematic.svg`、`block.svg`、`bom.csv`/`bom.md`、`pin-table.md`、`net-table.md`、
`checks.md`、`guide.md`、`report.html`，以及直接写在根目录的 KiCad 文件（`design.kicad_sch`、`design.kicad_pro`、
`harness.kicad_sym`、`sym-lib-table`、`design.net`）。`--kicad` 的真实作用是读回刚生成的 KiCad 原理图并跑
**KiCad 官方校验**（解析 + 官方 ERC），不负责生成 KiCad 工程。`pcb` 命令额外写出 `gerbers/`、`fab.zip`、
`bom-jlcpcb.csv`、`cpl-jlcpcb.csv`、`manufacturing.json`、`run-manifest.json` 和立创原生工程 `lceda-*.epro2`
（可用 `--no-epro2` 关掉）。

### 外部依赖

| 依赖 | 用途 | 缺了会怎样 |
| --- | --- | --- |
| Node 20+（CI / 发版固定 22.23.2，见 `.nvmrc`） | 全部 | 跑不了 |
| KiCad 8~10（CI / 发版固定 10.0.8；`pcbnew` Python + `kicad-cli`） | PCB 生成、Gerber、官方 ERC/DRC | PCB 相关用例 SKIP，`npm run test:full` 直接失败 |
| Java 17+（CI 固定 Temurin 25） | Freerouting 自动布线 | 只能人工布线 |
| Freerouting jar（CI / 发版固定 2.6.0，SHA-256 校验） | 自动布线 | 同上（jar 不入库，需自行下载） |

`npm run doctor` 会逐项检查并给出安装位置。固定版本清单在 `tools/toolchain.json`，
GitHub Actions 工作流与本地复现说明见 [`docs/CI.md`](docs/CI.md)。

## 命令一览

```bash
circuit build <spec>       # IR → 原理图/KiCad/BOM/引脚表
circuit check <spec>       # 只跑自检
circuit pcb <spec> --route # IR → PCB + 制造包
circuit epro2 <spec>       # IR → 立创工程（含写回自检）
circuit import <工程>       # 立创工程（.epro2/.epru）→ Design IR
circuit board-ir <文件>     # 看板级 IR 说的是哪块板、和当前板文件对不对得上
circuit gen "<需求>"       # LLM 一句话生成 IR
circuit auto "<需求>"      # 生成 + 出板一条龙
circuit parts [关键字]     # 查器件库
circuit lcsc               # 看料号绑定情况
circuit doctor             # 环境体检
circuit serve              # 起本地网页
```

## 测试与门禁

```bash
npm test              # 快速层：类型检查 + 全量快速回归（含文档新鲜度、provenance、导入夹具），不需要人工干预
npm run test:full     # 发布门禁（合并/发版硬门槛）：固定工具链版本 + STRICT=1（SKIP 即失败）+ 黄金路径 PCB 回归
npm run test:toolchain # 核对 Node / KiCad / Freerouting 是否等于 tools/toolchain.json
npm run test:golden-pcb # 黄金路径真跑 Freerouting + DRC + 制造包 + DFM/几何（约 2 分钟）
npm run test:contract # 单独跑跨语言契约（TS 字段 ↔ Python 读的键 ↔ 磁盘 JSON）
npm run test:roundtrip # 单独跑 .epro2 往返（写出去的要能读回来）
npm run test:import   # 导入往返：IR → .epro2 → IR + 旋转/镜像/局部网名/重复位号夹具
npm run test:golden   # 黄金路径快照：21 份产物 + .epro2 逐份记账，改坏了当场指出第几行
npm run golden:update # 确认改动是有意的之后，重刷快照夹具（要人眼过 diff）
npm run test:boardir  # 板级 IR 来源核对：旧板的 board-ir.json 必须被拒绝
npm run test:agent    # 回归 + holdout 检索召回率 + 提示词体积（不需模型；漏召回写 out/eval/misses.json）
npm run test:transport # 模型传输层：超时/重试/取消/token 记账（本地假供应商）
npm run test:patch    # 补丁引擎：各 op 正常/异常、悬空节点、跨网抢引脚
npm run test:converge # 收敛链路：坏设计 → 补丁修复 → 好设计，含会话落盘
npm run test:session  # 会话目录并发防碰撞 + ERC002 结构化 partId
npm run eval:agent -- --generate   # 生成质量：合法率/语义正确率/轮数/token/耗时（要真模型）
npm run rules:doc     # 从规则注册表生成 docs/RULES.md
npm run rules:doc:check # 检查 docs/RULES.md 是否过期（已纳入 npm test）
npm run library:provenance # 重新生成 docs/LIBRARY_PROVENANCE.md 与 docs/library-provenance.json
npm run library:provenance:check # 检查器件库来源清单是否过期（已纳入 npm test）
```

**生成侧为什么要单独评测**：改提示词或换模型时，唯一靠得住的是同一批需求的实测数字。
`examples/eval/cases.json` 的 16 条是回归集（期望器件从已跑通示例倒推，门禁平均召回 ≥ 90%），
`examples/eval/holdout.json` 的 10 条是独立 holdout（改写措辞、隐藏必需小件、相近型号/阻值 `forbid` 陷阱、图片输入、多页）；
不配模型时脚本跑两套检索与体积，并把漏召回样本写到 `out/eval/misses.json`；配置模型后加 `--generate` 才真调模型，
报「合法率 / 语义正确率 / 需求项通过率 / 错料次数 / 平均轮数 / 平均 token / 平均耗时」，明细写 `out/eval/last-run.json`，
没配模型就记 SKIP，不会假装跑过；真实模型基线表模板见 [`docs/EVAL_BASELINE.md`](docs/EVAL_BASELINE.md)。

**「绿」的诚实性**：以前缺 KiCad 的机器上，PCB/制造包/连通性三组用例会打印 SKIP 然后退出 0，看起来全过其实没跑。现在每个 SKIP 都会记进 `out/_gate/skips.json`，`npm test` 结尾统一播报「本次有 N 组用例没跑」；`npm run test:full` 里 SKIP 直接算失败。CI（[`.github/workflows/ci.yml`](.github/workflows/ci.yml)）在固定版本 Node 22.23.2 + KiCad 10.0.8 + Freerouting 2.6.0 上跑 `npm run test:full`，生成侧评测 `eval:agent --generate` 放在夜间任务（[`.github/workflows/nightly-eval.yml`](.github/workflows/nightly-eval.yml)），详见 [`docs/CI.md`](docs/CI.md)。

**契约不是文档，是测试**：`pcb-spec.json` 与 `board-ir.json` 是 TS 与 Python 之间唯一的数据通道。`scripts/contract-check.ts` 会从两边的源码里抠出字段名/键名做双向对账，并核对 schema 版本常量——改了 TS 字段没改 Python、或 Python 读了个 TS 没声明的键，都会当场变红。

**器件不是塞进提示词，是按需求检索**：386 个器件全列出来是 41.8 KB ≈ 12k token，而 4 轮收敛要重发 4 次，这正是「器件一多就崩」的根因。现在 `src/library/search.ts` 按需求打分取 40 个候选（含完整引脚）写进提示词，其余只给类别总量；模型用到候选外的型号时，报错里的型号会被检索成近似真件补进下一轮候选，而不是原地重犯。实测提示词降到 30%、4 轮输入 token 降到 39%，16 条用例召回 100%。

**模型调用不是裸 fetch**：`src/agent/http.ts` 统一负责超时（默认 120s）、指数退避重试（只重试 429/5xx/网络/超时）、外部取消（SSE 断开即停，不再白烧钱）与 token 记账；每次生成落盘到 `out/sessions/<时间>-<需求>/`（meta、每轮原始输出、最终结果），刷新页面也丢不了证据。

**修复不是重写整份设计**：第一轮出整份 JSON，之后只让模型输出补丁（`{"patches":[{"op":"setPart","ref":"R2","value":"220R"}]}`），由 `src/ir/patch.ts` 确定性地应用到上一版上。改一个电阻值，补丁 56 字符，整份设计 3.4 KB——输出量差 60 倍，也不会顺手把已经对的连接改错。补丁只支持扁平的 `components`/`nets`；分页、多板、模板设计自动退回整份输出，补丁连续两次应用失败也退回。

**导入不是单向的**：`circuit import` 把立创工程还原成 IR——器件按 `Supplier Part → Manufacturer Part → 值/类别/引脚数/封装尺寸` 逐级认库，网络靠导线端点并查集 + 引脚落点吸附还原，电源端口（`#GND` 这类）和网络标签提供网名。认不出就写成 `MISSING-xxx` 让 ERC002 点名，绝不随便挑一个料号；引脚没落在任何导线端点、也没标成不连接的，单独统计成悬空并在报告里给出命中率。门禁 `test:import` 要求三份示例工程「导出再导回来」器件与网络逐项一致。

**同一份设计，生成的文件每次都一样**：所有发射器的时间都取自 `src/util/clock.ts`，设 `CIRCUIT_BUILD_TIME=2026-01-01T00:00:00.000Z` 就能把整套输出钉死（`.epro2` 的 updateTime/version、KiCad 图纸日期、制造包 generatedAt、页脚）；KiCad 的 uuid 也改成按序号哈希生成。这不是洁癖：生成物进 git 后，重新生成一次的 diff 只该剩下真正改了的东西，否则每次都是满屏 uuid 和日期。`test:golden` 用这条性质给黄金路径的 21 份产物做快照，改坏一个表头它会直接指出第几行。

**`board-ir.json` 认得自己属于哪块板**：写回时把源板文件的字节数和 sha256 记进 `source`，`circuit board-ir` 会拿它和当前板文件核对。对不上就是 `stale`——这份 IR 是旧板留下的，基于它的间距/连通结论一律不算数，写回流程直接失败。指纹一致也只证明"是这块板"，不证明"几何算得对"，后者仍靠 DFM 和真板校准。

## 规则编号

规则编号在 `src/check/registry.ts` 统一登记，加规则前先在那里认领。`scripts/rules-registry-check.ts` 会双向校验：

- 源码里发射的每个 `code:` 必须已登记；
- 登记为「已实现」的必须有发射点；
- 编号不许重复，不许把「计划中」的号提前用掉。

## 目录

```
src/ir/           Design IR schema + 版本迁移
src/check/        电路语义规则（ERC）、自动修复护栏、规则注册表
src/layout/       布局两轮 + 约束推导
src/emit/         原理图 SVG / KiCad / 立创 .epro2 / BOM / 制造包
src/import/       立创工程 → Design IR（器件认库、导线还原成网络）
src/backends/     KiCad、pcbnew 调用
src/library/      器件库（手写核验 + 从真实工程导入）
src/agent/        LLM 生成器（provider 适配 / 传输层 / 按需检索 / 会话落盘）
tools/            Python 侧：几何门禁、DFM、KiCad PCB ↔ 立创互转
web/              本地 Web 工作台（index.html / app.css / app.js；产物按项目写到 out/preview/<项目名>/）
docs/             架构、踩坑记录、规则清单、已知限制
```

要动代码先看 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)：四份跨语言契约的版本、每个模块的所有权边界、
以及「谁判对错」（KiCad DRC/ERC 与立创为准，自研检查器只预警）。

## 能力边界

**必读**：[`docs/KNOWN_LIMITATIONS.md`](docs/KNOWN_LIMITATIONS.md)。几条最容易踩的：

- 自研几何/DFM 检查对第三方工程会误报，**最终裁决以 KiCad DRC/ERC 和立创自身 ERC 为准**；
- 自动布线只保证「通」和「不太难看」，不保证信号完整性；
- 生成的板子**还没有经过真实打样与上电验证**；
- `.epro2` 写回格式按真实文件逆向得出，已在立创 EDA 打开核对过显示正常，但未在立创里跑 DRC/ERC，也未下单打样。

## 许可

未定。仓库目前没有 LICENSE，属私有工程；对外分发前需要先确定许可证，并核对 `src/library/imported*.ts` 中导入器件/封装的来源与授权。
