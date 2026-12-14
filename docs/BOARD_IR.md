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
- `pours`：网络、层、铺铜外轮廓；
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

## 四、已解决与未解决

已解决：

- `.epro2` 的 PCB 文档不再只有层栈，器件、走线、过孔、铺铜、板框都会写进去；
- 原理图里的位号到封装文档的映射直接复用，不靠猜封装名；
- 原理图里没有的器件（安装孔等）会生成简化封装，避免整块板缺件；
- 位号先做“避开焊盘”的候选位摆放；实在放不下就隐藏并写进 warning，不把不可读的丝印硬印上去。

还没解决（后续块）：

- 连接器位号目前先隐藏，等全局丝印避让；
- 铺铜只写外轮廓 + `POURED` 标记，没有写真实灌铜多边形（与立创样本一致，样本的 `POURED` 也是空 `pourFill`）；
- 板框圆角目前由调用方传 `--corner-radius`，没有从 KiCad 边缘线段反推；
- 写回后的文件还没有做“立创 EDA 真人打开”验收，只做了结构解析和 DFM 回归。
