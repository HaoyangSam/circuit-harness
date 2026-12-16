import type { NetClass, NetNode } from "./schema.js";

export type Severity = "error" | "warning" | "info";

export type RepairAction =
  | { kind: "add_component"; ref: string; part: string; value?: string; sheet?: string }
  | { kind: "add_net"; name: string; cls: NetClass; voltage?: number; nodes: NetNode[]; board?: string }
  | { kind: "connect_node"; net: string; ref: string; pin: string }
  | { kind: "replace_part"; ref: string; part: string }
  | { kind: "drop_net"; name: string; board?: string }
  | { kind: "set_footprint"; ref: string; footprint: string }
  | { kind: "set_net_class"; name: string; cls: NetClass; voltage?: number; board?: string };

export interface IssueAnchor {
  ref?: string;
  pin?: string;
  net?: string;
  /** 网络/器件所属板；多板设计里把修复定位到正确的板，避免塞进第一块板 */
  board?: string;
  /** 问题所在页；多页设计里把修复定位到正确的页 */
  sheet?: string;
}

export interface Issue {
  /** ERC001 形式，稳定可引用 */
  code: string;
  severity: Severity;
  title: string;
  detail: string;
  anchor: IssueAnchor;
  /** 结构化器件料号：例如 ERC002 里模型写错/库里没有的 part id；不要靠解析 detail 文案拿它 */
  partId?: string;
  /** 给用户看的修改建议 */
  hint?: string;
  /** 结构化修复动作，供自动修复器消费 */
  repair?: RepairAction[];
  /** 修复动作的人类可读描述 */
  repairLabel?: string;
}

export function issueKey(i: Issue): string {
  return `${i.code}|${i.anchor.ref ?? ""}|${i.anchor.pin ?? ""}|${i.anchor.net ?? ""}`;
}

export interface CheckReport {
  total: number;
  errors: number;
  warnings: number;
  infos: number;
  issues: Issue[];
}
