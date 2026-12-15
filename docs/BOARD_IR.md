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

## 六、收尾层的位号（2026-12 二次反馈）

三个问题修完后，`J1` 的位号仍然不显示。原因是**两套逻辑各算一遍**：

1. KiCad 收尾（`pcb_finish.py`）已经把位号挪到不压焊盘的干净位置；
2. 写回时 `designator_position()` 又从焊盘推算一遍，只试上/下/左/右四个位，
   四个都撞就隐藏——于是 J1 明明有干净位置，却被判“没位置”。

改法（通用，不是给 J1 打补丁）：

- 写回优先复用 KiCad 已经验证过的文字包围盒（`refText.box`），只在缺失时
  才自己按八方向 × 三档字号找位，都找不到才隐藏；
- `pcb_finish.py` 的避让顺序改为：本体四周 → 八方向外扩（1.5/2.5/4/6mm）→
  全板栅格扫描（取最近空位），字号 0.8/0.7/0.6 递减。位号离本体远一点也要
  印出来，能修能查比藏在焊盘下面重要；真找不到才隐藏并计入 `unresolved`。

顺带修掉一个更隐蔽的 bug：`pcb_dfm.py` 把丝印包围盒算在了锚点**下方**，
而 `.epro2` 的 ATTR 是 `LEFT_BOTTOM`（文字往锚点上方长）。于是每个位号都
被判成压在自己焊盘上，DFM 的 `SILK-001` 和收尾阶段的 `repair_silk()` 会把
它们成批隐藏——`led-indicator` 上一版 4 个位号全被隐藏就是这么来的。改完
包围盒方向后，4 个位号全部保留且 0 处压焊盘。

## 七、布局阶段：让该挨着的真挨着（2026-12 第三轮）

前三块（写回 / 诊断 / 收尾）解决的是“画出来的东西对不对”，这一块解决
“画出来的东西好不好用”。核心一句：**`near` 不能拿器件外框量距离。**

`stm32-min` 的老问题是晶振 21mm、去耦电容 8~17mm。根因不是“没约束”，而是
约束用包围盒判：Y1 贴着 QFP 下边缘只差 1.1mm，看着合格，可它离真正要连的
`OSC_IN/OSC_OUT` 脚有 9.7mm。于是改成三步：

1. **约束从网表自动推导**（`src/emit/pcb-constraints.ts`）：晶振↔MCU 按
   OSC/XTAL 网、负载电容↔晶振、去耦电容↔供电 IC、复位 RC↔NRST、USB 串阻↔
   连接器、连接器贴边。用户 hand-write 的条目保留，同一条合并取更严者。
   `near.net / near.nets` 就是给“只认这几个脚”用的。
2. **摆 IC 时按“环”预留空地**（`tools/pcb_layout.py`）：先决定每个子器件贴
   父器件哪条边、占多宽，父器件落位时那条边就留出这么宽的空；父器件一落地，
   子器件立刻进环，别人抢不走。晶振的负载电容只往晶振的上下放——夹在晶振和
   MCU 之间会把晶振顶到 6mm 外，正好违背初衷。
3. **试摆失败必须退回原位**：`attach_to_parent` / `move_near` 会逐点试放，
   全失败时若忘了 `SetPosition` 回去，器件就留在最后一个试探点上，而记录还在
   老位置——报告和实物对不上。这是本轮抓到的真 bug（C7 曾经“报告 6.49/
   15.75，实物 16.99/-4.75”）。
4. **全板防压边兜底**：贴边、扩安装边、角上让位各自独立挪，会凑出 -0.1mm 级
   重叠（J1/J2 那次 -0.18mm）。最后统一按“重叠浅的方向”把其中一个推开。
5. **铺铜挪到最后重填**：加粗/倒角会改走线几何，铜皮还按旧线宽避让，DRC 就报
   “0.197 < 0.3”。现在 `normalize_track_widths` + `chamfer_right_angles` 之后
   再 `ZONE_FILLER.Fill()`。

门禁分级也随之明确：**几何重叠/越界、DRC、DFM 红灯、GEO-* 是硬门禁；布局
邻近约束是质量项**，达不到就写进 `pcb-layout-report.json` 并打印，但不拦出板。
`DFM-OSC-001` 同时分档：单网 >20mm 才红灯（晶振被甩到两三厘米外才会真打废），
10~20mm 走黄灯。

