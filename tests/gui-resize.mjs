// 1.4.7 GUI：编辑弹窗可拖动大小、最大化/还原、textarea 可拉伸、尺寸记忆
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const css = readFileSync(join(root, "gui/style.css"), "utf8");
const js = readFileSync(join(root, "gui/app.js"), "utf8");

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const modalRule = (css.match(/\.alm-modal\s*\{[^}]*\}/) || [""])[0];
check("弹窗可拖动 resize: both", /resize\s*:\s*both/.test(modalRule), modalRule.replace(/\s+/g, " ").slice(0, 160));
check("弹窗有最小/最大尺寸约束", /min-width/.test(modalRule) && /max-height/.test(modalRule), "");
check("最大化样式 .alm-modal.maximized", /\.alm-modal\.maximized/.test(css), "");
const taRule = (css.match(/\.alm-modal-bd textarea\s*\{[^}]*\}/) || [""])[0];
check("textarea 可纵向拉伸", /resize\s*:\s*vertical/.test(taRule), taRule.replace(/\s+/g, " ").slice(0, 160));
check("弹窗有最大化按钮 data-act=max", /data-act="max"/.test(js), "");
check("最大化/还原逻辑", /maximized/.test(js) && /toggle/.test(js), "");
check("尺寸记忆 localStorage", /alm-modal-size/.test(js) && /localStorage/.test(js), "");

console.log(fail === 0 ? "\nGUI RESIZE OK" : "\nGUI RESIZE FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
