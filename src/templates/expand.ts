import { TemplateUseSchema, type TemplateUse } from "../ir/template-use.js";
import { getTemplateDef, TEMPLATES, templateIds } from "./builtin.js";
import { BuildContext, TemplateError } from "./lib.js";

/**
 * 把 templates 声明展开成普通的 components / nets。
 *
 * 规则：
 * - 单页设计落到顶层 components / nets，多页设计必须写 sheet；
 * - 位号可以写死（refs）也可以自动分配，全设计唯一；
 * - 网络按名字合并：模板只声明外部网名（3V3 / GND / SDA…），设计里同名网络自动连上；
 * - 展开完把 templates 清空，产物与手写设计完全一致，重复调用不会翻倍。
 */

interface Container {
  id: string;
  components: Record<string, unknown>[];
  nets: Record<string, unknown>[];
}

function ensureArray(obj: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const value = obj[key];
  if (Array.isArray(value)) return value as Record<string, unknown>[];
  if (value === undefined || value === null) {
    obj[key] = [];
    return obj[key] as Record<string, unknown>[];
  }
  // 类型不对就原样留给 zod 去报错
  return value as Record<string, unknown>[];
}

/** 提示词里的模板清单 */
export function templateCatalog(): string {
  return TEMPLATES.map((t) => {
    const roles = t.roles.map((r) => `${r.role}→${r.prefix}`);
    const opts = t.options.map((o) => `${o.name}=${String(o.default)}`);
    return `- ${t.id}（${t.title}）：${t.summary}\n  角色 ${roles.join(" ")}${opts.length ? `；选项 ${opts.join(" ")}` : ""}`;
  }).join("\n");
}

