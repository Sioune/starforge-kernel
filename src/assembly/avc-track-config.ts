import { open, type FileHandle } from "node:fs/promises";

type Box = { type: string; data: number; end: number };
async function readAt(file: FileHandle, offset: number, length: number) {
  const bytes = Buffer.alloc(length);
  const result = await file.read(bytes, 0, length, offset);
  if (result.bytesRead !== length) throw new Error("正式成片 MP4 文件头不完整");
  return bytes;
}
async function avcConfiguration(file: FileHandle) {
  const size = (await file.stat()).size;
  let visited = 0;
  const configs: number[] = [];
  const walk = async (start: number, end: number) => {
    for (let offset = start; offset < end;) {
      if (++visited > 10_000 || end - offset < 8) throw new Error("正式成片 MP4 文件头结构异常");
      const head = await readAt(file, offset, Math.min(16, end - offset));
      let length = head.readUInt32BE(0), headerSize = 8;
      if (length === 1) {
        if (head.length < 16) throw new Error("正式成片 MP4 扩展文件头不完整");
        const wide = head.readBigUInt64BE(8);
        if (wide > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("正式成片 MP4 文件头长度异常");
        length = Number(wide); headerSize = 16;
      } else if (length === 0) length = end - offset;
      if (length < headerSize || length > end - offset) throw new Error("正式成片 MP4 文件头越界");
      const box: Box = { type: head.toString("ascii", 4, 8), data: offset + headerSize, end: offset + length };
      if (["moov", "trak", "mdia", "minf", "stbl"].includes(box.type)) await walk(box.data, box.end);
      else if (box.type === "stsd") {
        if (box.end - box.data < 8) throw new Error("正式成片 MP4 轨道描述不完整");
        await walk(box.data + 8, box.end); // full-box flags and entry count
      } else if (["avc1", "avc3"].includes(box.type)) {
        if (box.end - box.data < 78) throw new Error("正式成片 MP4 视频描述不完整");
        await walk(box.data + 78, box.end); // VisualSampleEntry fields
      } else if (box.type === "avcC") {
        if (box.end - box.data < 7) throw new Error("正式成片 AVC 解码配置不完整");
        configs.push(box.data);
      }
      offset = box.end;
    }
  };
  await walk(0, size);
  if (configs.length !== 1) throw new Error("正式成片需要唯一的 AVC 视频解码配置");
  const offset = configs[0], bytes = await readAt(file, offset, 4);
  if (bytes[0] !== 1) throw new Error("正式成片 AVC 解码配置版本不支持");
  return { offset, bytes };
}

/**
 * An avc3 track can carry later SPS/PPS in-band. FFmpeg's concat mux takes
 * avcC from the first segment, which can understate the lossless packaging's
 * High444 requirements. Windows then keeps a High-only hardware decoder and
 * silently corrupts the preview. Declare the whole track's requirements,
 * changing only the three container bytes, never SPS/PPS, pictures or clocks.
 */
export async function declareAvcTrackRequirements(output: string, segments: string[]) {
  const requirements: Buffer[] = [];
  for (const path of segments) {
    const file = await open(path, "r");
    try { requirements.push((await avcConfiguration(file)).bytes); } finally { await file.close(); }
  }
  if (!requirements.some(bytes => bytes[1] === 244)) return;
  const declaration = Buffer.from([244, requirements.reduce((flags, bytes) => flags & bytes[2], 255),
    Math.max(...requirements.map(bytes => bytes[3]))]);
  const file = await open(output, "r+");
  try {
    const config = await avcConfiguration(file);
    if (!config.bytes.subarray(1).equals(declaration)) {
      const result = await file.write(declaration, 0, declaration.length, config.offset + 1);
      if (result.bytesWritten !== declaration.length) throw new Error("正式成片解码等级声明写入不完整");
    }
  } finally { await file.close(); }
}
