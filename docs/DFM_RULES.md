# 打样前检查表（DFM v0.1）

> 目标：在导出 Gerber / 发板厂之前，把“做出来会坏、焊不上、装不进、修不了”的问题挡下来。
>
> 这份表是给人和软件共用的。`tools/dfm_rules.json` 是机器可读版本，`tools/pcb_dfm.py` 是当前已实现的检查器。
> **红灯（blocker）不消掉，不允许出板；黄灯（warning）可以出，但必须写进报告。**

## 一、判定规则

- **绿灯**：没有 blocker，warning 已确认。
- **黄灯**：没有 blocker，但有 warning；例如板角未倒圆、安装孔不足、存在直角走线。
- **红灯**：至少一个 blocker；例如没有 GND 铺铜、位号压焊盘、晶振走线过长、盘中孔、连接器净距不足。

`DRC 0` 不等于“可打样”。DRC 不检查铺铜覆盖率、丝印压焊盘、晶振包地、连接器插拔空间，所以必须单独跑 DFM。

## 二、检查项

| ID | 级别 | 查什么 | 为什么 | 怎么修 |
|---|---|---|---|---|
| DFM-GND-001 | blocker | 是否有 GND/AGND 铺铜 | 只靠细线连地，地回路阻抗大，系统易死机、受干扰 | 双面铺铜，或用大面积铜皮+缝合孔 |
| DFM-GND-002 | blocker | GND 走线是否全是细线 | 0.25mm 地线载流和抗扰都不够 | 加粗到电源地规则，或改为铺铜 |
| DFM-VIA-001 | blocker（大焊盘黄灯） | 过孔是否落在小信号焊盘上 | 普通工艺锡膏会顺孔流走，正面缺锡、虚焊；大焊盘/地焊盘的散热孔是另一类，需确认塞孔 | 小焊盘：过孔移出焊盘，拉 0.3–0.5mm 短线；大焊盘：确认树脂塞孔/电镀填平 |
| DFM-SILK-001 | blocker | 位号是否压焊盘 | 板厂会削掉焊盘上的丝印，位号消失，无法返修 | 位号移出焊盘，统一朝向 |
| DFM-SILK-002 | warning | 位号是否互相重叠 | 两个位号叠在一起，读不出来 | 错位、缩小字高或换边 |
| DFM-SILK-003 | warning | 丝印是否贴板边 | 板边铣削会切掉丝印 | 丝印距板边≥0.3mm |
| DFM-CONN-001 | blocker | 连接器焊盘净距是否足够 | 插头、烙铁、返修空间不足，容易干涉 | 连接器拉开≥1.5mm，或换方向 |
| DFM-CONN-002 | warning | 连接器是否贴板边、方向是否朝外 | 插座缩在板内，线插不进去 | 连接器贴边、开口朝板外 |
| DFM-OSC-001 | blocker | 晶振走线总长 | 走线越长，越容易引入干扰、不起振 | 晶振紧靠 MCU，走线≤5–10mm |
| DFM-OSC-002 | blocker | 长晶振走线之间是否过近 | 长距离并行会耦合，时钟不稳；短距离扇出 0.1mm 在实板上常见 | 长走线拉开≥0.2mm，中间加地；短扇出不强制 |
| DFM-OSC-003 | warning | 晶振下方是否走线、是否包地 | 晶振底下走信号会耦合，难起振 | 下方禁走线，周围打 GND 过孔 |
| DFM-EDGE-001 | warning | 板框四角是否倒圆 | 尖角划手、应力集中 | 圆角≥0.5mm，推荐 1–2mm |
| DFM-MH-001 | warning | 是否有安装孔 | 没有螺丝孔，外壳/测试台无法固定 | 四角加 M2/M3 孔，留≥3mm 边距 |
| DFM-TRACK-001 | warning | 是否有锐角/直角走线 | 锐角易蚀刻过度，直角不美观 | 统一 45° 或圆弧 |
| DFM-PWR-001 | warning | 电源线宽是否突变、是否过细 | 载流不足、发热、压降大 | 按电流定线宽，整条网络一致 |
| DFM-LAYER-001 | warning | 该有的层是否有图元 | 只有层名没有内容，导出后是空层 | 补底层丝印/装配/机械/钻孔等 |
| DFM-DENSITY-001 | warning | 器件是否只占板子一小块 | 板子大、信息量少，走线反而绕远 | 收板或把空白用于安装/分区 |
| DFM-PAD-001 | warning（待实现） | 焊盘到板边距离 | 太近会被铣边切到，焊接也难 | 焊盘距板边≥0.3mm |
| DFM-DRILL-001 | warning（待实现） | 孔径、环宽、孔距 | 孔太小/环太窄，板厂做不出或易断 | 按板厂工艺下限设规则 |
| DFM-MASK-001 | warning（待实现） | 阻焊桥、锡膏开窗 | 阻焊桥太窄会连锡，锡膏开窗不对会立碑 | 按封装和板厂能力设规则 |
| DFM-THERMAL-001 | warning（待实现） | 热焊盘/散热过孔 | 大铜皮直接连焊盘，焊接散热太快 | 加 thermal spoke 或散热过孔 |

## 三、当前实现范围

`tools/pcb_dfm.py` 目前实现：

- DFM-GND-001、DFM-GND-002
- DFM-VIA-001
- DFM-SILK-001、DFM-SILK-002
- DFM-CONN-001
- DFM-OSC-001、DFM-OSC-002
- DFM-EDGE-001
- DFM-MH-001
- DFM-TRACK-001
- DFM-PWR-001
- DFM-LAYER-001
- DFM-DENSITY-001

暂未实现：`DFM-SILK-003`、`DFM-CONN-002`、`DFM-OSC-003`、`DFM-PAD-001`、`DFM-DRILL-001`、`DFM-MASK-001`、`DFM-THERMAL-001`。报告里会明确标“未覆盖”，不能把 0 error 当成全查过。

## 四、使用方式

```powershell
npm run dfm -- "C:\path\to\board.epro2"
```

输出 JSON 报告：

```powershell
npm run dfm -- "C:\path\to\board.epro2" --json out\dfm-report.json
```

退出码：有 blocker 返回 1，没有 blocker 返回 0。CI 和“出板”按钮都以这个退出码为准。