export function expandTemplates(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const raw = input as Record<string, unknown>;
  const list = raw.templates;
  if (!Array.isArray(list) || list.length === 0) return raw;

  const uses: TemplateUse[] = list.map((item, i) => {
    const parsed = TemplateUseSchema.safeParse(item);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((x) => `${x.path.join(".") || "(根)"}: ${x.message}`).join("；");
      throw new TemplateError(`第 ${i + 1} 个 templates 声明不合法：${detail}`);
    }
    return parsed.data;
  });

  const sheetList = Array.isArray(raw.sheets) ? (raw.sheets as Record<string, unknown>[]) : [];
  const multi = sheetList.length > 0;

  const containers: Container[] = multi
    ? sheetList.map((s) => ({
        id: String(s.id ?? ""),
        components: ensureArray(s, "components"),
        nets: ensureArray(s, "nets"),
      }))
    : [
        {
          id: "root",
          components: ensureArray(raw, "components"),
          nets: ensureArray(raw, "nets"),
        },
      ];

  // 位号分配：先扫已用最大值，再往后加
  const counters = new Map<string, number>();
  const used = new Set<string>();
  for (const c of containers) {
    for (const comp of c.components) {
      const ref = String(comp.ref ?? "");
      used.add(ref);
      const m = /^([A-Z]{1,3})(\d+)$/.exec(ref);
      if (m) counters.set(m[1], Math.max(counters.get(m[1]) ?? 0, Number(m[2])));
    }
  }
  const alloc = (prefix: string): string => {
    let n = (counters.get(prefix) ?? 0) + 1;
    while (used.has(`${prefix}${n}`)) n++;
    counters.set(prefix, n);
    used.add(`${prefix}${n}`);
    return `${prefix}${n}`;
  };

  const labelOf = (use: TemplateUse) => `模板 ${use.id ?? use.template}`;
  const sheetHint = () => containers.map((c) => c.id).join(" / ");

  for (const use of uses) {
    const label = labelOf(use);
    const def = getTemplateDef(use.template);
    if (!def) {
      throw new TemplateError(`未知模板 "${use.template}"，可用模板：${templateIds().join(" / ")}`);
    }

    let container: Container;
    if (!multi) {
      container = containers[0];
    } else if (use.sheet) {
      const found = containers.find((c) => c.id === use.sheet);
      if (!found) throw new TemplateError(`${label} 指定的 sheet "${use.sheet}" 不存在，可用：${sheetHint()}`);
      container = found;
    } else {
      throw new TemplateError(`${label} 用在多页设计里，必须写 "sheet" 指定页（可用：${sheetHint()}）`);
    }

    const plan = def.build(new BuildContext(def, use.options ?? {}));

    // 策略：先分配位号，再连线，任何冲突都带着定位信息报出去
    const refOf = new Map<string, string>();
    for (const spec of plan.components) {
      const role = def.roles.find((r) => r.role === spec.role);
      if (!role) throw new TemplateError(`${label} 的内部角色 ${spec.role} 未在 roles 里声明（模板实现有误）`);
      const explicit = use.refs?.[spec.role];
      let ref: string;
      if (explicit) {
        if (!/^[A-Z]{1,3}\d+$/.test(explicit)) {
          throw new TemplateError(`${label} 的位号 ${explicit} 不合法，必须形如 U1 / R2 / LED1`);
        }
        if (used.has(explicit)) throw new TemplateError(`${label} 想用位号 ${explicit}，但该位号已被占用`);
        used.add(explicit);
        ref = explicit;
      } else {
        ref = alloc(role.prefix);
      }
      refOf.set(spec.role, ref);
      container.components.push({ ref, part: spec.part.id, ...(spec.value ? { value: spec.value } : {}) });
    }

    for (const role of Object.keys(use.refs ?? {})) {
      if (!plan.components.some((c) => c.role === role)) {
        const roles = plan.components.map((c) => c.role).join(" / ");
        throw new TemplateError(`${label} 的 refs 里写了角色 "${role}"，但该模板只有这些角色：${roles}`);
      }
    }

    // 同页引脚归属：一个引脚只能属于一个网络
    const ownerOf = new Map<string, string>();
    for (const n of container.nets) {
      const name = String(n.name ?? "");
      for (const nd of (n.nodes as Array<{ ref: string; pin: string }> | undefined) ?? []) {
        ownerOf.set(`${nd.ref}:${nd.pin}`, name);
      }
    }

    for (const spec of plan.nets) {
      const isLocal = spec.local === true;
      const nodes = spec.nodes.map((x) => ({ ref: refOf.get(x.role) ?? x.role, pin: x.pin }));

      for (const nd of nodes) {
        const key = `${nd.ref}:${nd.pin}`;
        const owner = ownerOf.get(key);
        if (owner !== undefined && owner !== spec.name) {
          throw new TemplateError(
            `${label} 要把 ${key} 接到网络 ${spec.name}，但该引脚已经在网络 ${owner} 上；请调整模板选项，或用 refs 换个位号`,
          );
        }
        ownerOf.set(key, spec.name);
      }

      let target = container.nets.find((n) => String(n.name) === spec.name && Boolean(n.local) === isLocal);
      if (!target) {
        target = {
          name: spec.name,
          class: spec.class,
          ...(spec.voltage !== undefined ? { voltage: spec.voltage } : {}),
          ...(isLocal ? { local: true } : {}),
          nodes: [],
        };
        container.nets.push(target);
      } else if (target.class === undefined) {
        target.class = spec.class;
      } else if (target.class !== spec.class) {
        throw new TemplateError(
          `${label} 要给网络 ${spec.name} 接 ${spec.class}，但设计里同名的 ${spec.name} 已经是 ${String(target.class)}；` +
            `同名网络会合并，类别必须一致`,
        );
      }

      const arr = (target.nodes ??= []) as Array<{ ref: string; pin: string }>;
      for (const nd of nodes) {
        if (!arr.some((x) => x.ref === nd.ref && x.pin === nd.pin)) arr.push(nd);
      }
      if (target.voltage === undefined && spec.voltage !== undefined) target.voltage = spec.voltage;
    }
  }

  raw.templates = [];
  return raw;
}
