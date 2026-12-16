/**
 * 规则注册表（唯一真相源）
 *
 * 这个文件回答三个问题：
 *   1. 现在到底有哪些规则、分别属于哪个模块、编号是多少；
 *   2. 哪些编号已经用掉、哪些还空着（**加规则前先在这里认领编号**）；
 *   3. 每条规则有没有正反例回归。
 *
 * 为什么要有它：ERC031/032 曾经被跨页检查占用，路线图后来又想把这两个号
 * 拿去做「VBUS 限流」和「差分对」，编号撞车了也没人发现。编号一旦重复，
 * 报表里就分不清是哪条规则报的，补测试也不知道补哪条。
 *
 * 纪律：
 *   - 新增规则先在这里加一条 status: "planned" 占号，实现后改 "live"；
 *   - 发射点（rules.ts / params.ts / check.ts ...）里的 `code:` 必须是这里有的号；
 *   - 反过来，这里标 "live" 的号，必须真的在源码里发射（不许只是写在文档里）；
 *   - 编号只加不改，废弃规则标 status: "retired" 并保留编号，防止被复用。
 *
 * 这三条由 `scripts/rules-registry-check.ts` 双向校验，`npm test` 里跑。
 */

export type RuleModule = "circuit" | "board" | "params" | "bus" | "reuse" | "geo" | "dfm";

/** live = 已实现并会报；planned = 已占号未实现；retired = 废弃但保留编号 */
export type RuleStatus = "live" | "planned" | "retired";

/**
 * 回归覆盖强度：
 *   both     —— 既有「必须报」的用例，也有「不许报」的用例
 *   positive —— 只有正例（证明能报出来，但没证明不误报）
 *   none     —— 没有专门用例
 */
export type RuleCases = "both" | "positive" | "none";

export interface RuleMeta {
  id: string;
  title: string;
  module: RuleModule;
  status: RuleStatus;
  cases: RuleCases;
  note?: string;
}

