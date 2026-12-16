# 器件库来源与许可证清单

> 由 `npm run library:provenance` 生成，请勿手改；`npm run library:provenance:check` 会校验它是否过期。
> 逐件完整清单见 `docs/library-provenance.json`。

- 库内器件总数：**386**（手写 27 件 / 导入 359 件）
- 内容指纹（SHA-256）：`954a502fbb12afc8c0719a5f57b7a5af31fee0945af637373c6e60652d4c476c`
- 许可证状态：**导入件尚未逐项核实来源工程许可证**。在对外分发（含商业化）之前，必须按来源工程逐项确认并补齐许可证信息；本清单只负责把来源落盘，不代表已经合规。

## 按来源汇总

| 来源 | 件数 | 类别分布 | 许可证状态 |
| --- | ---: | --- | --- |
| hand-written: src/library/parts.ts | 27 | resistor 6、capacitor 5、ic 5、connector 4、diode 2、regulator 2、crystal 1、inductor 1、led 1 | 仓库内手写定义 |
| ProPrj_SuperHUB-超级拓展坞_2026-12-13 | 93 | resistor 27、ic 26、capacitor 16、connector 8、diode 7、inductor 3、crystal 2、led 2、regulator 2 | 待逐项确认 |
| Pebby-Player-HW-v1.0-EDA | 92 | ic 30、resistor 24、capacitor 19、connector 10、crystal 4、led 3、diode 2 | 待逐项确认 |
| ProPrj_EDA-Pager寻呼机_2026-12-13 | 54 | ic 26、capacitor 11、resistor 10、inductor 4、connector 1、led 1、regulator 1 | 待逐项确认 |
| ProPrj_Mocintosh桌面小副屏扩展坞_2026-12-13 | 50 | ic 23、connector 12、regulator 4、crystal 3、diode 3、inductor 3、capacitor 1、resistor 1 | 待逐项确认 |
| ProPrj_[创出“七”迹]玲珑纪念宝塔_2026-12-13 | 33 | resistor 8、connector 7、ic 6、diode 4、led 3、capacitor 2、regulator 2、inductor 1 | 待逐项确认 |
| ProDoc_PCB2_2026-10-10 | 18 | ic 5、connector 4、capacitor 3、resistor 3、diode 1、inductor 1、regulator 1 | 待逐项确认 |
| yuzuki-v14 | 17 | ic 5、resistor 5、capacitor 3、crystal 2、led 1、regulator 1 | 待逐项确认 |
| yuzuki-v15 | 2 | led 1、regulator 1 | 待逐项确认 |

## 说明

- 手写件来自 `src/library/parts.ts`（27 件核心常用件），随本仓库一起维护。
- 导入件来自 `npm run import:parts` 生成的 `src/library/imported.ts`，`source` 字段取自器件 `desc` 里的「导入自 …」。
- 导入件里的 `lcsc` 与 `lcscVerified` 反映的只是入库时的抓取/绑定情况，不等同于供应商授权或参数复核。
