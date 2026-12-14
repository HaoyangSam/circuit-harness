import type { PartDef } from "../library/parts.js";
import type { TemplateCtx, TemplateDef, TemplateNetSpec, TemplatePartSpec } from "./types.js";

/**
 * 内置参数化子电路。
 * 每个模板只声明「需要什么角色」和「往外连哪些网络名」，具体料号由库按参数挑，
 * 所以换库、换阻值不需要改模板。
 */

const node = (role: string, pin: string) => ({ role, pin });

function comp(role: string, part: PartDef, value?: string): TemplatePartSpec {
  return value ? { role, part, value } : { role, part };
}

const net = (
  name: string,
  cls: TemplateNetSpec["class"],
  nodes: Array<{ role: string; pin: string }>,
  extra: { voltage?: number; local?: boolean } = {},
): TemplateNetSpec => ({ name, class: cls, nodes, ...extra });

/**
 * VBUS 保护二极管：串联肖特基做防反接（与库里真实样本 examples/real/usb-c-sink.json 同一套做法）。
 * 按耐压与额定电流选，避免拿 1N4148 这种 0.3A 的小信号管去挡 VBUS。
 */
function seriesDiode(ctx: TemplateCtx, vbusVoltage: number) {
  return ctx.pick(
    "diode",
    `VBUS 防反接用的肖特基（耐压 ≥${vbusVoltage}V、额定电流 ≥0.5A）`,
    (p) => p.pins.length === 2 && (p.attrs?.vmax ?? 0) >= vbusVoltage && (p.attrs?.imax ?? 0) >= 0.5,
  );
}