export const RULES: RuleMeta[] = [
  // ---- 电路语义：结构合法性（model.ts）----
  { id: "ERC001", title: "位号重复", module: "circuit", status: "live", cases: "none" },
  { id: "ERC002", title: "器件不在库中", module: "circuit", status: "live", cases: "none" },
  { id: "ERC003", title: "网络引用了不存在的位号", module: "circuit", status: "live", cases: "none" },
  { id: "ERC004", title: "引脚号不存在", module: "circuit", status: "live", cases: "none" },
  { id: "ERC005", title: "引脚被接到多个网络", module: "circuit", status: "live", cases: "none" },
  { id: "ERC007", title: "电源引脚未连接", module: "circuit", status: "live", cases: "none" },
  { id: "ERC008", title: "没有地网络", module: "circuit", status: "live", cases: "none" },
  { id: "ERC009", title: "引脚悬空 / 空网络", module: "circuit", status: "live", cases: "none" },
  { id: "ERC010", title: "电源轨缺少去耦电容", module: "circuit", status: "live", cases: "both" },
  { id: "ERC012", title: "电压超过器件耐压", module: "circuit", status: "live", cases: "none" },
  { id: "ERC013", title: "电源网络缺少电压标注", module: "circuit", status: "live", cases: "none" },
  { id: "ERC014", title: "稳压器输入电压不足", module: "circuit", status: "live", cases: "none" },
  { id: "ERC015", title: "多个输出直接并联", module: "circuit", status: "live", cases: "none" },
  { id: "ERC016", title: "网络名重复", module: "circuit", status: "live", cases: "none" },
  { id: "ERC017", title: "复位/启动脚缺少上拉", module: "circuit", status: "live", cases: "none" },

  // ---- 参数取值（params.ts）----
  { id: "ERC020", title: "LED 限流电阻取值不当", module: "params", status: "live", cases: "none" },
  { id: "ERC021", title: "电容耐压不足", module: "params", status: "live", cases: "none" },
  { id: "ERC022", title: "电容降额不足", module: "params", status: "live", cases: "none" },
  { id: "ERC023", title: "稳压器输入电压不足", module: "params", status: "live", cases: "none" },
  { id: "ERC024", title: "稳压器压差偏小", module: "params", status: "live", cases: "none" },
  { id: "ERC025", title: "晶振负载电容与规格不匹配", module: "params", status: "live", cases: "both" },
  { id: "ERC026", title: "电阻功率超标", module: "params", status: "live", cases: "none" },

  // ---- 典型子电路（rules.ts）----
  { id: "ERC027", title: "USB-C CC 下拉缺失或阻值偏离", module: "circuit", status: "live", cases: "both" },
  { id: "ERC028", title: "I2C 上拉缺失或阻值不合适", module: "circuit", status: "live", cases: "both" },
  { id: "ERC029", title: "电源脚去耦不足", module: "circuit", status: "live", cases: "both" },
  { id: "ERC030", title: "USB-C VBUS 缺少保护", module: "circuit", status: "live", cases: "both" },

  // ---- 跨页（model.ts）----
  // 注意：ERC031/032 这两个号已经被跨页检查长期占用，别再拿去用。
  { id: "ERC031", title: "跨页同名网络类别/电压冲突", module: "circuit", status: "live", cases: "both" },
  { id: "ERC032", title: "跨页引用了别页的器件", module: "circuit", status: "live", cases: "both" },

  // ---- 总线（bus/check.ts）----
  { id: "ERC035", title: "I2C 地址冲突 / 写法无法解析 / 超范围", module: "bus", status: "live", cases: "both" },
  { id: "ERC036", title: "总线接线不完整（SPI/UART/I2C 缺线或接错）", module: "bus", status: "live", cases: "both" },
  { id: "ERC037", title: "总线成员电平与耐压不一致", module: "bus", status: "live", cases: "both" },
  { id: "ERC038", title: "I2C 上拉缺失 / 上升时间超出速率", module: "bus", status: "live", cases: "both" },

  // ---- 多板（check/boards.ts）----
  { id: "ERC039", title: "板间连接声明不成立", module: "board", status: "live", cases: "both" },
  { id: "ERC040", title: "跨板同名网络未声明互连", module: "board", status: "live", cases: "both" },

  // ---- 复用块（reuse/check.ts）----
  { id: "ERC041", title: "复用实例端口没接到外部电路", module: "reuse", status: "live", cases: "both" },
  { id: "ERC042", title: "复用块端口没接线 / 指向不存在的网络", module: "reuse", status: "live", cases: "both" },

  // ---- 已占号、未实现（计划中）----
  { id: "ERC043", title: "VBUS 限流：多口 HUB/负载开关每口是否有限流与过流反馈", module: "circuit", status: "planned", cases: "none", note: "路线图原定用 ERC031，与跨页检查撞车，改用本号" },
  { id: "ERC044", title: "差分对：USB/HDMI 的 D±、SS 对是否成对且跨页不断开", module: "circuit", status: "planned", cases: "none", note: "路线图原定用 ERC032，与跨页检查撞车，改用本号" },

  // ---- 几何（tools/pcb_geom_check.py 发射）----
  // 这些规则不在 TS 里，以前只存在于 Python 的字符串里，报表统计不到。
  // 现在一起注册：加规则时先来这认号，别在 Python 里随手编。
  { id: "GEO-CALIB-001", title: "坐标系没对齐（断网比例过高），几何结论仅供参考", module: "geo", status: "live", cases: "none", note: "只对外部工程生效；--own 自查时永不降级" },
  { id: "GEO-OPEN-001", title: "走线端点悬空（没碰到任何焊盘/过孔/走线）", module: "geo", status: "live", cases: "both" },
  { id: "GEO-CONN-001", title: "同一网络的焊盘没有连成一整块铜（断路）", module: "geo", status: "live", cases: "both" },
  { id: "GEO-UNROUTED-001", title: "板子还没布线：所有网络都靠飞线", module: "geo", status: "live", cases: "none", note: "只对自家出板生效（--own）" },
  { id: "GEO-ISLAND-001", title: "有一坨铜没接到任何焊盘（废铜）", module: "geo", status: "live", cases: "none" },
  { id: "GEO-NETWARN-001", title: "走线端点在铜上，但网络名和焊盘不一致", module: "geo", status: "live", cases: "none" },
  { id: "GEO-SHORT-001", title: "不同网络的铜贴在一起（短路）", module: "geo", status: "live", cases: "both" },
  { id: "GEO-CLEAR-001", title: "不同网络间距过小（未短路但贴太近）", module: "geo", status: "live", cases: "none" },
  { id: "GEO-POUR-001", title: "铺铜是空框（没灌铜）", module: "geo", status: "live", cases: "none" },
  { id: "GEO-NET-001", title: "走线网络名不在网络表里", module: "geo", status: "live", cases: "none" },

  // ---- 可制造性（tools/pcb_dfm.py 发射）----
  { id: "DFM-CONN-001", title: "连接器/大件的摆放或方向不利于装配", module: "dfm", status: "live", cases: "none" },
  { id: "DFM-EDGE-001", title: "器件/铜离板边太近（铣边会切到）", module: "dfm", status: "live", cases: "none" },
  { id: "DFM-MH-001", title: "安装孔与器件/铜冲突", module: "dfm", status: "live", cases: "none" },
  { id: "DFM-OSC-001", title: "晶振离主控太远", module: "dfm", status: "live", cases: "none" },
  { id: "DFM-OSC-002", title: "晶振下方走了其他信号", module: "dfm", status: "live", cases: "none" },
  { id: "DFM-SILK-001", title: "丝印压焊盘", module: "dfm", status: "live", cases: "none" },
  { id: "DFM-SILK-002", title: "丝印互相重叠 / 位号看不清", module: "dfm", status: "live", cases: "none" },
  { id: "DFM-VIA-001", title: "过孔打在焊盘上 / 过孔太小", module: "dfm", status: "live", cases: "none" },
  { id: "DFM-TRACK-001", title: "走线太细 / 电源线没加粗", module: "dfm", status: "live", cases: "none" },
  { id: "DFM-PWR-001", title: "电源路径载流不足", module: "dfm", status: "live", cases: "none" },
  { id: "DFM-LAYER-001", title: "层叠不合理（厚度/铜厚/层数）", module: "dfm", status: "live", cases: "none" },
  { id: "DFM-DENSITY-001", title: "板面密度过高 / 布局拥挤", module: "dfm", status: "live", cases: "none" },
  { id: "DFM-GND-001", title: "地铺铜不完整（被切碎/有孤岛）", module: "dfm", status: "live", cases: "none" },
  { id: "DFM-ANT-001", title: "天线净空区里有铜/走线/过孔/器件", module: "dfm", status: "live", cases: "none" },
  { id: "DFM-GND-002", title: "地平面缺少缝合过孔", module: "dfm", status: "live", cases: "none" },
];

