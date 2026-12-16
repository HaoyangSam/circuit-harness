# 规则清单

> 本文件由 `tsx scripts/rules-registry-check.ts --doc` 从 `src/check/registry.ts` 生成，不要手改。

共 63 个编号：已实现 61，计划中 2。

## 已实现

| 编号 | 规则 | 模块 | 回归 | 发射点 |
| --- | --- | --- | --- | --- |
| ERC001 | 位号重复 | 电路语义 | 无 | `src/model.ts` |
| ERC002 | 器件不在库中 | 电路语义 | 无 | `src/model.ts` |
| ERC003 | 网络引用了不存在的位号 | 电路语义 | 无 | `src/model.ts` |
| ERC004 | 引脚号不存在 | 电路语义 | 无 | `src/model.ts` |
| ERC005 | 引脚被接到多个网络 | 电路语义 | 无 | `src/check/rules.ts` |
| ERC007 | 电源引脚未连接 | 电路语义 | 无 | `src/check/rules.ts` |
| ERC008 | 没有地网络 | 电路语义 | 无 | `src/check/rules.ts` |
| ERC009 | 引脚悬空 / 空网络 | 电路语义 | 无 | `src/check/rules.ts` |
| ERC010 | 电源轨缺少去耦电容 | 电路语义 | 正反例 | `src/check/rules.ts` |
| ERC012 | 电压超过器件耐压 | 电路语义 | 无 | `src/check/rules.ts` |
| ERC013 | 电源网络缺少电压标注 | 电路语义 | 无 | `src/check/rules.ts` |
| ERC014 | 稳压器输入电压不足 | 电路语义 | 无 | `src/check/rules.ts` |
| ERC015 | 多个输出直接并联 | 电路语义 | 无 | `src/check/rules.ts` |
| ERC016 | 网络名重复 | 电路语义 | 无 | `src/model.ts` |
| ERC017 | 复位/启动脚缺少上拉 | 电路语义 | 无 | `src/check/rules.ts` |
| ERC020 | LED 限流电阻取值不当 | 参数 | 无 | `src/check/params.ts` |
| ERC021 | 电容耐压不足 | 参数 | 无 | `src/check/params.ts` |
| ERC022 | 电容降额不足 | 参数 | 无 | `src/check/params.ts` |
| ERC023 | 稳压器输入电压不足 | 参数 | 无 | `src/check/params.ts` |
| ERC024 | 稳压器压差偏小 | 参数 | 无 | `src/check/params.ts` |
| ERC025 | 晶振负载电容与规格不匹配 | 参数 | 正反例 | `src/check/params.ts` |
| ERC026 | 电阻功率超标 | 参数 | 无 | `src/check/params.ts` |
| ERC027 | USB-C CC 下拉缺失或阻值偏离 | 电路语义 | 正反例 | `src/check/rules.ts` |
| ERC028 | I2C 上拉缺失或阻值不合适 | 电路语义 | 正反例 | `src/check/rules.ts` |
| ERC029 | 电源脚去耦不足 | 电路语义 | 正反例 | `src/check/rules.ts` |
| ERC030 | USB-C VBUS 缺少保护 | 电路语义 | 正反例 | `src/check/rules.ts` |
| ERC031 | 跨页同名网络类别/电压冲突 | 电路语义 | 正反例 | `src/model.ts` |
| ERC032 | 跨页引用了别页的器件 | 电路语义 | 正反例 | `src/model.ts` |
| ERC035 | I2C 地址冲突 / 写法无法解析 / 超范围 | 总线 | 正反例 | `src/bus/check.ts` |
| ERC036 | 总线接线不完整（SPI/UART/I2C 缺线或接错） | 总线 | 正反例 | `src/bus/check.ts` |
| ERC037 | 总线成员电平与耐压不一致 | 总线 | 正反例 | `src/bus/check.ts` |
| ERC038 | I2C 上拉缺失 / 上升时间超出速率 | 总线 | 正反例 | `src/bus/check.ts` |
| ERC039 | 板间连接声明不成立 | 多板 | 正反例 | `src/check/boards.ts` |
| ERC040 | 跨板同名网络未声明互连 | 多板 | 正反例 | `src/check/boards.ts` |
| ERC041 | 复用实例端口没接到外部电路 | 复用块 | 正反例 | `src/reuse/check.ts` |
| ERC042 | 复用块端口没接线 / 指向不存在的网络 | 复用块 | 正反例 | `src/reuse/check.ts` |
| GEO-CALIB-001 | 坐标系没对齐（断网比例过高），几何结论仅供参考 | 几何 | 无 | `tools/pcb_geom_check.py` |
| GEO-OPEN-001 | 走线端点悬空（没碰到任何焊盘/过孔/走线） | 几何 | 正反例 | `tools/pcb_geom_check.py` |
| GEO-CONN-001 | 同一网络的焊盘没有连成一整块铜（断路） | 几何 | 正反例 | `tools/pcb_geom_check.py` |
| GEO-UNROUTED-001 | 板子还没布线：所有网络都靠飞线 | 几何 | 无 | `tools/pcb_geom_check.py` |
| GEO-ISLAND-001 | 有一坨铜没接到任何焊盘（废铜） | 几何 | 无 | `tools/pcb_geom_check.py` |
| GEO-NETWARN-001 | 走线端点在铜上，但网络名和焊盘不一致 | 几何 | 无 | `tools/pcb_geom_check.py` |
| GEO-SHORT-001 | 不同网络的铜贴在一起（短路） | 几何 | 正反例 | `tools/pcb_geom_check.py` |
| GEO-CLEAR-001 | 不同网络间距过小（未短路但贴太近） | 几何 | 无 | `tools/pcb_geom_check.py` |
| GEO-POUR-001 | 铺铜是空框（没灌铜） | 几何 | 无 | `tools/pcb_geom_check.py` |
| GEO-NET-001 | 走线网络名不在网络表里 | 几何 | 无 | `tools/pcb_geom_check.py` |
| DFM-CONN-001 | 连接器/大件的摆放或方向不利于装配 | 可制造性 | 无 | `tools/pcb_dfm.py` |
| DFM-EDGE-001 | 器件/铜离板边太近（铣边会切到） | 可制造性 | 无 | `tools/pcb_dfm.py` |
| DFM-MH-001 | 安装孔与器件/铜冲突 | 可制造性 | 无 | `tools/pcb_dfm.py` |
| DFM-OSC-001 | 晶振离主控太远 | 可制造性 | 无 | `tools/pcb_dfm.py` |
| DFM-OSC-002 | 晶振下方走了其他信号 | 可制造性 | 无 | `tools/pcb_dfm.py` |
| DFM-SILK-001 | 丝印压焊盘 | 可制造性 | 无 | `tools/pcb_dfm.py` |
| DFM-SILK-002 | 丝印互相重叠 / 位号看不清 | 可制造性 | 无 | `tools/pcb_dfm.py` |
| DFM-VIA-001 | 过孔打在焊盘上 / 过孔太小 | 可制造性 | 无 | `tools/pcb_dfm.py` |
| DFM-TRACK-001 | 走线太细 / 电源线没加粗 | 可制造性 | 无 | `tools/pcb_dfm.py` |
| DFM-PWR-001 | 电源路径载流不足 | 可制造性 | 无 | `tools/pcb_dfm.py` |
| DFM-LAYER-001 | 层叠不合理（厚度/铜厚/层数） | 可制造性 | 无 | `tools/pcb_dfm.py` |
| DFM-DENSITY-001 | 板面密度过高 / 布局拥挤 | 可制造性 | 无 | `tools/pcb_dfm.py` |
| DFM-GND-001 | 地铺铜不完整（被切碎/有孤岛） | 可制造性 | 无 | `tools/pcb_dfm.py` |
| DFM-ANT-001 | 天线净空区里有铜/走线/过孔/器件 | 可制造性 | 无 | `tools/pcb_dfm.py` |
| DFM-GND-002 | 地平面缺少缝合过孔 | 可制造性 | 无 | `tools/pcb_dfm.py` |

