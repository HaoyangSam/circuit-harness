# 架构与所有权

这份文档只回答一件事：**哪部分代码对哪件事负责，改动时该改哪里，不许越界改哪里。**

规则清单看 [RULES.md](RULES.md)，当前能力边界看 [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md)，
黄金路径实测数据看 [GOLDEN_PATH.md](GOLDEN_PATH.md)。

## 1. 一条链路走完

```
设计输入 (JSON/YAML)                        ← 人写，或 agent 生成
   │  src/ir/schema.ts     normalize + migrateDesign（schemaVersion 迁移）
   ▼
Design IR（唯一真相源）
   │  src/model.ts         resolveDesign：算器件、网络、跨页/跨板切片
   ▼
DesignModel（内存里的解析结果）
   ├─ src/check/*         电路语义检查 + 自动修复（只允许补连接）
   ├─ src/layout/* + render/*   原理图排版与 SVG
   ├─ src/emit/epru.ts    .epro2 原理图壳（zip：project2.json + *.epru）
   ├─ src/emit/kicad.ts   .kicad_sch / .kicad_sym / 网表
   └─ src/emit/pcb.ts     PcbSpec（板级输入）
          │  tools/pcb_layout.py     建板 + 自动布局 + DSN 导出
          │  Freerouting            布 DSN → SES
          │  tools/pcb_import_ses.py 回导走线/过孔
          │  tools/pcb_finish.py     位号丝印、GND 铺铜、缝合孔、走线审计
          ▼
      design.kicad_pcb
          │  tools/kicad_pcb_ir.py   KiCad → BoardIR + PCB 记录 → 写回 .epro2
          │  tools/pcb_dfm.py        可制造性（间距/孔径/环宽/丝印…）
          │  tools/pcb_geom_check.py 几何连通性（端点是否落在铜上、短路、空铺铜）
          │  src/emit/fab.ts         制造包清单 fab@1（Gerber/钻孔/BOM/CPL/zip）
          ▼
      lceda-<名>-pcb.epro2 + fab.zip
```

设计 IR 可以停在任意一段：只要 `DesignModel` 在，原理图、BOM、封装、PCB 都能各自独立产出。
这也是"产品做减法"的物理基础——砍掉哪一段，前面都还能用。

### 1.0 反方向：立创工程 → Design IR

```
第三方 .epro2 / .epru
   │  src/emit/epru.ts       parseEpru：按 DOCHEAD 切片，逐条记录解析
   │  src/import/epro2.ts
   │    1. SYMBOL 的 PIN(x,y) 按实例旋转/镜像变换 → 图纸坐标
   │    2. 导线 LINE 端点做并查集；引脚落点吸附到最近端点（20mil 内）
   │    3. 网名 = WIRE 的 NET 属性 / 电源端口（#GND）/ 网络标签
   │    4. 器件认库：Supplier Part → Manufacturer Part → 值+类别+引脚数+封装尺寸
   ▼
Design IR（可直接 check / build / 再 epro2 回去）
```

三条约束写死在实现里：**不猜器件**（认不出就 `MISSING-xxx`，让 ERC002 点名）、
**不猜连接**（引脚没落在端点就记悬空，不按「最近的线」硬接）、**导入要自证**
（报告给引脚命中率，低于 90% 直接 warning，而不是产出一份看起来正常的错网表）。
往返门禁 `scripts/import-check.ts` 要求三份示例工程导出再导回后，器件与每个网络的节点集合逐项一致。

### 1.1 生成侧的链路（模型只做决策）

