import type { NetClass } from "../ir/schema.js";
import type { PartDef, PartKind } from "../library/parts.js";

/** 展开后要落进 IR 的一个器件（part 已经是库里真实料号） */
export interface TemplatePartSpec {
  /** 模板内的角色名，用于 refs 覆盖与网络连线 */
  role: string;
  part: PartDef;
  value?: string;
}

export interface TemplateNetSpec {
  name: string;
  class: NetClass;
  voltage?: number;
  /** true 表示这条网只在本页有效 */
  local?: boolean;
  nodes: Array<{ role: string; pin: string }>;
}

export interface TemplatePlan {
  components: TemplatePartSpec[];
  nets: TemplateNetSpec[];
}

/** 角色声明：决定自动位号的前缀与说明文字 */
export interface TemplateRole {
  role: string;
  prefix: string;
  desc: string;
}

export interface TemplateOptionDef {
  name: string;
  type: "string" | "number" | "boolean";
  default: string | number | boolean;
  desc: string;
}

/** 模板内部能用到的能力：读选项、按角色选料、取引脚号 */
export interface TemplateCtx {
  opt(name: string): string | number | boolean;
  str(name: string): string;
  num(name: string): number;
  bool(name: string): boolean;
  /** 按引脚名（或正则）取引脚号，取不到直接报错 */
  pins(part: PartDef, name: string | RegExp): string[];
  /** 按引脚号取引脚，取不到直接报错（排针这类脚名是 PIN1/PIN2） */
  pinNum(part: PartDef, num: string): string;
  /** 两端器件（R/C/LED/二极管）的两个端子 */
  leads(part: PartDef): [string, string];
  /** 从器件库按类别与条件选料，选不到给出明确报错 */
  pick(kind: PartKind | PartKind[], what: string, test: (p: PartDef) => boolean): PartDef;
  resistor(ohm: number): { part: PartDef; value: string };
  capacitor(farad: number, minVmax?: number): { part: PartDef; value: string };
}

export interface TemplateDef {
  id: string;
  title: string;
  summary: string;
  roles: TemplateRole[];
  options: TemplateOptionDef[];
  build(ctx: TemplateCtx): TemplatePlan;
}