export const TEMPLATES: TemplateDef[] = [
  {
    id: "usb-c-sink",
    title: "USB-C 受电口",
    summary: "USB-C 母座 + 两路 CC 下拉 4.7k（Rd）+ VBUS 串联肖特基防反接 + 入口去耦，充电器可正常识别。",
    roles: [
      { role: "j", prefix: "J", desc: "USB-C 母座" },
      { role: "rd1", prefix: "R", desc: "CC1 下拉" },
      { role: "rd2", prefix: "R", desc: "CC2 下拉" },
      { role: "d", prefix: "D", desc: "防反接二极管" },
      { role: "cin", prefix: "C", desc: "VBUS 入口去耦" },
    ],
    options: [
      { name: "vbus", type: "string", default: "VBUS", desc: "母座侧 VBUS 网络名" },
      { name: "vout", type: "string", default: "5V", desc: "二极管之后的受保护网络名" },
      { name: "vbusVoltage", type: "number", default: 5, desc: "VBUS 电压" },
      { name: "gnd", type: "string", default: "GND", desc: "地网络名" },
      { name: "cc1", type: "string", default: "CC1", desc: "CC1 网络名" },
      { name: "cc2", type: "string", default: "CC2", desc: "CC2 网络名" },
      { name: "dp", type: "string", default: "USB_DP", desc: "D+ 网络名" },
      { name: "dn", type: "string", default: "USB_DN", desc: "D- 网络名" },
    ],
    build(ctx) {
      const j = ctx.pick(
        "connector",
        "带 CC1/CC2 与 D± 的 USB-C 母座",
        (p) =>
          /usb[-_ ]?c|type[-_ ]?c/i.test(`${p.id} ${p.mpn}`) &&
          p.pins.some((x) => /^CC1$/i.test(x.name)) &&
          p.pins.some((x) => /^CC2$/i.test(x.name)),
      );
      const vbusV = ctx.num("vbusVoltage");
      const rd = ctx.resistor(4_700);
      const d = seriesDiode(ctx, vbusV);
      const cin = ctx.capacitor(100e-9, vbusV * 1.5);
      const [dA, dK] = ctx.leads(d);
      const [rdA, rdB] = ctx.leads(rd.part);
      const [cinA, cinB] = ctx.leads(cin.part);

      return {
        components: [
          comp("j", j),
          comp("rd1", rd.part, rd.value),
          comp("rd2", rd.part, rd.value),
          comp("d", d),
          comp("cin", cin.part, cin.value),
        ],
        nets: [
          // 母座 → 二极管阳极：这条网在 ERC030 里被认作「VBUS 已有保护」
          net(ctx.str("vbus"), "power", [
            ...ctx.pins(j, /^VBUS$/i).map((pin) => node("j", pin)),
            node("d", dA),
            node("cin", cinA),
          ], { voltage: vbusV }),
          net(ctx.str("vout"), "power", [node("d", dK)], { voltage: vbusV }),
          net(ctx.str("gnd"), "ground", [
            ...ctx.pins(j, /^(GND|SHIELD)$/i).map((pin) => node("j", pin)),
            node("rd1", rdB),
            node("rd2", rdB),
            node("cin", cinB),
          ]),
          net(ctx.str("cc1"), "signal", [node("j", ctx.pins(j, /^CC1$/i)[0]), node("rd1", rdA)]),
          net(ctx.str("cc2"), "signal", [node("j", ctx.pins(j, /^CC2$/i)[0]), node("rd2", rdA)]),
          net(ctx.str("dp"), "signal", ctx.pins(j, /^(D\+|DP\d*)$/i).map((pin) => node("j", pin))),
          net(ctx.str("dn"), "signal", ctx.pins(j, /^(D-|DN\d*)$/i).map((pin) => node("j", pin))),
        ],
      };
    },
  },

  {
    id: "ldo",
    title: "LDO 稳压",
    summary: "线性稳压器 + 输入/输出储能电容，EN 自动接到输入；按输出/输入电压选料。",
    roles: [
      { role: "u", prefix: "U", desc: "稳压器" },
      { role: "cin", prefix: "C", desc: "输入电容" },
      { role: "cout", prefix: "C", desc: "输出电容" },
    ],
    options: [
      { name: "vin", type: "string", default: "5V", desc: "输入网络名" },
      { name: "vinVoltage", type: "number", default: 5, desc: "输入电压" },
      { name: "voutRail", type: "string", default: "3V3", desc: "输出网络名" },
      { name: "vout", type: "number", default: 3.3, desc: "输出电压" },
      { name: "gnd", type: "string", default: "GND", desc: "地网络名" },
    ],
    build(ctx) {
      const vout = ctx.num("vout");
      const vinV = ctx.num("vinVoltage");
      const u = ctx.pick(
        "regulator",
        `输出 ${vout}V、输入 ${vinV}V 够用的稳压器`,
        (p) =>
          p.attrs?.vout !== undefined &&
          Math.abs(p.attrs.vout - vout) < 0.05 &&
          (p.attrs.vinMin ?? 0) <= vinV &&
          p.pins.some((x) => /^(VIN|IN)$/i.test(x.name)) &&
          p.pins.some((x) => /^(VOUT|OUT)$/i.test(x.name)),
      );
      const cin = ctx.capacitor(10e-6, vinV * 1.5);
      const cout = ctx.capacitor(10e-6, vout * 1.5);
      const [cinA, cinB] = ctx.leads(cin.part);
      const [coutA, coutB] = ctx.leads(cout.part);

      const vinNodes = ctx.pins(u, /^(VIN|IN)$/i).map((pin) => node("u", pin));
      // EN 悬空会让稳压器处于不确定状态，直接并到输入
      for (const pin of u.pins.filter((p) => /^(EN|SHDN)$/i.test(p.name))) vinNodes.push(node("u", pin.num));

      return {
        components: [comp("u", u), comp("cin", cin.part, cin.value), comp("cout", cout.part, cout.value)],
        nets: [
          net(ctx.str("vin"), "power", [...vinNodes, node("cin", cinA)], { voltage: vinV }),
          net(ctx.str("voutRail"), "power", [
            ...ctx.pins(u, /^(VOUT|OUT)$/i).map((pin) => node("u", pin)),
            node("cout", coutA),
          ], { voltage: vout }),
          net(ctx.str("gnd"), "ground", [
            ...ctx.pins(u, /^GND$/i).map((pin) => node("u", pin)),
            node("cin", cinB),
            node("cout", coutB),
          ]),
        ],
      };
    },
  },

  {
    id: "i2c-sensor",
    title: "I2C 接口",
    summary: "4 脚 I2C 排针（1=VCC / 2=SDA / 3=SCL / 4=GND）+ 两路 4.7k 上拉 + 去耦。",
    roles: [
      { role: "j", prefix: "J", desc: "I2C 排针" },
      { role: "rp1", prefix: "R", desc: "SDA 上拉" },
      { role: "rp2", prefix: "R", desc: "SCL 上拉" },
      { role: "c", prefix: "C", desc: "去耦电容" },
    ],
    options: [
      { name: "rail", type: "string", default: "3V3", desc: "上拉电源网络名" },
      { name: "railVoltage", type: "number", default: 3.3, desc: "上拉电源电压" },
      { name: "gnd", type: "string", default: "GND", desc: "地网络名" },
      { name: "sda", type: "string", default: "SDA", desc: "SDA 网络名" },
      { name: "scl", type: "string", default: "SCL", desc: "SCL 网络名" },
    ],
    build(ctx) {
      const j = ctx.pick("connector", "4 脚 I2C 排针", (p) => p.pins.length === 4);
      const rp = ctx.resistor(4_700);
      const c = ctx.capacitor(100e-9, ctx.num("railVoltage") * 1.5);
      const [rpA, rpB] = ctx.leads(rp.part);
      const [cA, cB] = ctx.leads(c.part);
      // 4 脚排针约定：1=VCC / 2=SDA / 3=SCL / 4=GND
      const [vcc, sda, scl, gndPin] = ["1", "2", "3", "4"].map((pin) => ctx.pinNum(j, pin));

      return {
        components: [
          comp("j", j),
          comp("rp1", rp.part, rp.value),
          comp("rp2", rp.part, rp.value),
          comp("c", c.part, c.value),
        ],
        nets: [
          net(ctx.str("rail"), "power", [node("j", vcc), node("rp1", rpA), node("rp2", rpA), node("c", cA)], {
            voltage: ctx.num("railVoltage"),
          }),
          net(ctx.str("sda"), "signal", [node("j", sda), node("rp1", rpB)]),
          net(ctx.str("scl"), "signal", [node("j", scl), node("rp2", rpB)]),
          net(ctx.str("gnd"), "ground", [node("j", gndPin), node("c", cB)]),
        ],
      };
    },
  },

  {
    id: "crystal",
    title: "无源晶振",
    summary: "晶振 + 两只按 CL 核算的负载电容；CL 未知时按 20pF 处理。",
    roles: [
      { role: "y", prefix: "Y", desc: "晶振" },
      { role: "c1", prefix: "C", desc: "XIN 负载电容" },
      { role: "c2", prefix: "C", desc: "XOUT 负载电容" },
    ],
    options: [
      { name: "mhz", type: "number", default: 8, desc: "晶振频率 MHz" },
      { name: "xin", type: "string", default: "OSC_IN", desc: "输入端网络名" },
      { name: "xout", type: "string", default: "OSC_OUT", desc: "输出端网络名" },
      { name: "gnd", type: "string", default: "GND", desc: "地网络名" },
    ],
    build(ctx) {
      const mhz = ctx.num("mhz");
      const y = ctx.pick(
        "crystal",
        `带 XIN/XOUT 引脚的 ${mhz}MHz 无源晶振`,
        (p) =>
          `${p.value ?? ""} ${p.desc ?? ""}`.includes(`${mhz}MHz`) &&
          p.pins.some((x) => /^XIN$/i.test(x.name)) &&
          p.pins.some((x) => /^XOUT$/i.test(x.name)),
      );
      const cl = y.attrs?.cl ?? 20e-12;
      // CL = C1*C2/(C1+C2) + 杂散(约 3pF)，两只等值时 C = 2*(CL - 杂散)
      const ideal = 2 * Math.max(cl - 3e-12, 5e-12);
      const cap = ctx.capacitor(ideal, 10);
      const [cA, cB] = ctx.leads(cap.part);

      return {
        components: [
          comp("y", y),
          comp("c1", cap.part, cap.value),
          comp("c2", cap.part, cap.value),
        ],
        nets: [
          net(ctx.str("xin"), "signal", [node("y", ctx.pins(y, /^XIN$/i)[0]), node("c1", cA)]),
          net(ctx.str("xout"), "signal", [node("y", ctx.pins(y, /^XOUT$/i)[0]), node("c2", cA)]),
          net(ctx.str("gnd"), "ground", [
            ...ctx.pins(y, /^GND$/i).map((pin) => node("y", pin)),
            node("c1", cB),
            node("c2", cB),
          ]),
        ],
      };
    },
  },

  {
    id: "reset",
    title: "复位电路",
    summary: "10k 上拉 + 100nF 对地 + 轻触按键，按键按下把复位脚拉到地。",
    roles: [
      { role: "r", prefix: "R", desc: "上拉电阻" },
      { role: "c", prefix: "C", desc: "复位电容" },
      { role: "sw", prefix: "SW", desc: "复位按键" },
    ],
    options: [
      { name: "net", type: "string", default: "NRST", desc: "复位网络名" },
      { name: "rail", type: "string", default: "3V3", desc: "上拉电源网络名" },
      { name: "railVoltage", type: "number", default: 3.3, desc: "上拉电源电压" },
      { name: "gnd", type: "string", default: "GND", desc: "地网络名" },
      { name: "button", type: "boolean", default: true, desc: "是否带按键" },
    ],
    build(ctx) {
      const r = ctx.resistor(10_000);
      const c = ctx.capacitor(100e-9, 10);
      const [rA, rB] = ctx.leads(r.part);
      const [cA, cB] = ctx.leads(c.part);
      const withButton = ctx.bool("button");

      const resetNodes = [node("r", rB), node("c", cA)];
      const gndNodes = [node("c", cB)];
      const components = [comp("r", r.part, r.value), comp("c", c.part, c.value)];

      if (withButton) {
        const sw = ctx.pick(
          ["ic", "connector"],
          "轻触复位按键",
          (p) => /轻触|按键|switch|button|ts-1187|pts/i.test(`${p.id} ${p.mpn} ${p.desc ?? ""}`) && p.pins.length >= 2,
        );
        const [swA, swB] = ctx.leads(sw);
        components.push(comp("sw", sw));
        resetNodes.push(node("sw", swA));
        gndNodes.push(node("sw", swB));
      }

      return {
        components,
        nets: [
          net(ctx.str("net"), "signal", resetNodes),
          net(ctx.str("rail"), "power", [node("r", rA)], { voltage: ctx.num("railVoltage") }),
          net(ctx.str("gnd"), "ground", gndNodes),
        ],
      };
    },
  },

  {
    id: "led",
    title: "LED 指示",
    summary: "限流电阻 + LED，限流值按供电电压与目标电流反算，从库里挑最接近的阻值。",
    roles: [
      { role: "led", prefix: "LED", desc: "指示灯" },
      { role: "r", prefix: "R", desc: "限流电阻" },
    ],
    options: [
      { name: "supply", type: "string", default: "3V3", desc: "供电网络名（接电阻一侧）" },
      { name: "voltage", type: "number", default: 3.3, desc: "供电电压" },
      { name: "drive", type: "string", default: "GPIO", desc: "控制网络名（接 LED 阴极，低电平点亮）" },
      { name: "current", type: "number", default: 5, desc: "目标电流 mA" },
    ],
    build(ctx) {
      const led = ctx.pick(
        "led",
        "带 A/K 引脚的 LED",
        (p) => p.pins.some((x) => /^A$/i.test(x.name)) && p.pins.some((x) => /^K$/i.test(x.name)),
      );
      const vf = led.attrs?.vf ?? 2.0;
      const v = ctx.num("voltage");
      const amp = Math.max(ctx.num("current"), 0.1) / 1000;
      const r = ctx.resistor(Math.max((v - vf) / amp, 10));
      const [rA, rB] = ctx.leads(r.part);
      const anode = ctx.pins(led, /^A$/i)[0];
      const cathode = ctx.pins(led, /^K$/i)[0];

      return {
        components: [comp("led", led), comp("r", r.part, r.value)],
        nets: [
          net(ctx.str("supply"), "power", [node("r", rA)], { voltage: v }),
          // 电阻与 LED 之间的中间节点只在本页有意义，不写成全局网标
          net(`${ctx.str("supply")}_LED`, "signal", [node("r", rB), node("led", anode)], { local: true }),
          net(ctx.str("drive"), "signal", [node("led", cathode)]),
        ],
      };
    },
  },

  {
    id: "swd",
    title: "SWD 调试口",
    summary: "4 脚 SWD 排针：1=VCC / 2=SWDIO / 3=SWCLK / 4=GND。",
    roles: [{ role: "j", prefix: "J", desc: "调试排针" }],
    options: [
      { name: "vcc", type: "string", default: "3V3", desc: "调试电源网络名" },
      { name: "vccVoltage", type: "number", default: 3.3, desc: "调试电源电压" },
      { name: "gnd", type: "string", default: "GND", desc: "地网络名" },
      { name: "swdio", type: "string", default: "SWDIO", desc: "SWDIO 网络名" },
      { name: "swclk", type: "string", default: "SWCLK", desc: "SWCLK 网络名" },
    ],
    build(ctx) {
      const j = ctx.pick("connector", "4 脚 SWD 排针", (p) => p.pins.length === 4);
      // 4 脚排针约定：1=VCC / 2=SWDIO / 3=SWCLK / 4=GND
      const [vcc, swdio, swclk, gnd] = ["1", "2", "3", "4"].map((pin) => ctx.pinNum(j, pin));
      return {
        components: [comp("j", j)],
        nets: [
          net(ctx.str("vcc"), "power", [node("j", vcc)], { voltage: ctx.num("vccVoltage") }),
          net(ctx.str("swdio"), "signal", [node("j", swdio)]),
          net(ctx.str("swclk"), "signal", [node("j", swclk)]),
          net(ctx.str("gnd"), "ground", [node("j", gnd)]),
        ],
      };
    },
  },
];

const INDEX = new Map(TEMPLATES.map((t) => [t.id, t]));

export function getTemplateDef(id: string): TemplateDef | undefined {
  return INDEX.get(id);
}

export function templateIds(): string[] {
  return TEMPLATES.map((t) => t.id);
}