```
用户需求（自然语言 + 图片）
   │  src/library/search.ts   searchParts：按需求打分取 40 个候选（含完整引脚）
   │  src/agent/index.ts      systemPromptFor：规则 + 候选清单 + 模板清单
   ▼
system prompt（约 12.8 KB，不再是 41.8 KB 的全量库）
   │  src/agent/http.ts       postJson：超时 / 退避重试 / 取消 / 耗时
   │  vendor API
   ▼
模型输出 JSON → src/ir/schema.ts 归一化 → src/pipeline.ts buildDesign（含自动修复）
   │  第 1 轮整份 IR；第 2 轮起 src/ir/patch.ts 只应用补丁（setPart/connect/addNet…），
   │  回灌里只给「紧凑视图 + 错误」，不再让模型重写全篇
   │  校验不过：feedback() 只回灌错误清单，不重复贴整份 JSON
   │  用了候选外的型号：widenHits() 把该型号检索出的近似真件补进下一轮候选
   ▼
Design IR + src/agent/session.ts 落盘（meta / 每轮原始输出 / 最终结果 / token 记账）
```

三个刻意的取舍：
- **不把整库塞进提示词**：386 个器件 = 12k token/轮，4 轮就是 48k，与「300 器件」目标直接冲突；
- **模型不产出坐标与图形**：它只写器件与网络，封装、位置、走线全由确定性代码推导；
- **修复只发差异**：改一个电阻值的补丁 56 字符，整份设计 3.4 KB；补丁应用是确定性的，
  不会出现「为了改一个值把已经对的连接重写坏了」。

## 2. 四份契约与它们的版本

跨模块/跨语言**只认 JSON 文件**（不许藏私有参数、不许靠函数调用传几何）。

| 契约 | 产出者 | 消费者 | 版本字段 | 现状 |
| --- | --- | --- | --- | --- |
| Design IR | 人 / agent | 整个 TS 侧 | `meta.schemaVersion` = 1 | 有 `migrateDesign()`，只加不改 |
| `board-ir.json` | `tools/kicad_pcb_ir.py` | 写回、预览、Python 检查器 | `schema: "circuit-harness/board-ir@1"` | TS 类型在 `src/pcb/board-ir.ts`；字段由 `contract-check` 双向对账 |
| `pcb-spec.json`（PcbSpec） | `src/emit/pcb.ts` | `tools/pcb_layout.py` | `schema: "circuit-harness/pcb-spec@1"` | 两端各持常量并校验，版本不符当场停 |
| `manufacturing.json` | `src/emit/fab.ts` | 人 / 下游打包 | `schema: "circuit-harness/fab@1"` | — |

`geom.json`、`dfm.json` 是检查报告，不带 schema 字段，只被 `npm test` 和日志读，
不参与数据传递，所以暂不版本化。

`board-ir.json` 的约定写死在 `src/pcb/board-ir.ts` 头部：**单位统一 mm、角度度、
原点为板框左上角、X 向右 Y 向下**。KiCad 与立创各自的坐标系只允许在适配器里换算，
算法层和规则层不碰坐标系。

## 3. 所有权：谁说了算

| 领域 | 所有者 | 位置 | 纪律 |
| --- | --- | --- | --- |
| 电路语义（网络、电压、耐压、上拉、总线展开、模板） | TS | `src/check/*`、`src/bus/*`、`src/templates/*` | Python 不许重新推导电路语义 |
| 规则编号与覆盖度 | TS | `src/check/registry.ts` | **唯一真相源**；新增规则先在这里占号（`planned` → `live`），`docs/RULES.md` 由它生成，不许手改 |
| 封装几何（焊盘、丝印、孔环、`kicad_mod`） | TS | `src/emit/footprints.ts`、`src/emit/kicad-fp.ts` | 出板**之前**就要保证孔环合法、丝印不压盘，靠 `scripts/footprint-check.ts` 回归 |
| 物理几何判定（连通性、间距、DFM、布局重叠/越界/贴边） | Python | `tools/pcb_geom_check.py`、`pcb_dfm.py`、`pcb_layout.py`、`pcb_finish.py` | TS 不许自己实现一套几何阈值 |
| 文件格式 I/O（`.kicad_pcb`、`.epro2` PCB 记录、Gerber） | Python | `tools/*.py` | **`tools/` 是唯一允许 `import pcbnew` 的地方**，TS 侧不许直接读板 |
| `.epro2` 原理图壳 | TS | `src/emit/epru.ts`、`src/emit/epro2-design.ts` | 纯文本发射，不依赖 KiCad，可在无 KiCad 机器上跑 |
| 生成时间戳 | TS | `src/util/clock.ts` | **发射器不许自己 `new Date()`**；设 `CIRCUIT_BUILD_TIME` 即可把输出钉死，`test:golden` 靠这条做快照 |