`stm32-min` 现状（`out/stm32-cluster/`）：板框 47.63×20.0mm，17 器件 / 86 焊盘，
DRC 0 错 0 未连，DFM 0 红 3 黄，几何连通通过，Gerber + 制造包已出。

### 7.1 簇排布：一颗一颗抢位置，永远抢不过“一家三口”（第四轮）

上一轮只剩两条没达标（C9 距 Y1 6.38mm、C7 距 U1 6.10mm），根因是**逐颗要位置**：
Y1 先落地，C8 挤进去后，C9 再来时 Y1 左右都满了，只能被甩到 6mm 外。

改成**整簇一起要位置**：

1. `cluster_roots`：既是别人的子器件（`kids_of`）、自己又有子器件（`child_refs`）
   的器件，算作一个簇的根——在 `stm32-min` 里就是 Y1 + C8 + C9。
2. `cluster_layout(root)`：枚举两颗电容分到 Y1 哪几条边（同边最多 2 颗），
   按“超限条数 → 最大实际焊盘间距 → 占用面积”排序取最优；结果缓存，不重复算。
3. `build_local` 用**焊盘相对偏移**算簇内坐标（与器件最终落点无关），
   `virtual_gap` 用“虚拟摆放时的焊盘距离”而不是外框距离。
4. `attach_cluster`：先验簇根落位 + 每个成员都放得下，再整簇一起 `set_center`；
   只要有一个放不下，全部回原位。`attach_to_parent` 遇到簇根直接短路进这里。

效果：Y1↔U1 焊盘 1.56mm、C8↔Y1 1.45mm、C9↔Y1 1.68mm（原来是 6.38mm）。

**复位 RC 的限值从 5mm 放宽到 8mm**，理由写在 `pcb-constraints.ts` 里：复位是
RC 滤波不是时序网络，100nF+10k 的时间常数是毫秒级，6mm 走线的几个 nH 无影响；
而晶振占住 MCU 左边后，5mm 圈里几何上放不下一颗 0805——硬卡只会把它甩到板角。
晶振（4mm）和去耦（3mm）这两类真正影响电气的一律不动。

### 7.2 断头线：autorouter 会在焊盘前 0.2mm 收手（第四轮）

簇排布把 C7 挪走后，freerouting 换了一条路，结果 U1 的 3V3 脚留下 0.44mm 缺口：
走线从焊盘侧面擦过去就停了，DRC 报 1 个未连接。这类“差一点点”是出板级事故
（MCU 有一个电源脚没电，板子直接不工作）。

收尾阶段新增 `stitch_dangling_tracks()`：只在“缺口 ≤1.2mm 且补的这段不擦到别的
网络”时，从断头点接一小段到焊盘中心；否则不补，原样留给 DRC 门禁报错——宁可
报错，也不要偷偷连错。`pcb-finish-report.json` 里写 `stitchedTracks` 和
`stitchSkipped`（含被谁挡住的坐标）。

顺带修掉两个量纲/接口坑（都会让阈值静默失真）：

- `PCB_VIA.GetWidth()` 必须传层参数，否则 KiCad 断言并返回无意义值 →
  补线阈值变成几百毫米，任何走线都被判“会短路”；
- `GetWidth()` / `SetWidth()` 是**纳米整数**，判断时忘了 `mm()` 会让 0.12mm 的线
  变成 120000，直接被“线宽合理范围”过滤掉。

### 7.3 贴边约束的判定也得等板框定稿（第四轮）

`edge` 约束原来拿 `rect[0]`（器件左边界 x）当“离板边距离”，只有恰好贴在左边时
才算通过；J1 被挪到右下角就误报不达标。现在先记下“贴过边”这件事，等板框尺寸
（含安装边）定稿后，按 `min(x, y, W-x-w, H-y-h)` 真算一遍。

## 八、还剩什么

- 板框圆角仍由调用方传 `--corner-radius`，没有从 KiCad 圆弧反推；
- 弧形走线（`PCB_ARC`）按起终点弦近似，没有写真实弧；
- 簇排布目前只处理“两级”（根 + 直接子器件），三层以上的簇还是逐颗抢；
- 断头线补线只走直线一小段，遇到“必须绕到焊盘另一端”的情况会跳过并报出来，
  真正的解法是 rip-up 重布那一根网；
- 写回后仍需真人打开验收一次，确认层管理器、铺铜、网络高亮都正常。