export const RULES_BY_ID: ReadonlyMap<string, RuleMeta> = new Map(
  RULES.map((r) => [r.id, r]),
);

/**
 * 下一个可用编号，加规则时用它认领，不要自己数。
 *
 * 刻意返回「历史最大号 + 1」而不是去补历史空洞（比如 ERC006）：
 * 空洞多半是当年有意跳过的，重新填进去会让旧文档/旧报表对不上号。
 */
export function nextFreeRuleId(prefix = "ERC"): string {
  const nums = RULES
    .filter((r) => r.id.startsWith(prefix) && /^\d{3}$/.test(r.id.slice(prefix.length)))
    .map((r) => Number(r.id.slice(prefix.length)));
  const top = nums.length ? Math.max(...nums) : 0;
  const next = top + 1;
  if (next > 999) throw new Error(`${prefix} 段编号到顶了`);
  return `${prefix}${String(next).padStart(3, "0")}`;
}

/** 历史空洞（历史上跳过、也没人认领的号），仅供查看，不建议拿来加新规则 */
export function unusedGaps(prefix = "ERC"): string[] {
  const used = new Set(RULES.map((r) => r.id));
  const nums = RULES
    .filter((r) => r.id.startsWith(prefix) && /^\d{3}$/.test(r.id.slice(prefix.length)))
    .map((r) => Number(r.id.slice(prefix.length)));
  const top = nums.length ? Math.max(...nums) : 0;
  const out: string[] = [];
  for (let n = 1; n < top; n++) {
    const id = `${prefix}${String(n).padStart(3, "0")}`;
    if (!used.has(id)) out.push(id);
  }
  return out;
}

export interface RegistryProblem {
  kind: "duplicate" | "unregistered" | "missing" | "planned-collision";
  id: string;
  detail: string;
}

/**
 * 双向校验：注册表 ↔ 源码发射点。
 *
 * @param emitted 源码里实际出现过的规则码（由调用方静态扫描得到）
 */
export function auditRegistry(emitted: Iterable<string>): RegistryProblem[] {
  const problems: RegistryProblem[] = [];
  const seen = new Set<string>();
  for (const r of RULES) {
    if (seen.has(r.id)) {
      problems.push({ kind: "duplicate", id: r.id, detail: "注册表里同一个编号出现多次" });
    }
    seen.add(r.id);
  }

  const emittedSet = new Set(emitted);
  for (const code of emittedSet) {
    if (!RULES_BY_ID.has(code)) {
      problems.push({
        kind: "unregistered",
        id: code,
        detail: "源码发射了这个号，但注册表里没有——先认领编号再写规则",
      });
    } else if (RULES_BY_ID.get(code)!.status === "planned") {
      problems.push({
        kind: "planned-collision",
        id: code,
        detail: "注册表说它还只是计划，源码却已经在报了：要么改成 live，要么换个号",
      });
    }
  }

  for (const r of RULES) {
    if (r.status === "live" && !emittedSet.has(r.id)) {
      problems.push({
        kind: "missing",
        id: r.id,
        detail: "注册表标成已实现，但源码里找不到发射点",
      });
    }
  }
  return problems;
}

/** 覆盖度报表：按模块统计「有正反例 / 只有正例 / 没有用例」 */
export function coverageSummary(): {
  total: number;
  live: number;
  planned: number;
  byCases: Record<RuleCases, string[]>;
  gaps: RuleMeta[];
} {
  const live = RULES.filter((r) => r.status === "live");
  const byCases: Record<RuleCases, string[]> = { both: [], positive: [], none: [] };
  for (const r of live) byCases[r.cases].push(r.id);
  return {
    total: RULES.length,
    live: live.length,
    planned: RULES.filter((r) => r.status === "planned").length,
    byCases,
    // 优先补这些：有风险但完全没有用例的
    gaps: live.filter((r) => r.cases === "none"),
  };
}
