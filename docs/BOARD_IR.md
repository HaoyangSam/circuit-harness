# BoardIR 与 .epro2 写回（v0.1）

> 目标：先把“板子长什么样”变成一份统一数据，再把它真正写回立创 EDA，
> 不先做自动布局/自动布线。没有这一步，后面的检查、修复、布局都没有共同语言。

## 一、数据流

```text
设计 IR / 原理图
      │
      ├─ writeEpro2() ──────────────► 带原理图、器件、封装的 .epro2 工程壳
      │
      └─ KiCad PCB 后端 ────────────► design.kicad_pcb（布局/布线/铺铜）
                                              │
                                              ▼
                                  tools/kicad_pcb_ir.py
                                              │
                          ┌───────────────────┴───────────────────┐
                          ▼                                       ▼
                    board-ir.json                          PCB 文档写回
                  （统一板级模型）                     COMPONENT / ATTR / LINE /
                                                         VIA / POUR / POURED /
                                                         POLY(BOARD_OUTLINE)
                          │
                          ▼
                   tools/pcb_dfm.py（DFM 检查）
```

## 二、BoardIR v1 包含什么

- `board`：宽高、板厚、圆角、板框多边形；
- `stackup`：铜层数与层名；
- `components`：位号、封装、坐标、旋转、正反面、焊盘、位号文字位置；
- `tracks`：网络、层、线宽、起止点；
- `vias`：网络、坐标、外径、钻孔；
- `pours`：网络、层、铺铜外轮廓、真实灌铜多边形（`fill`）；
- `nets`：网络名；
- `source`：来源文件和原始坐标范围，方便排查坐标系问题。

单位统一 **mm**；原点统一为板框左上角，X 向右、Y 向下。立创 `.epro2`
内部用 mil 且 Y 取反，转换只发生在写回适配器里，算法层不接触这些细节。

## 三、当前命令

`circuit pcb` 和 `circuit auto` 在板子建好后会自动多出一份真正的立创工程：

```powershell
npx tsx src/cli.ts pcb examples/stm32-min.json --out out/my-board
```

输出：

```text
out/my-board/design.kicad_pcb
out/my-board/board-ir.json
out/my-board/lceda-my-board-pcb.epro2
```

也可以单独跑适配器：

```powershell
& "C:\Program Files\KiCad\10.0\bin\python.exe" tools/kicad_pcb_ir.py `
  --pcb out/my-board/design.kicad_pcb `
  --base out/my-board/lceda-my-board.epro2 `
  --out out/my-board/lceda-my-board-pcb.epro2 `
  --ir out/my-board/board-ir.json `
  --corner-radius 2.0
```

## 四、写回层修过的三个致命 bug（2026-12 实机反馈）

用户拿 `led-indicator` 的板子进立创看，发现「线没连到排针」「两根线撞在一起」
「铺铜是个空心框」。查下来都不是画图手法，而是写回层三处几何错误：

1. **焊盘被重新居中**。`PinHeader_1x02` 的真实焊盘是 `(0,0)` 和 `(0,2.54)`，
   写出来却是 `±1.27mm` 对称摆放。走线端点落在元件原点，正好是两个焊盘中间
   的空隙 → 视觉断路。根因是复用原理图阶段的近似封装文档，而不是板上真实的
   焊盘几何。
   **修法**：`sync_footprint_pads()` 用 BoardIR 的焊盘整组替换封装文档里的
   `PAD` 记录；同一封装不同焊盘/网络时自动拆分成独立封装文档。

2. **整板偏移 +0.075mm**。原点用了 `GetBoardEdgesBoundingBox()`，它把板框线宽
   算进去，所有坐标整体右下移 3mil。焊盘小、线又偏，就会看起来“线压在焊盘边上”。
   **修法**：`outline_center_bbox()` 按 Edge.Cuts 的**中心线**量板框。

3. **`POURED.pourFill` 是空的**。照抄了样本工程的空填充，结果立创里只有红框、
   没有铜皮，飞线不消失。
   **修法**：从 `zone.GetFilledPolysList()` 取真实灌铜多边形，先 `Fracture`
   把带孔多边形拆成简单轮廓（否则铜会直接铺进焊盘），再按 10mil 单位写入。

## 五、几何连通性门禁（GEO-*）

DFM 只能说明“像不像一块板”，说明不了“连没连上”。新增
`tools/pcb_geom_check.py`，在写回后直接读 `.epro2` 判定：

| 规则 | 含义 | 级别 |
| --- | --- | --- |
| `GEO-OPEN-001` | 走线端点没有落在同网络焊盘/过孔/同网络走线上 | blocker |
| `GEO-SHORT-001` | 同层不同网络的铜箔间距 < 0.15mm | blocker |
| `GEO-POUR-001` | 有铺铜轮廓但没有填充多边形 | blocker |
| `GEO-NET-001` | 焊盘有网络却没有 `PAD_NET` 绑定 | warning |

`circuit pcb` / `circuit auto` 会在 DFM 之后自动跑这道门禁，任一 blocker 直接
退出码 1。单独使用：

```powershell
npm run geom -- "out\verify-led2\lceda-verify-led2-pcb.epro2" --json out\geom.json
```

它同时是一个反向用例：拿修之前的板子跑，会报 6 处 `GEO-OPEN-001`（就是用户
看到的“线停在两个焊盘中间”）和 2 处 `GEO-POUR-001`；修之后 0 红灯。

## 六、还剩什么

- 连接器位号仍先隐藏，等全局丝印避让；
- 板框圆角仍由调用方传 `--corner-radius`，没有从 KiCad 圆弧反推；
- 弧形走线（`PCB_ARC`）按起终点弦近似，没有写真实弧；
- `stm32-min` 布线后仍有 1 处丝印压焊盘（收尾阶段报错），以及晶振走线过长
  （`DFM-OSC-001`）——属于布局/布线质量，不是写回问题；
- 写回后仍需真人打开验收一次，确认层管理器、铺铜、网络高亮都正常。
