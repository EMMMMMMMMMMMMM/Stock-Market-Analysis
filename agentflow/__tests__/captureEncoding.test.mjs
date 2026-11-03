import { test } from "vitest";
import assert from "node:assert/strict";
import { runCapture } from "../agents.mjs";

test("命令标准输出和错误输出的中文跨字节分段时保持原文，避免版本指纹随机漂移", async () => {
  const text = "版本核查：中文差异与完整证据";
  const script = `
const data = Buffer.from(${JSON.stringify(text)});
process.stdout.write(data.subarray(0, 1));
process.stderr.write(data.subarray(0, 2));
setTimeout(() => {
  process.stdout.write(data.subarray(1));
  process.stderr.write(data.subarray(2));
}, 80);
`;
  const result = await runCapture(process.execPath, ["-e", script], { cwd: process.cwd() });
  assert.equal(result.code, 0);
  assert.equal(result.stdout, text);
  assert.equal(result.stderr, text);
});
