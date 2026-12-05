import { readFileSync } from "node:fs";
import { basename } from "node:path";

interface Bitmap {
  readonly width: number;
  readonly height: number;
  readonly valueAt: (x: number, y: number) => number;
}

export function readBitmap(path: string, depth: 8 | 24): Bitmap {
  const file = readFileSync(path);
  const label = basename(path);
  if (file.length < 54 || file.toString("ascii", 0, 2) !== "BM") {
    throw new Error(`${label} 不是完整的 BMP 文件`);
  }
  const offset = file.readUInt32LE(10);
  const headerSize = file.readUInt32LE(14);
  const width = file.readInt32LE(18);
  const signedHeight = file.readInt32LE(22);
  const height = Math.abs(signedHeight);
  const stride = Math.ceil((width * depth) / 32) * 4;
  if (
    headerSize < 40 || offset < 14 + headerSize || width <= 0 || height <= 0 ||
    file.readUInt16LE(26) !== 1 || file.readUInt16LE(28) !== depth ||
    file.readUInt32LE(30) !== 0 || offset + stride * height > file.length
  ) {
    throw new Error(`${label} 须为完整的未压缩 ${depth} 位 BMP`);
  }
  const bytesPerPixel = depth / 8;
  return {
    width,
    height,
    valueAt(x, y) {
      const row = signedHeight < 0 ? y : height - 1 - y;
      const index = offset + row * stride + x * bytesPerPixel;
      if (depth === 8) return file[index]!;
      return file[index]! | (file[index + 1]! << 8) | (file[index + 2]! << 16);
    },
  };
}
