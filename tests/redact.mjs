// 脱敏：规则命中、不误伤、三档、写入/导入/恢复继承、去重稳定
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { redactText } from "../engine/redact.mjs";
import { importMemories } from "../engine/importer.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const K1 = "sk-" + "abcdefghijklmnop123456";
const K2 = "sk-" + "zyxwvutsrqponmlk654321";
const BEARER = "Bearer " + "abcdefghijklmnopqrstuvwx";
const DB = "postgres://user:" + "pw123456" + "@db.local/app";
const ARG = "api_key=" + "abcdef1234567890";
const PK = ["-----BEGIN", "RSA", "PRIVATE", "KEY-----", "MIIEow", "-----END", "RSA", "PRIVATE", "KEY-----"].join(" ");

const a = redactText("use " + K1 + " to call", "balanced");
check("API key 被替换", a.text.includes("[REDACTED:API_KEY]") && !a.text.includes(K1), a.text);

const b = redactText("header " + BEARER, "balanced");
check("Bearer 被替换", b.text.includes("Bearer [REDACTED:TOKEN]") && !b.text.includes("abcdefghijklmnopqrstuvwx"), b.text);

const c = redactText("run with " + DB, "balanced");
check("连接串密码被替换", c.text.includes(":[REDACTED:PASSWORD]@") && !c.text.includes("pw123456"), c.text);

const d = redactText(ARG, "balanced");
check("api_key= 被替换", d.text.includes("api_key=[REDACTED:TOKEN]") && !d.text.includes("abcdef1234567890"), d.text);

const e = redactText(PK, "balanced");
check("私钥块被替换", e.text.includes("[REDACTED:PRIVATE_KEY]") && !e.text.includes("MIIEow"), e.text);

const path = "D:\\work\\proj\\src\\index.ts";
const p = redactText(path, "strict");
check("路径不被误伤", p.text === path, p.text);

const hash = "commit 4a257924d5691850 and id mem:u_50a8a8902a96984c";
check("hash/id 不被误伤", redactText(hash, "strict").text === hash, redactText(hash, "strict").text);

const strictMail = redactText("mail me a@b.com ip 192.168.1.20", "strict");
check("strict 替换邮箱/内网 IP", strictMail.text.includes("[REDACTED:EMAIL]") && strictMail.text.includes("[REDACTED:IP]"), strictMail.text);

const off = redactText("use " + K1, "off");
check("off 不替换", off.text.includes(K1), off.text);

// engine integration
const dataDir = mkdtempSync(join(tmpdir(), "am-red-data-"));
const projectDir = mkdtempSync(join(tmpdir(), "am-red-proj-"));
const mem = openMemory({ projectDir, dataDir });

const r1 = await mem.add({ text: "deploy with " + K1, kind: "note" });
check("add 返回 redacted 标记", r1.redacted === true && r1.rules.includes("openai_key"), JSON.stringify(r1.rules));

const list = await mem.list({ limit: 10 });
const stored = list.items.find((x) => x.id === r1.id);
check("存储中不含原密钥", stored && stored.text.includes("[REDACTED:API_KEY]") && !stored.text.includes(K1), stored && stored.text);

const r2 = await mem.add({ text: "deploy with " + K2, kind: "note" });
check("不同密钥脱敏后同一条（去重稳定）", r2.id === r1.id && r2.skipped === true, r2.id);

await mem.config({ apply: { redact: "off" } });
const r3 = await mem.add({ text: "raw " + K2, kind: "note" });
const l3 = await mem.list({ limit: 10 });
const s3 = l3.items.find((x) => x.id === r3.id);
check("redact=off 时保留原文", s3 && s3.text.includes(K2), s3 && s3.text);

const raw = [{ source: "pi", text: "import " + K1, ts: Date.now() }];
await mem.config({ apply: { redact: "balanced" } });
const st = await importMemories(mem, raw, {});
const l4 = await mem.list({ limit: 20 });
const imported = l4.items.find((x) => x.text.includes("import "));
check("导入路径继承脱敏", st.written === 1 && imported && !imported.text.includes(K1) && imported.text.includes("[REDACTED:API_KEY]"), JSON.stringify({ w: st.written, t: imported && imported.text }));

await mem.replaceAll([{ id: "mem:restore-test", text: "restore " + K1 }]);
const l5 = await mem.list({ limit: 20 });
const restored = l5.items.find((x) => x.id === "mem:restore-test");
check("恢复路径继承脱敏", restored && restored.text.includes("[REDACTED:API_KEY]") && !restored.text.includes(K1), restored && restored.text);

// 历史扫描/批量脱敏
await mem.add({ text: "legacy raw " + K1, kind: "note", dedupeKey: "legacy-raw-1" });
await mem.store.set("mem:legacy-raw-1", { ...(await mem.store.get("mem:legacy-raw-1")), text: "legacy raw " + K1 });
await mem.config({ apply: { redact: "balanced" } });
const scan = await mem.redactAll({ dryRun: true });
check("redactAll 扫描发现历史秘密", scan.changed >= 1 && scan.dryRun === true, JSON.stringify({ scanned: scan.scanned, changed: scan.changed }));
const fixed = await mem.redactAll({ dryRun: false });
const fixedRec = await mem.store.get("mem:legacy-raw-1");
check("redactAll 批量脱敏成功", fixed.changed >= 1 && fixedRec.text.includes("[REDACTED:API_KEY]") && !fixedRec.text.includes(K1), JSON.stringify({ changed: fixed.changed, text: fixedRec.text }));

mem.flush();
console.log(fail === 0 ? "\nREDACT OK" : "\nREDACT FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);