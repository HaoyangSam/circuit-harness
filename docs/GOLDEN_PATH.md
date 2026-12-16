# 黄金路径实测结果

这份文件只回答一个问题：**现在这套东西，从「给器件和网络」到「能下单的制造包」，真实水平到底是多少。**

不是路线图，不是设想，是某台机器上真跑出来的数。数字会随代码变化，所以每条都写清
复现命令；对不上就说明代码变了，请重跑一遍再引用。

## 测的是什么

`examples/golden-path.json`：一块 ESP32-C3 小系统板，刻意贴近最常见的需求——
USB-C 供电、LDO 降压、MCU、I2C 外设口、UART 口、复位/BOOT 按键、电源灯。

| 项 | 数 |
| --- | --- |
| 器件（含总线自动补的 2 个 I2C 上拉） | 21（PCB 另加 4 个 M2 安装孔，板上共 25） |
| 网络 | 12 |
| 板尺寸 | 70.48 × 30.30 mm，2 层，四角 R2 圆角 |
| BOM 行数 / CPL 行数 | 16 / 18 |

## 实测数字（2026-12-16，Windows + KiCad 10.0.8 + Freerouting 2.6.0 + Node v22.23.2）

工具链版本钉死在 [`tools/toolchain.json`](../tools/toolchain.json)，CI 和 `npm run test:full`
会用 `test:toolchain` 逐项核对；换版本后下面的数（尤其 DRC 0 警告）不保证复现，要重跑并更新本表。

| 指标 | 结果 | 谁判的 |
| --- | --- | --- |
| `check`（电路语义/参数） | 0 错误 · 0 警告 · 3 项无法校验 | 自研规则 |
| `build`（原理图/BOM/`.epro2`/报告） | 成功，约 0.1s | 自研 |
| `pcb --route` 全链路 | 成功，约 100s | — |
| KiCad DRC | **0 错误 · 0 警告 · 0 未连接** | KiCad（外部） |
| 几何连通性（自家出板 `--own`） | 12/12 网络连通，0 断、0 悬空、0 短路 | 自研，仅供参考 |
| DFM | 0 红 0 黄，15 条已实现规则全过（含 `DFM-ANT-001` 天线净空） | 自研，仅供参考 |
| 走线 / 过孔 / 铺铜 | 187 / 34 / 2（其中 20 个缝合孔） | — |
| 连接器离板边 | J1~J4 均 1.5mm（阈值 2.0mm） | 布局约束 |
| 制造包 | 16 个文件（Gerber 26 个层文件 + 钻孔 + BOM + CPL + manifest + zip）；`manufacturing.json` 带 `toolchain` 版本字段 | — |
| run manifest | `run-manifest.json` 记录工具链版本 + 输入/输出文件 SHA-256 | — |
| 缺立创编号的器件 | 0 | BOM 核验 |

3 项「无法校验」是数据不足，不是通过：INF001 有 4 个器件没核验料号，ERC021/ERC026
缺电容耐压与电阻功率数据。这类结果在报表里单列，不混进「通过」。

## 复现

```bash
npx tsx src/cli.ts check examples/golden-path.json
npx tsx src/cli.ts build examples/golden-path.json --out out/golden
npx tsx src/cli.ts pcb   examples/golden-path.json --out out/golden-pcb --route
```

`pcb` 的产物里，`drc.rpt` 是 KiCad 自己写的，`geom.json` / `dfm.json` 是自研的。
两者打架的时候，**以 KiCad 和立创为准**。

同一组数还由 `npm run test:golden-pcb` 在固定版本工具链上自动复核（板框、DRC 0/0/0、
制造包 `ready + assemblyReady`、`toolchain` 字段、run manifest、`.epro2`/DFM/几何）。
CI 工作流见 [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) 与 [`docs/CI.md`](CI.md)。

## 这一轮为了跑到这里，修了什么

不是「功能没写完」，是几个会让板子根本出不来或出了也不能用的坑：

1. **官方封装名可能已经不存在**。器件库里写的是当年那版 KiCad 的封装名；
   `Connector_USB:USB_C_Receptacle_USB2.0_16P` 在 KiCad 10 里已经没了，
   老代码只按字符串判断「这是官方封装」就交给 pcbnew，建板直接抛「封装未找到」。
   现在先查这台机器上装没装这个件，没有就退回样本几何自己生成，并在日志里点名。
2. **孔环比孔还小**。立创样本里 USB-C 外壳脚画成「钻孔 1.5×0.6、铜皮 1.1×2.0」，
   照抄出去孔环 0，DRC 报 `annular_width`，真下单也做不出来。
   现在只放大铜皮、不动钻孔，并加了「310 个 PTH 焊盘钻孔必须小于铜皮」的回归。
3. **丝印压在焊盘上**。以前丝印框固定画在焊盘包围盒外 0.15mm，比阻焊外扩还小，
   一个 USB-C 就贡献 44 条 `silk_over_copper`，真警告全被淹。现在按四条边分别试算，
   压到焊盘就不画那条边（0402 只有上下两条，正是官方库的样子），DRC 警告归零。
4. **自家板套用了「未校准」豁免**。那个豁免是给「审别人的板」用的：
   断网比例太高就当我坐标没对齐，不判板子坏。结果自家一块根本没布线的板也被
   判成「几何连通性通过」。现在 `--own` 自查永不降级，没布线单独报
   `GEO-UNROUTED-001`。
5. **Freerouting 会跑飞**。默认线程数按逻辑核数/2，12 核机器上跑到 4.4GB、
   烧十几分钟 CPU 不出结果。现在 `-Xmx2g -mt 2 -mp 30` 加 240s 上限；
   超时就诚实报「布线失败/超时」，板子照出，但不会假装通过。
6. **连接器被推出板边**。贴边 → 加安装边 → 去重叠是三步独立位移，
   USB-C 最后落在离边 7mm 的位置：电气全对，但线插不进去。
   现在板框定稿后再按最近边推回一次。

## 这份结果**不能**证明什么

- 没有打样，没有上电。DRC 通过 ≠ 能焊 ≠ 能work。
- 布局是「合规但不优」：DRC 干净、连接器贴边、去耦在位，但走线绕、过孔偏多，
  不是工程师手工布的板。
- 只有一块板、一个配置。换器件、换拓扑，结论都要重测。
- 21 器件是舒适区。往 50 以上推，先看 `docs/KNOWN_LIMITATIONS.md` 里关于
  规模的那一节。
