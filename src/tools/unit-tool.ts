import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

/**
 * Unit conversion tool.
 *
 * Pure, deterministic conversions (no network). Covers the common categories
 * an assistant actually gets asked for: length, mass/weight, area, volume,
 * temperature, data size, speed, time, and energy. Each category is defined by
 * a single canonical base; converting X → Y goes X→base→Y, which keeps the
 * table small and correct.
 *
 * Temperature is the one non-linear case and is handled with explicit formulas.
 */

type UnitDef = { name: string; aliases: string[]; factor: number }; // value_in_base = v * factor
type Category = { name: string; units: UnitDef[]; description: string };

const CATEGORIES: Record<string, Category> = {
  length: {
    name: '长度',
    description: 'meter (m) as base',
    units: [
      { name: 'millimeter', aliases: ['mm', '毫米'], factor: 0.001 },
      { name: 'centimeter', aliases: ['cm', '厘米'], factor: 0.01 },
      { name: 'meter', aliases: ['m', '米'], factor: 1 },
      { name: 'kilometer', aliases: ['km', '千米', '公里'], factor: 1000 },
      { name: 'inch', aliases: ['in', '英寸'], factor: 0.0254 },
      { name: 'foot', aliases: ['ft', '英尺'], factor: 0.3048 },
      { name: 'yard', aliases: ['yd', '码'], factor: 0.9144 },
      { name: 'mile', aliases: ['mi', 'mile', '英里'], factor: 1609.344 },
    ],
  },
  mass: {
    name: '质量/重量',
    description: 'kilogram (kg) as base',
    units: [
      { name: 'milligram', aliases: ['mg', '毫克'], factor: 1e-6 },
      { name: 'gram', aliases: ['g', '克'], factor: 0.001 },
      { name: 'kilogram', aliases: ['kg', '公斤', '千克', '千克'], factor: 1 },
      { name: 'metric_ton', aliases: ['t', 'ton', '吨'], factor: 1000 },
      { name: 'pound', aliases: ['lb', 'lbs', '磅'], factor: 0.45359237 },
      { name: 'ounce', aliases: ['oz', '盎司'], factor: 0.028349523125 },
    ],
  },
  area: {
    name: '面积',
    description: 'square meter (m²) as base',
    units: [
      { name: 'square_meter', aliases: ['m2', 'm²', '平方米'], factor: 1 },
      { name: 'hectare', aliases: ['ha', '公顷'], factor: 10000 },
      { name: 'square_kilometer', aliases: ['km2', 'km²', '平方千米'], factor: 1e6 },
      { name: 'square_foot', aliases: ['ft2', 'ft²', '平方英尺'], factor: 0.09290304 },
      { name: 'acre', aliases: ['ac', '英亩'], factor: 4046.8564224 },
    ],
  },
  volume: {
    name: '体积/容积',
    description: 'liter (L) as base',
    units: [
      { name: 'milliliter', aliases: ['ml', 'mL', '毫升'], factor: 0.001 },
      { name: 'liter', aliases: ['l', 'L', '升'], factor: 1 },
      { name: 'cubic_meter', aliases: ['m3', 'm³', '立方米'], factor: 1000 },
      { name: 'us_gallon', aliases: ['gal', 'gallon', '美制加仑'], factor: 3.785411784 },
      { name: 'us_ounce', aliases: ['floz', 'fluid_ounce', '液盎司'], factor: 0.0295735295625 },
      { name: 'us_cup', aliases: ['cup', '杯'], factor: 0.2365882365 },
    ],
  },
  data: {
    name: '数据量',
    description: 'byte (B) as base (decimal, 1000-based)',
    units: [
      { name: 'bit', aliases: ['bits', '比特'], factor: 0.125 },
      { name: 'byte', aliases: ['byte', 'bytes', '字节'], factor: 1 },
      { name: 'kilobyte', aliases: ['kb', 'kib', '千字节'], factor: 1000 },
      { name: 'megabyte', aliases: ['mb', 'mib', '兆字节', '兆'], factor: 1e6 },
      { name: 'gigabyte', aliases: ['gb', 'gib', '吉字节', 'gb'], factor: 1e9 },
      { name: 'terabyte', aliases: ['tb', 'tib', '太字节', 'tb'], factor: 1e12 },
      { name: 'petabyte', aliases: ['pb', 'pib', '拍字节'], factor: 1e15 },
    ],
  },
  speed: {
    name: '速度',
    description: 'meters per second (m/s) as base',
    units: [
      { name: 'm_per_s', aliases: ['mps', 'm/s', '米每秒'], factor: 1 },
      { name: 'km_per_h', aliases: ['kmh', 'km/h', '公里每小时'], factor: 1 / 3.6 },
      { name: 'mph', aliases: ['mile_per_hour', '英里每小时'], factor: 0.44704 },
      { name: 'knot', aliases: ['kt', '节'], factor: 0.514444444 },
    ],
  },
  time: {
    name: '时间',
    description: 'second (s) as base',
    units: [
      { name: 'millisecond', aliases: ['ms', '毫秒'], factor: 0.001 },
      { name: 'second', aliases: ['s', 'sec', '秒'], factor: 1 },
      { name: 'minute', aliases: ['min', '分钟'], factor: 60 },
      { name: 'hour', aliases: ['h', 'hr', '小时'], factor: 3600 },
      { name: 'day', aliases: ['d', '天', '日'], factor: 86400 },
      { name: 'week', aliases: ['wk', '周', '星期'], factor: 604800 },
    ],
  },
  energy: {
    name: '能量',
    description: 'joule (J) as base',
    units: [
      { name: 'joule', aliases: ['j', '焦耳'], factor: 1 },
      { name: 'kilojoule', aliases: ['kj', '千焦'], factor: 1000 },
      { name: 'calorie', aliases: ['cal', '卡路里', '千卡'], factor: 4.184 },
      { name: 'kilocalorie', aliases: ['kcal', '大卡'], factor: 4184 },
      { name: 'watt_hour', aliases: ['wh', '瓦时'], factor: 3600 },
      { name: 'kilowatt_hour', aliases: ['kwh', '度', '千瓦时'], factor: 3.6e6 },
    ],
  },
};