## 已占号、未实现

| 编号 | 计划内容 | 备注 |
| --- | --- | --- |
| ERC043 | VBUS 限流：多口 HUB/负载开关每口是否有限流与过流反馈 | 路线图原定用 ERC031，与跨页检查撞车，改用本号 |
| ERC044 | 差分对：USB/HDMI 的 D±、SS 对是否成对且跨页不断开 | 路线图原定用 ERC032，与跨页检查撞车，改用本号 |

## 待补用例

- **ERC001** 位号重复
- **ERC002** 器件不在库中
- **ERC003** 网络引用了不存在的位号
- **ERC004** 引脚号不存在
- **ERC005** 引脚被接到多个网络
- **ERC007** 电源引脚未连接
- **ERC008** 没有地网络
- **ERC009** 引脚悬空 / 空网络
- **ERC012** 电压超过器件耐压
- **ERC013** 电源网络缺少电压标注
- **ERC014** 稳压器输入电压不足
- **ERC015** 多个输出直接并联
- **ERC016** 网络名重复
- **ERC017** 复位/启动脚缺少上拉
- **ERC020** LED 限流电阻取值不当
- **ERC021** 电容耐压不足
- **ERC022** 电容降额不足
- **ERC023** 稳压器输入电压不足
- **ERC024** 稳压器压差偏小
- **ERC026** 电阻功率超标
- **GEO-CALIB-001** 坐标系没对齐（断网比例过高），几何结论仅供参考
- **GEO-UNROUTED-001** 板子还没布线：所有网络都靠飞线
- **GEO-ISLAND-001** 有一坨铜没接到任何焊盘（废铜）
- **GEO-NETWARN-001** 走线端点在铜上，但网络名和焊盘不一致
- **GEO-CLEAR-001** 不同网络间距过小（未短路但贴太近）
- **GEO-POUR-001** 铺铜是空框（没灌铜）
- **GEO-NET-001** 走线网络名不在网络表里
- **DFM-CONN-001** 连接器/大件的摆放或方向不利于装配
- **DFM-EDGE-001** 器件/铜离板边太近（铣边会切到）
- **DFM-MH-001** 安装孔与器件/铜冲突
- **DFM-OSC-001** 晶振离主控太远
- **DFM-OSC-002** 晶振下方走了其他信号
- **DFM-SILK-001** 丝印压焊盘
- **DFM-SILK-002** 丝印互相重叠 / 位号看不清
- **DFM-VIA-001** 过孔打在焊盘上 / 过孔太小
- **DFM-TRACK-001** 走线太细 / 电源线没加粗
- **DFM-PWR-001** 电源路径载流不足
- **DFM-LAYER-001** 层叠不合理（厚度/铜厚/层数）
- **DFM-DENSITY-001** 板面密度过高 / 布局拥挤
- **DFM-GND-001** 地铺铜不完整（被切碎/有孤岛）
- **DFM-ANT-001** 天线净空区里有铜/走线/过孔/器件
- **DFM-GND-002** 地平面缺少缝合过孔