两个补充说明，都是被踩过才写下来的：

- **几何判定为什么在 Python**：几何要和 `pcbnew` 的数据库对齐（焊盘真实形状、钻孔、层叠）。
  以前 TS 也有一套近似的几何规则，两边阈值一漂移，同一块板会给出相反结论。
- **封装几何为什么反而在 TS**：它必须在**画板之前**就成立——官方库里没有的 LCSC 封装由我们
  生成 `.kicad_mod`，孔环和丝印不合法的话，`pcbnew` 建板阶段就会报一堆 `silk_over_copper`。
  这条路径没有 pcbnew 也要能测，所以留在 TS。

## 4. 谁判对错

| 结论 | 裁决者 | 自研工具的角色 |
| --- | --- | --- |
| 板子能不能做 | **KiCad DRC** | `pcb_dfm.py` 只是提前预警 |
| 电路对不对 | **KiCad ERC** + 立创导入时的检查 | `src/check/*` 只是提前预警 |
| 能不能导入立创 | **立创 EDA 实际打开** | 我们只保证文件结构与样本一致 |
| 连通不连通 | KiCad DRC 的 unconnected 计数 | `pcb_geom_check.py` 用于**自家出板**的回归 |
| 生成物有没有被改坏 | `scripts/golden-check.ts` 的快照夹具 | 只证明"和上次不一样"，不证明"变好了" |

最后一行是重要限制：`pcb_geom_check.py` 对**第三方真实板**会大量误报（18 份样本里有 4 份判
"未校准"、个别板报上百条），原因是 `.epro2` 的铺铜/焊盘语义没有完全逆向清楚。所以它的
结论只对"我们自己写出的板"有约束力，不许拿去否决别人做好的板。这条已经写进
[KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md)。

## 5. 已知缺口（写在这里，免得下次又发现一遍）

契约版本和字段一致性现在由 `scripts/contract-check.ts` 守着：它从 TS 源码抠字段名、从 Python
源码抠 `spec.get("x")` 的键名，与磁盘上的 JSON 双向对账，并核对两端的 schema 常量。
下面这几条是它**管不到**的部分。

1. **内联嵌套类型没被对账**。`BoardIr.board`、`stackup`、`BoardComponent.refText` 是内联写的，
   抽取器只看命名的 `interface`，所以这几个对象的字段漂移不会被抓。要抓得改成 AST 或抽成命名接口。
2. **导入器只认原理图，不认识 PCB 层**。`src/import/epro2.ts` 从 SCH_PAGE 还原器件与网络；
   只有 PCB 的工程会明确报错。旋转/镜像的变换约定没有第三方文件校准过，所以报告里给
   引脚命中率——命中率低就说明约定错了，不会静默产出错网表。
   分页工程会被拍平成单页，页内局部网名会被合并，跨页同名视为同一网络。
3. **`board-ir.json` 的指纹只管"是不是这块板"，不管"对不对"**：`source.sha256/bytes`
   能挡住"拿旧 IR 对账"，但一份指纹正确、几何却算错的 IR 仍然会通过——那要靠 DFM/GEO
   与真板校准，不是 checksum 能解决的。旧版本生成的 IR 没有指纹，只能判 `unverified`。