/** Special-case temperature (Celsius / Fahrenheit / Kelvin). */
const TEMP_UNITS = new Set(['celsius', 'fahrenheit', 'kelvin', '°c', '°f', '°k', '摄氏', '华氏', '开尔文']);

function norm(s: string): string {
  return s.trim().toLowerCase();
}

function toCelsius(v: number, u: string): number {
  switch (u) {
    case 'fahrenheit': case '°f': case '华氏': return (v - 32) * 5 / 9;
    case 'kelvin': case '°k': case '开尔文': return v - 273.15;
    default: return v; // celsius
  }
}
function fromCelsius(c: number, u: string): number {
  switch (u) {
    case 'fahrenheit': case '°f': case '华氏': return c * 9 / 5 + 32;
    case 'kelvin': case '°k': case '开尔文': return c + 273.15;
    default: return c;
  }
}

function findUnit(cat: Category, input: string): UnitDef | null {
  const n = norm(input);
  for (const u of cat.units) {
    if (u.name === n || u.aliases.some((a) => norm(a) === n)) return u;
  }
  return null;
}

function fmtNum(x: number): string {
  if (!Number.isFinite(x)) return String(x);
  if (x === 0) return '0';
  const abs = Math.abs(x);
  if (abs >= 1e12 || abs < 1e-9) return x.toExponential(4);
  return String(Math.round(x * 1e6) / 1e6);
}

export const unitTool = createTool({
  id: 'unit',
  title: 'Unit Conversion',
  description:
    'Convert a numeric value between units. Supports categories: length, mass, area, volume, ' +
    'data (byte/KB/MB/GB/TB), speed, time, energy, and temperature (C/F/K). Unit names are ' +
    'case-insensitive and accept common abbreviations (km, m, g, kg, l, ml, gb, mph, celsius …). ' +
    'Use for any "X 公里是多少英里 / 80kg 等于几磅 / 32GB 是几 MB / 100°F 是几℃" style request. ' +
    'Returns the converted value plus the category so you can present it cleanly.',
  inputSchema: z.object({
    value: z.number().describe('The number to convert'),
    from: z.string().describe('Source unit (e.g. km, kg, gb, celsius)'),
    to: z.string().describe('Target unit (e.g. mi, lb, mb, fahrenheit)'),
  }),
  outputSchema: z.object({
    value: z.number(),
    from: z.string(),
    to: z.string(),
    category: z.string(),
    result: z.number(),
    display: z.string(),
  }),
  execute: async ({ value, from, to }) => {
    const f = norm(from);
    const t = norm(to);

    // Temperature (non-linear) — handle first so it isn't constrained to a category.
    if (TEMP_UNITS.has(f) || TEMP_UNITS.has(t)) {
      const c = toCelsius(value, f);
      const r = fromCelsius(c, t);
      const catName = '温度';
      return {
        value, from, to, category: catName,
        result: Math.round(r * 1e6) / 1e6,
        display: `${fmtNum(value)} ${from} = ${fmtNum(r)} ${to}`,
      };
    }

    // Linear categories.
    let done: { value: number; from: string; to: string; category: string; result: number; display: string } | null = null;
    for (const cat of Object.values(CATEGORIES)) {
      const fu = findUnit(cat, f);
      const tu = findUnit(cat, t);
      if (!fu || !tu) continue;
      const base = value * fu.factor;
      const r = base / tu.factor;
      done = {
        value, from, to, category: cat.name,
        result: Math.round(r * 1e6) / 1e6,
        display: `${fmtNum(value)} ${from} = ${fmtNum(r)} ${to}`,
      };
      break;
    }
    if (done) return done;

    // Not found — surface a helpful error listing what's available.
    throw new Error(
      `无法换算 ${from} → ${to}。可用类别：${Object.values(CATEGORIES).map((c) => c.name).join('、')}（温度另支持 摄氏/华氏/开尔文）。` +
        ` 请检查单位名是否正确，例如 km/mi、kg/lb、gb/mb、celsius/fahrenheit。`,
    );
  },
});
