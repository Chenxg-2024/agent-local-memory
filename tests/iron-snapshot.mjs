// T06：铁律块会话快照落盘 —— 重启恢复、读失败沿用、容量上限、损坏容错。
// 全部在临时目录内完成，不碰真实数据目录。
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __olmTestHooks as h } from "../local-memory.ts";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

check("saveIronSnapshot 已导出", typeof h.saveIronSnapshot === "function");
check("loadIronSnapshot 已导出", typeof h.loadIronSnapshot === "function");

if (typeof h.saveIronSnapshot === "function" && typeof h.loadIronSnapshot === "function") {
  const dir = mkdtempSync(join(tmpdir(), "am-iron-"));
  check("无快照时返回 null", h.loadIronSnapshot("sess-a", dir) === null);

  h.saveIronSnapshot("sess-a", { sig: "sig1", text: "铁律文本-A", count: 3 }, dir);
  const got = h.loadIronSnapshot("sess-a", dir);
  check("落盘后可恢复", got && got.text === "铁律文本-A" && got.sig === "sig1" && got.count === 3);

  h.saveIronSnapshot("sess-a", { sig: "sig2", text: "铁律文本-B", count: 4 }, dir);
  check("覆盖更新", h.loadIronSnapshot("sess-a", dir).text === "铁律文本-B");

  h.saveIronSnapshot("sess-b", { sig: "sig1", text: "B 会话", count: 1 }, dir);
  check("会话隔离", h.loadIronSnapshot("sess-a", dir).text !== h.loadIronSnapshot("sess-b", dir).text);

  // 容量：写 300 个，快照目录内文件 ≤ 256
  for (let i = 0; i < 300; i++) h.saveIronSnapshot("bulk-" + i, { sig: "s", text: "t" + i, count: 1 }, dir);
  const snapDir = join(dir, "iron-snap");
  const n = readdirSync(snapDir).filter((f) => f.endsWith(".json")).length;
  check("容量上限 256", n > 0 && n <= 256, "files=" + n);

  // 损坏文件 → null，不抛
  h.saveIronSnapshot("broken-session", { sig: "s", text: "x", count: 1 }, dir);
  const brokenFile = readdirSync(snapDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => join(snapDir, f))
    .find((p) => {
      try {
        return readFileSync(p, "utf8").indexOf("broken-session") >= 0;
      } catch {
        return false;
      }
    });
  if (brokenFile) {
    writeFileSync(brokenFile, "{not-json", "utf8");
    check("损坏文件返回 null", h.loadIronSnapshot("broken-session", dir) === null);
  } else {
    check("损坏文件返回 null（跳过：找不到目标文件）", false);
  }
}

console.log(fail ? "IRON SNAPSHOT FAIL(" + fail + ")" : "IRON SNAPSHOT OK");
process.exit(fail ? 1 : 0);
