import fs from "node:fs/promises";
import crypto from "node:crypto";

// 心跳读者只能看到完整记录，不能把并发写入中的半截JSON误判为身份失效。
export async function writeMarker(file, value) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(value));
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }); }
}
