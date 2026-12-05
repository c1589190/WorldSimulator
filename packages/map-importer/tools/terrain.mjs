import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { readBitmap } from "../dist/bmp.js";

const [substratePath, source, reference] = process.argv.slice(2);
if (!substratePath || !source) throw new Error("用法为 terrain.mjs 底板JSON 地图源目录 [旧版地理参考JSON]");
const map = JSON.parse(readFileSync(substratePath, "utf8"));
const borders = readBitmap(join(source, "provinces.bmp"), 24);
const heights = readBitmap(join(source, "heightmap.bmp"), 8);
const { width, height } = map;
if ([borders, heights].some(bitmap => bitmap.width !== width || bitmap.height !== height)) {
  throw new Error("位图尺寸与编译底板不匹配");
}

const palette = {
  plains: [149, 160, 117], forest: [102, 128, 87], hills: [141, 145, 103], mountain: [145, 137, 120],
  desert: [184, 157, 106], marsh: [114, 136, 113], urban: [156, 147, 129], jungle: [91, 122, 82],
};
const classes = new Map(map.provinces.map(province => [province.rgb, province.kind === "sea" ? 1 : province.kind === "lake" ? 2 :
  palette[province.terrain] ?? palette.plains]));
const scan = width * 3 + 1;
const pixels = Buffer.alloc(scan * height);
const cap = (value, max) => Math.max(0, Math.min(value, max));

for (let y = 0; y < height; y++) {
  const north = Math.max(0, y - 2);
  const south = Math.min(height - 1, y + 2);
  for (let x = 0; x < width; x++) {
    const rgb = borders.valueAt(x, y);
    const kind = classes.get(rgb);
    if (!kind) throw new Error("省份位图与编译底板颜色不匹配 " + rgb);
    const color = kind === 1 ? [49, 82, 99] : kind === 2 ? [77, 118, 133] : kind;
    const altitude = heights.valueAt(x, y);
    const gradient = heights.valueAt(Math.max(0, x - 2), north) - heights.valueAt(Math.min(width - 1, x + 2), south);
    const relief = typeof kind === "number" ? Math.sin(y / 465) * 4
      : Math.tanh(gradient * 0.16) * 32 + cap((altitude - 100) / 90, 1) ** 1.4 * 38;
    const grain = ((Math.imul(x, 73856093) ^ Math.imul(y, 19349663)) & 7) - 3;
    const start = y * scan + x * 3 + 1;
    for (let channel = 0; channel < 3; channel++) pixels[start + channel] = cap(color[channel] + relief + grain * .45, 255);
  }
}

function markRiver(x, y, weight) {
  if (x < 0 || y < 0 || x >= width || y >= height) return;
  const at = y * scan + x * 3 + 1;
  const water = [81, 120, 140];
  for (let channel = 0; channel < 3; channel++) pixels[at + channel] = pixels[at + channel] * (1 - weight) + water[channel] * weight;
}

if (reference) {
  const geo = JSON.parse(readFileSync(reference, "utf8"));
  if (geo.width !== width || geo.height !== height) throw new Error("河道参考与编译底板尺寸不匹配");
  for (const river of geo.rivers?.lines ?? []) {
    for (let i = 1; i < river.points.length; i++) {
      const a = river.points[i - 1];
      const b = river.points[i];
      const count = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y));
      for (let step = 0; step <= count; step++) {
        const share = count ? step / count : 0;
        const x = Math.floor(a.x + (b.x - a.x) * share);
        const y = Math.floor(a.y + (b.y - a.y) * share);
        markRiver(x, y, .82);
        if (river.width >= 5) markRiver(x + 1, y, .55);
      }
    }
  }
}

const crcTable = Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  return value;
});

function pngChunk(type, content) {
  const result = Buffer.alloc(content.length + 12);
  result.writeUInt32BE(content.length, 0);
  result.write(type, 4, "ascii");
  content.copy(result, 8);
  let crc = 0xffffffff;
  for (let index = 4; index < result.length - 4; index++) crc = (crc >>> 8) ^ crcTable[(crc ^ result[index]) & 255];
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4);
  return result;
}

const header = Buffer.alloc(13);
header.writeUInt32BE(width, 0);
header.writeUInt32BE(height, 4);
header[8] = 8;
header[9] = 2;
const target = join(dirname(substratePath), "terrain.png");
writeFileSync(target, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk("IHDR", header),
  pngChunk("IDAT", deflateSync(pixels)), pngChunk("IEND", Buffer.alloc(0))]));
console.log(target);
