import { z } from "zod";

/**
 * 总线对象的声明式描述：I2C / SPI / UART。
 *
 * 它属于 IR 的语义层，不影响连线本身：
 * - 展开阶段只补 I2C 上拉（src/bus/expand.ts）；
 * - 地址、接线、电平、上升时间交给 checkBuses 检查（src/bus/check.ts）。
 *
 * 单独成文件，保持 leaf（只依赖 zod），避免 schema 与 bus/ 循环 import。
 */

export const BusMemberSchema = z.object({
  /** 成员位号，必须是设计里真实存在的器件 */
  ref: z.string().min(1),
  /** I2C 从机 7 位地址：60 或 "0x3C" */
  address: z.union([z.number(), z.string()]).optional(),
  /** 该成员的工作电源网络名，用于电平检查 */
  vdd: z.string().optional(),
  /** SPI 片选网络名 */
  cs: z.string().optional(),
});
export type BusMember = z.infer<typeof BusMemberSchema>;

export const I2cBusSchema = z.object({
  type: z.literal("i2c"),
  /** 仅用于报错定位与展示 */
  id: z.string().optional(),
  /** 多页设计里只是标注；总线跨页靠同名网络合并 */
  sheet: z.string().optional(),
  sda: z.string().default("SDA"),
  scl: z.string().default("SCL"),
  /** 上拉电源网络名 */
  rail: z.string().default("3V3"),
  /** 自动补的上拉阻值（Ω）；false 表示不自动补 */
  pullup: z.union([z.number().positive(), z.literal(false)]).default(4700),
  /** 总线速率 Hz，用于上升时间核算 */
  speed: z.number().positive().default(400000),
  members: z.array(BusMemberSchema).default([]),
});
export type I2cBus = z.infer<typeof I2cBusSchema>;

export const SpiBusSchema = z.object({
  type: z.literal("spi"),
  id: z.string().optional(),
  sheet: z.string().optional(),
  sck: z.string().default("SPI_SCK"),
  mosi: z.string().default("SPI_MOSI"),
  miso: z.string().default("SPI_MISO"),
  /** 额外的片选网络名清单 */
  cs: z.array(z.string()).default([]),
  members: z.array(BusMemberSchema).default([]),
});
export type SpiBus = z.infer<typeof SpiBusSchema>;

export const UartBusSchema = z.object({
  type: z.literal("uart"),
  id: z.string().optional(),
  sheet: z.string().optional(),
  tx: z.string().default("UART_TX"),
  rx: z.string().default("UART_RX"),
  members: z.array(BusMemberSchema).default([]),
});
export type UartBus = z.infer<typeof UartBusSchema>;

export const BusSchema = z.discriminatedUnion("type", [I2cBusSchema, SpiBusSchema, UartBusSchema]);
export type Bus = z.infer<typeof BusSchema>;

/** 7 位 I2C 地址的合法范围（0x08~0x77，避开保留地址） */
export const I2C_ADDR_MIN = 0x08;
export const I2C_ADDR_MAX = 0x77;