4. **大文件待拆**：`src/check/rules.ts`（519 行）、`src/emit/epru.ts`（1231 行）、
   `src/cli.ts`（604 行）、`tools/pcb_layout.py`（1373 行）。不搞一次性大重构，碰到哪块拆哪块。
5. **会话文件不是契约**：`out/sessions/*` 只有人看和评测脚本读，格式随时会变，
   不要让别的模块依赖它；真要长期存证，得另立一份带版本的格式。
6. **补丁只覆盖扁平设计**：第一轮整份输出，之后 `src/ir/patch.ts` 按 `setPart / addComponent /
   removeComponent / connect / disconnect / addNet / setNet / removeNet` 改差异。分页、多板、
   模板、复用块的设计会退回整份输出——这些结构里「改一个点」的语义不唯一。
   补丁也不做约束推导（比如改了器件型号后自动补去耦），仍由后面的校验与下一轮补丁兜。
7. **评测集只有 16 条**：够发现「改坏了」，不够证明「改好了」。
   加用例的方法：从 `examples/` 里已跑通的真实设计倒推期望器件，别照着检索器的喜好编。
8. **快照只覆盖原理图这一半**：`test:golden` 钉住的是 21 份文本产物 + `.epro2`。
   CPL 和制造包清单要真实布线才有内容，CPL 的坐标、Gerber 的字节都还没进快照；
   现在由固定版本工具链（`tools/toolchain.json` + `.github/workflows/ci.yml`）上的
   `test:golden-pcb` 钉住「板框 / DRC 0-0-0 / 制造包 ready+assemblyReady / DFM+几何通过」，
   并在 `manufacturing.json` 与 `run-manifest.json` 里记录 Node/KiCad/Freerouting/Java 版本及输入输出 SHA-256。

## 6. 加东西的清单

加一条 ERC/DFM 规则：

1. `src/check/registry.ts` 占号（`status: "planned"`）；
2. 在 `src/check/rules.ts`（或 `params.ts` / Python 侧）发射，`code:` 必须与注册表一致；
3. 在 `scripts/rules-regression.ts` 补「应报 / 不应报」两个用例；
4. 注册表改 `live`，跑 `npm run rules:doc` 重新生成 `docs/RULES.md`。

加一个封装：

1. 器件库里补 footprint 几何；官方库有的直接用官方名；
2. 跑 `npx tsx scripts/footprint-check.ts`——孔环、丝印压盘、焊盘覆盖引脚三条硬断言；
3. 真要出板，跑 `pcb` 子命令看有没有 `fallbackNotes`（说明退回了样本几何）。

改任何会产出 `.epro2` 的代码：

1. `npx tsx scripts/epro2-roundtrip-check.ts`——写出去的必须能读回来；
2. `npm test`（快速层，允许 SKIP）→ 发版前 `npm run test:full`（SKIP 算失败）。

改 TS 与 Python 之间的 JSON 字段（`PcbSpec` / `BoardIR`）：

1. 先想清楚是**加字段**（兼容，版本不动）还是**改含义**（必须升 schema 版本，两端一起改）；
2. `npx tsx scripts/contract-check.ts`——它会告诉你哪边的字段/键没跟上；
3. 顺手更新 `src/pcb/board-ir.ts` 的类型，别让它再变回没人看的影子。

改提示词、换模型、动 `src/library/search.ts`：

1. `npm run test:agent`——16 条用例的检索召回率必须 ≥ 90%，提示词体积不得反弹；
2. `npm run test:converge`——坏设计→回灌→好设计的收敛链路，含「回灌不重复整份 JSON」；
3. 有模型时跑 `npm run eval:agent -- --generate`，把合法率 / 用料符合 / 轮数 / token / 耗时记下来，
   和上一次对比；没有模型就别声称「变好了」，那只是感觉。
4. 改传输层（`src/agent/http.ts`）：`npm run test:transport`，四类坏情况（429/503/挂死/取消）都有断言。
