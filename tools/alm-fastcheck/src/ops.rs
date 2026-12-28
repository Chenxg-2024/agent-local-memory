use crate::sha::sha256_hex;
use crate::sys;
use std::collections::HashSet;
use std as s;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_SUSPENDED: u32 = 0x0000_0004;

pub const TOOL_VERSION: &str = "1.0.0";

fn set_env(cmd: &mut Command, k: &str, v: impl AsRef<std::ffi::OsStr>) {
    s::process::Command::env(cmd, k, v);
}

pub fn esc(s: &str) -> String {
    let mut o = String::new();
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            '\r' => o.push_str("\\r"),
            '\t' => o.push_str("\\t"),
            c if (c as u32) < 0x20 => o.push_str(&format!("\\u{:04x}", c as u32)),
            c => o.push(c),
        }
    }
    o
}
pub fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}
pub fn has_flag(args: &[String], name: &str) -> bool {
    args.iter().any(|a| a == name)
}
fn read_str(p: &Path) -> String {
    fs::read_to_string(p).unwrap_or_default()
}
fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis()
}
fn temp_root() -> PathBuf {
    sys::home_dir().join(".agent-memory").join("tmp").join("alm-fastcheck")
}
fn run_root() -> PathBuf {
    // 测试临时目录必须在系统 temp（ext4 语义/非 home 点目录），否则会被"点目录/临时目录"过滤规则误判。
    sys::temp_dir().join("alm-fastcheck")
}
fn json_ledger_rows(txt: &str) -> usize {
    let start = txt.find("\"rows\"").unwrap_or(0);
    let end = txt[start..].find("\"changes\"").map(|i| start + i).unwrap_or(txt.len());
    txt[start..end].matches("\"序号\": \"A-").count()
}
fn gov_root(root: &Path) -> PathBuf {
    if root.join("docs").join("资产台账.md").exists() { return root.to_path_buf(); }
    if let Some(p) = root.parent().and_then(|x| x.parent()) {
        if p.join("docs").join("资产台账.md").exists() { return p.to_path_buf(); }
    }
    let nested = root.join("programfiles").join("agent-memory-cross");
    if nested.join("docs").join("资产台账.md").exists() { return nested; }
    root.to_path_buf()
}
const RULESET_VERSION: &str = "fastcheck-rules-1";

fn normalize_plugin_build(t: &str) -> String {
    let Some(i) = t.find("PLUGIN_BUILD") else { return t.to_string() };
    let Some(eq) = t[i..].find('=') else { return t.to_string() };
    let Some(q1) = t[i + eq + 1..].find('"') else { return t.to_string() };
    let start = i + eq + 1 + q1 + 1;
    let Some(q2) = t[start..].find('"') else { return t.to_string() };
    let mut out = t.to_string();
    out.replace_range(start..start + q2, "X");
    out
}
fn sha_for_path(p: &Path, rel: &str) -> String {
    match fs::read(p) {
        Ok(b) => {
            if rel.ends_with("local-memory.ts") {
                let t = String::from_utf8_lossy(&b).to_string();
                sha256_hex(normalize_plugin_build(&t).as_bytes())
            } else { sha256_hex(&b) }
        }
        Err(_) => String::new(),
    }
}
fn root_id(root: &Path) -> String {
    let canon = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf()).to_string_lossy().to_string();
    sha256_hex(canon.as_bytes())[..16].to_string()
}
fn cache_dir(root: &Path, cache_override: Option<&Path>) -> PathBuf {
    if let Some(c) = cache_override { return c.to_path_buf(); }
    sys::home_dir().join(".agent-memory").join("tmp").join(format!("fastcheck-cache-{}", root_id(root)))
}
fn cache_header() -> String {
    format!("#alm-fastcheck-cache-v1\ttool={}\truleset={}", TOOL_VERSION, RULESET_VERSION)
}
struct CacheLock { path: PathBuf }
impl CacheLock {
    fn acquire(dir: &Path) -> Option<CacheLock> {
        let _ = fs::create_dir_all(dir);
        let path = dir.join("writer.lock");
        for _ in 0..3 {
            match fs::OpenOptions::new().write(true).create_new(true).open(&path) {
                Ok(_) => return Some(CacheLock { path }),
                Err(_) => {
                    // 陈旧锁（>30s）视为崩溃遗留，回收一次；持锁中的并发写者不等待。
                    if let Ok(md) = fs::metadata(&path) {
                        if md.modified().ok().and_then(|t| t.elapsed().ok()).map(|d| d.as_secs() > 30).unwrap_or(false) {
                            let _ = fs::remove_file(&path);
                            continue;
                        }
                    }
                    return None;
                }
            }
        }
        None
    }
}
impl Drop for CacheLock {
    fn drop(&mut self) { let _ = fs::remove_file(&self.path); }
}
fn cached_sha_in(root: &Path, rel: &str, no_cache: bool, cache_override: Option<&Path>) -> Option<String> {
    let p = root.join(rel);
    let md = fs::metadata(&p).ok()?;
    let size = md.len();
    let mtime = md.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_nanos();
    let dir = cache_dir(root, cache_override);
    let cf = dir.join("hash-cache.tsv");
    let header = cache_header();
    let read_cache = |cf: &Path| -> Vec<String> {
        let t = fs::read_to_string(cf).unwrap_or_default();
        let mut lines = t.lines();
        if lines.next().unwrap_or("") != header { return Vec::new(); }
        lines.filter(|l| {
            let c: Vec<&str> = l.split('\t').collect();
            c.len() == 6 && c[4] == TOOL_VERSION && c[5] == RULESET_VERSION && !c[3].is_empty()
        }).map(|s| s.to_string()).collect()
    };
    let key = format!("{}|{}", root_id(root), rel);
    if !no_cache {
        for line in read_cache(&cf) {
            let c: Vec<&str> = line.split('\t').collect();
            if c.len() == 6 && c[0] == key && c[1].parse::<u64>().ok() == Some(size) && c[2].parse::<u128>().ok() == Some(mtime) {
                return Some(c[3].to_string());
            }
        }
    }
    let h = sha_for_path(&p, rel);
    if h.is_empty() { return None; }
    if !no_cache {
        if let Some(_lock) = CacheLock::acquire(&dir) {
            let mut kept: Vec<String> = read_cache(&cf).into_iter().filter(|l| {
                l.split('\t').next().unwrap_or("") != key
            }).collect();
            kept.push(format!("{}\t{}\t{}\t{}\t{}\t{}", key, size, mtime, h, TOOL_VERSION, RULESET_VERSION));
            let _ = fs::write(&cf, format!("{}\n{}\n", header, kept.join("\n")));
        }
    }
    Some(h)
}

pub fn current_version(root: &Path) -> String {
    let t = read_str(&root.join("project-meta.json"));
    for line in t.lines() {
        if let Some(i) = line.find("\"version\"") {
            let rest = &line[i + 9..];
            if let Some(c) = rest.find(':') {
                let after = rest[c + 1..].trim_start();
                if after.starts_with('"') {
                    if let Some(q) = after[1..].find('"') { return after[1..1 + q].to_string(); }
                }
            }
        }
    }
    String::new()
}
pub fn package_version(root: &Path) -> String {
    let t = read_str(&root.join("package.json"));
    for line in t.lines() {
        if line.trim_start().starts_with("\"version\"") {
            if let Some(i) = line.find("\"version\"") {
                let rest = &line[i + 9..];
                if let Some(c) = rest.find(':') {
                    let after = rest[c + 1..].trim_start();
                    if after.starts_with('"') {
                        if let Some(q) = after[1..].find('"') { return after[1..1 + q].to_string(); }
                    }
                }
            }
        }
    }
    String::new()
}

pub fn parse_local(root: &Path) -> Vec<String> {
    let txt = read_str(&root.join("tests").join("run-all.mjs"));
    let start = match txt.find("const LOCAL = [") { Some(i) => i, None => return Vec::new() };
    let end = match txt[start..].find("];") { Some(i) => start + i, None => return Vec::new() };
    let seg = &txt[start..end];
    let mut names = Vec::new();
    let bytes = seg.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'"' {
            let mut j = i + 1;
            while j < bytes.len() && bytes[j] != b'"' { j += 1; }
            if j < bytes.len() {
                let s = &seg[i + 1..j];
                if !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.') { names.push(s.to_string()); }
                i = j + 1;
                continue;
            }
        }
        i += 1;
    }
    names
}
fn exclusive_set() -> HashSet<String> {
    ["concurrency","journal","v143b","transfer","global-triage","unique-memory","review-144","auto-capture-p4"].iter().map(|s| s.to_string()).collect()
}
fn slow_timeout(name: &str) -> u64 {
    match name {
        "recall-accuracy-synth" => 600000,
        "install-duplicate" => 90000,
        "mcp-plugin-protocol" => 60000,
        "harness" => 60000,
        "cli-1511" => 45000,
        _ => 60000,
    }
}

pub fn cmd_inventory(root: &Path, args: &[String]) -> i32 {
    let names = parse_local(root);
    let ex = exclusive_set();
    let mut out = String::from("[");
    for (i, n) in names.iter().enumerate() {
        if i > 0 { out.push(','); }
        let excl = ex.contains(n);
        out.push_str(&format!(
            "{{\"name\":\"{}\",\"file\":\"tests/{}.mjs\",\"command\":\"node tests/{}.mjs\",\"timeoutMs\":{},\"memoryMb\":256,\"mode\":\"{}\",\"exclusive\":{},\"usesFixedPort\":{},\"realData\":false,\"isolation\":\"temp-data+logs+tmp+random-port\"}}",
            esc(n), esc(n), esc(n), slow_timeout(n), if excl { "exclusive" } else { "parallel" }, if excl { "true" } else { "false" }, if excl { "true" } else { "false" }));
    }
    out.push_str("]");
    if let Some(p) = arg(args, "--out") {
        let p = PathBuf::from(p);
        if let Some(par) = p.parent() { let _ = fs::create_dir_all(par); }
        let _ = fs::write(&p, &out);
    }
    if let Some(p) = arg(args, "--rules-out") {
        let p = PathBuf::from(p);
        if let Some(par) = p.parent() { let _ = fs::create_dir_all(par); }
        let rules = r#"{"ruleset":"fastcheck-rules-1","levels":[{"id":"L1-CURRENT-VERSION","level":1,"fixable":true,"source":"project-meta.json","fields":["package.json#version","skills/*/SKILL.md#frontmatter.version","docs/README.md#title/current-version-line"],"forbidden":["CHANGELOG 历史发布段","台账/进度历史行与带日期记录","已签字文档/评审原文","冻结方案","哈希清单/测试期望"]},{"id":"L2-FILE-HASH","level":2,"fixable":false,"checks":["runtime↔development key files","docs CHANGELOG/BLUEPRINT/README","install scripts","skills copies"],"negativeTests":["runtime 文件改动→DIFF","缺失→missing"]},{"id":"L3-COUNTS","level":3,"fixable":false,"checks":["ledger md/json rows","tests local count","progress exists"],"negativeTests":["行数不一致→FAIL"]}]}"#;
        let _ = fs::write(&p, rules);
    }
    println!("{}", out);
    0
}

fn read_readme_version(path: &Path) -> (bool, bool, Vec<String>) {
    // 返回 (存在标题, 存在当前版本行, 标题/当前版本行不符项)
    let mut title = false;
    let mut cur = false;
    let mut bad = Vec::new();
    let txt = read_str(path);
    if txt.trim().is_empty() { return (title, cur, bad); }
    for line in txt.lines().take(30) {
        let l = line.trim();
        if !title {
            if let Some(rest) = l.strip_prefix("# agent-local-memory ") {
                title = true;
                let got = rest.trim();
                if got.is_empty() { bad.push("title(empty)".to_string()); } else { bad.push(format!("title({})", got)); }
            }
        }
        if let Some(pos) = l.find("当前版本：**") {
            cur = true;
            let after = &l[pos + "当前版本：**".len()..];
            if let Some(end) = after.find("**") { bad.push(format!("current({})", &after[..end])); } else { bad.push("current(unclosed)".to_string()); }
        }
    }
    (title, cur, bad)
}
fn readme_bad(root: &Path, ver: &str) -> Vec<String> {
    let p = root.join("docs").join("README.md");
    if !p.exists() { return Vec::new(); }
    let (title, cur, bad) = read_readme_version(&p);
    let mut out = Vec::new();
    if !title { out.push("missing-title".to_string()); }
    if !cur { out.push("missing-current-line".to_string()); }
    for b in bad {
        if b.starts_with("title(") || b.starts_with("current(") {
            if !b.contains(&format!("({})", ver)) { out.push(b); }
        } else { out.push(b); }
    }
    out
}

struct Check { id: String, ok: bool, detail: String }
fn selfcheck_impl(root: &Path, runtime: Option<&Path>) -> Vec<Check> {
    let mut v = Vec::new();
    let pm = root.join("project-meta.json").exists();
    v.push(Check { id: "meta.exists".into(), ok: pm, detail: if pm { "project-meta.json".into() } else { "missing project-meta.json".into() } });
    let ver = current_version(root);
    let pkg = package_version(root);
    v.push(Check { id: "version.package".into(), ok: !ver.is_empty() && ver == pkg, detail: format!("meta={} package={}", ver, pkg) });
    let mut skill_bad = Vec::new();
    if let Ok(rd) = fs::read_dir(root.join("skills")) {
        for e in rd.flatten() {
            let f = e.path().join("SKILL.md");
            if !f.exists() { continue; }
            let txt = read_str(&f);
            for line in txt.lines().take(80) {
                if let Some(rest) = line.strip_prefix("version:") {
                    let got = rest.trim();
                    if !got.is_empty() && got != ver { skill_bad.push(format!("{}({})", e.file_name().to_string_lossy(), got)); }
                    break;
                }
            }
        }
    }
    v.push(Check { id: "version.skills".into(), ok: skill_bad.is_empty(), detail: if skill_bad.is_empty() { "ok".into() } else { skill_bad.join(",") } });
    let rbad = readme_bad(root, &ver);
    v.push(Check { id: "version.readme".into(), ok: rbad.is_empty(), detail: if rbad.is_empty() { "ok".into() } else { rbad.join(",") } });
    let local = parse_local(root);
    v.push(Check { id: "tests.local_count".into(), ok: local.len() > 100, detail: format!("tests={}", local.len()) });
    let g = gov_root(root);
    let md_rows = read_str(&g.join("docs").join("资产台账.md")).lines().filter(|l| l.starts_with("| A-")).count();
    let js_rows = json_ledger_rows(&read_str(&g.join("docs").join("资产台账.json")));
    v.push(Check { id: "ledger.rows".into(), ok: md_rows > 0 && md_rows == js_rows, detail: format!("md={} json={}", md_rows, js_rows) });
    v.push(Check { id: "progress.exists".into(), ok: g.join("progress.md").exists(), detail: String::new() });
    if let Some(rt) = runtime {
        v.push(Check { id: "runtime.exists".into(), ok: rt.exists(), detail: rt.to_string_lossy().to_string() });
    }
    v
}

struct Diff { id: String, ok: bool, detail: String, fixable: bool }
fn consistency_impl(root: &Path, runtime: Option<&Path>, no_cache: bool, cache_override: Option<&Path>) -> Vec<Diff> {
    let mut out = Vec::new();
    let ver = current_version(root);
    let pkg = package_version(root);
    out.push(Diff { id: "version.package".into(), ok: !ver.is_empty() && ver == pkg, detail: format!("meta={} package={}", ver, pkg), fixable: true });
    let mut skill_bad = Vec::new();
    if let Ok(rd) = fs::read_dir(root.join("skills")) {
        for e in rd.flatten() {
            let f = e.path().join("SKILL.md");
            if !f.exists() { continue; }
            let txt = read_str(&f);
            for line in txt.lines().take(80) {
                if let Some(rest) = line.strip_prefix("version:") {
                    let got = rest.trim();
                    if !got.is_empty() && got != ver { skill_bad.push(format!("{}({})", e.file_name().to_string_lossy(), got)); }
                    break;
                }
            }
        }
    }
    out.push(Diff { id: "version.skills".into(), ok: skill_bad.is_empty(), detail: if skill_bad.is_empty() { "ok".into() } else { skill_bad.join(",") }, fixable: true });
    let rbad = readme_bad(root, &ver);
    out.push(Diff { id: "version.readme".into(), ok: rbad.is_empty(), detail: if rbad.is_empty() { "ok".into() } else { rbad.join(",") }, fixable: true });
    let g = gov_root(root);
    let md_rows = read_str(&g.join("docs").join("资产台账.md")).lines().filter(|l| l.starts_with("| A-")).count();
    let js_rows = json_ledger_rows(&read_str(&g.join("docs").join("资产台账.json")));
    out.push(Diff { id: "ledger.rows".into(), ok: md_rows > 0 && md_rows == js_rows, detail: format!("md={} json={}", md_rows, js_rows), fixable: false });
    if let Some(rt) = runtime {
        let mut pairs: Vec<(String, PathBuf, String, String)> = Vec::new();
        let same_root_files = [
            "local-memory.ts", "engine/cli.mjs", "engine/gui-server.mjs", "engine/memory-engine.mjs",
            "engine/audit.mjs", "engine/health.mjs", "engine/shard.mjs", "gui/app.js",
            "engine/hook-launcher.mjs", "engine/hook-bridge.mjs", "engine/mcp-plugins.mjs",
            "engine/mcp-conformance.mjs", "engine/mcp-server.mjs", "engine/alm-task-queue.mjs",
            "package.json", "project-meta.json", "memory.cmd", "memory.sh", "start-gui.cmd", "start-gui.sh", "start-mcp-http.cmd",
            "tests/run-all.mjs", "tools/full-consistency.mjs",
            "skills/mermaid-flowchart-standard/SKILL.md", "skills/project-blueprint/SKILL.md",
            "skills/start-work-constraint/SKILL.md", "skills/agent-local-memory-journal/SKILL.md",
            "skills/project-governance/SKILL.md", "skills/project-governance/bin/governance.mjs",
        ];
        for rel in same_root_files {
            let sp = root.join(rel);
            let dp = rt.join(rel);
            if !sp.exists() && !dp.exists() { continue; }
            pairs.push((rel.to_string(), root.to_path_buf(), rel.to_string(), rel.to_string()));
        }
        for (dock, rtf) in [("CHANGELOG.md", "CHANGELOG.md"), ("BLUEPRINT.md", "BLUEPRINT.md"), ("README.md", "README.md")] {
            let sp = g.join("docs").join(dock);
            let dp = rt.join(rtf);
            if !sp.exists() && !dp.exists() { continue; }
            pairs.push((format!("doc.{}", rtf), g.clone(), format!("docs/{}", dock), rtf.to_string()));
        }
        for scr in ["install.ps1", "install.sh"] {
            let sp = g.join("scripts").join(scr);
            let dp = rt.join(scr);
            if !sp.exists() && !dp.exists() { continue; }
            pairs.push((format!("script.{}", scr), g.clone(), format!("scripts/{}", scr), scr.to_string()));
        }
        for (id, sroot, srel, drel) in pairs {
            let a = cached_sha_in(&sroot, &srel, no_cache, cache_override).unwrap_or_default();
            let b = cached_sha_in(rt, &drel, no_cache, cache_override).unwrap_or_default();
            let ok = !a.is_empty() && a == b;
            let detail = if a.is_empty() || b.is_empty() { format!("missing a={} b={}", !a.is_empty(), !b.is_empty()) } else if ok { "SAME".into() } else { format!("DIFF {} != {}", &a[..12.min(a.len())], &b[..12.min(b.len())]) };
            out.push(Diff { id: format!("runtime.{}", id), ok, detail, fixable: false });
        }
    }
    out
}

fn replace_pkg_version(txt: &str, want: &str) -> Option<String> {
    let mut lines: Vec<String> = txt.lines().map(|s| s.to_string()).collect();
    for line in lines.iter_mut() {
        if line.trim_start().starts_with("\"version\"") {
            if let Some(k) = line.find("\"version\"") {
                if let Some(c) = line[k..].find(':') {
                    let colon = k + c;
                    if let Some(q1) = line[colon..].find('"') {
                        let a = colon + q1 + 1;
                        if let Some(q2) = line[a..].find('"') {
                            let old = &line[a..a + q2];
                            if old == want { return None; }
                            let mut s = String::new();
                            s.push_str(&line[..a]);
                            s.push_str(want);
                            s.push_str(&line[a + q2..]);
                            *line = s;
                            return Some(lines.join("\n") + "\n");
                        }
                    }
                }
            }
        }
    }
    None
}
fn replace_readme_versions(txt: &str, want: &str) -> Option<String> {
    let mut lines: Vec<String> = txt.lines().map(|s| s.to_string()).collect();
    let mut changed = false;
    for line in lines.iter_mut().take(30) {
        if let Some(rest) = line.strip_prefix("# agent-local-memory ") {
            if rest.trim() != want {
                *line = format!("# agent-local-memory {}", want);
                changed = true;
            }
        }
        if let Some(pos) = line.find("当前版本：**") {
            let start = pos + "当前版本：**".len();
            if let Some(end) = line[start..].find("**") {
                let old = &line[start..start + end];
                if old != want {
                    let mut s = String::new();
                    s.push_str(&line[..start]);
                    s.push_str(want);
                    s.push_str(&line[start + end..]);
                    *line = s;
                    changed = true;
                }
            }
        }
    }
    if changed { Some(lines.join("\n") + "\n") } else { None }
}
fn collect_fix_targets(root: &Path, want: &str) -> Vec<(PathBuf, String, String)> {
    let mut res = Vec::new();
    let pkg = root.join("package.json");
    if pkg.exists() {
        let txt = read_str(&pkg);
        if let Some(nt) = replace_pkg_version(&txt, want) { res.push((pkg, txt, nt)); }
    }
    if let Ok(rd) = fs::read_dir(root.join("skills")) {
        for e in rd.flatten() {
            let f = e.path().join("SKILL.md");
            if !f.exists() { continue; }
            let txt = read_str(&f);
            let mut lines: Vec<String> = txt.lines().map(|s| s.to_string()).collect();
            let mut in_fm = false;
            let mut changed = false;
            for line in lines.iter_mut() {
                if line.trim() == "---" { in_fm = !in_fm; continue; }
                if !in_fm { break; }
                if let Some(rest) = line.strip_prefix("version:") {
                    if rest.trim() != want { *line = format!("version: {}", want); changed = true; }
                    break;
                }
            }
            if changed { res.push((f, txt, lines.join("\n") + "\n")); }
        }
    }
    // 白名单仅 docs/README.md 的标题与“当前版本”行；历史段/CHANGELOG/台账/签字文档一律不碰。
    let readme = root.join("docs").join("README.md");
    if readme.exists() {
        let txt = read_str(&readme);
        if let Some(nt) = replace_readme_versions(&txt, want) { res.push((readme, txt, nt)); }
    }
    res
}

struct PathLock { path: PathBuf }
impl PathLock {
    fn acquire(path: PathBuf) -> Option<PathLock> {
        if let Some(par) = path.parent() { let _ = fs::create_dir_all(par); }
        match fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(_) => Some(PathLock { path }),
            Err(_) => {
                if let Ok(md) = fs::metadata(&path) {
                    if md.modified().ok().and_then(|t| t.elapsed().ok()).map(|d| d.as_secs() > 120).unwrap_or(false) {
                        let _ = fs::remove_file(&path);
                        if fs::OpenOptions::new().write(true).create_new(true).open(&path).is_ok() {
                            return Some(PathLock { path });
                        }
                    }
                }
                None
            }
        }
    }
}
impl Drop for PathLock {
    fn drop(&mut self) { let _ = fs::remove_file(&self.path); }
}

fn pending_fix_backups() -> usize {
    let mut n = 0usize;
    if let Ok(rd) = fs::read_dir(temp_root()) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with("backup-") && e.path().is_dir() && !e.path().join("done").exists() { n += 1; }
        }
    }
    n
}
pub fn cmd_fix(root: &Path, args: &[String]) -> i32 {
    let want = current_version(root);
    if want.is_empty() { eprintln!("project-meta.json 缺少 version"); return 2; }
    let apply = has_flag(args, "--apply");
    let pending = pending_fix_backups();
    let targets = collect_fix_targets(root, &want);
    let mut files = Vec::new();
    for (p, old, new) in &targets {
        let rel = p.strip_prefix(root).unwrap_or(p).to_string_lossy().replace('\\', "/");
        let mut fo = String::new(); let mut fnw = String::new();
        for (a, b) in old.lines().zip(new.lines()) { if a != b { fo = a.to_string(); fnw = b.to_string(); break; } }
        files.push((p.clone(), rel, fo, fnw));
    }
    if !apply {
        let arr: Vec<String> = files.iter().map(|(_, rel, a, b)| format!("{{\"file\":\"{}\",\"old\":\"{}\",\"new\":\"{}\"}}", esc(rel), esc(a), esc(b))).collect();
        println!("{{\"ok\":true,\"dryRun\":true,\"targetVersion\":\"{}\",\"pendingBackups\":{},\"files\":[{}]}}", esc(&want), pending, arr.join(","));
        return 0;
    }
    let expect = arg(args, "--expect-files").and_then(|s| s.parse::<usize>().ok());
    if expect != Some(files.len()) {
        println!("{{\"ok\":false,\"code\":\"expect-files-mismatch\",\"actual\":{},\"expected\":{}}}", files.len(), expect.map(|n| n.to_string()).unwrap_or("null".into()));
        return 2;
    }
    let lock = match PathLock::acquire(temp_root().join("fix.lock")) {
        Some(l) => l,
        None => { println!("{{\"ok\":false,\"code\":\"fix-locked\",\"detail\":\"另一 fix 事务正在进行\"}}"); return 2; }
    };
    let backup_dir = temp_root().join(format!("backup-{}-{}", std::process::id(), now_ms()));
    if fs::create_dir_all(&backup_dir).is_err() { return 2; }
    let mut ops = Vec::new();
    let mut ok_all = true;
    for (i, (p, old, new)) in targets.iter().enumerate() {
        let rel = p.strip_prefix(root).unwrap_or(p).to_string_lossy().replace('\\', "/");
        let bk = backup_dir.join(format!("{}.bak", i));
        if fs::write(&bk, old).is_err() { ok_all = false; break; }
        let tmp = p.with_extension(format!("fastcheck-tmp-{}", std::process::id()));
        if fs::write(&tmp, new).is_err() || fs::rename(&tmp, p).is_err() { ok_all = false; break; }
        ops.push(format!("{{\"file\":\"{}\",\"before\":\"{}\",\"after\":\"{}\",\"backup\":\"{}\"}}", esc(&rel), &sha256_hex(old.as_bytes())[..16], &sha256_hex(new.as_bytes())[..16], esc(&bk.to_string_lossy())));
    }
    if !ok_all {
        for (p, old, _) in targets.iter() { let _ = fs::write(p, old); }
        println!("{{\"ok\":false,\"code\":\"apply-failed-rolled-back\"}}");
        return 1;
    }
    let journal = backup_dir.join("ops.json");
    let _ = fs::write(&journal, format!("{{\"version\":\"{}\",\"ops\":[{}]}}", esc(&want), ops.join(",")));
    let after = consistency_impl(root, None, false, None);
    let l1_ok = after.iter().filter(|d| d.fixable).all(|d| d.ok);
    if !l1_ok {
        for (p, old, _) in targets.iter() { let _ = fs::write(p, old); }
        let _ = fs::write(backup_dir.join("rolled-back"), now_ms().to_string());
        println!("{{\"ok\":false,\"code\":\"consistency-failed-rolled-back\",\"backupDir\":\"{}\"}}", esc(&backup_dir.to_string_lossy()));
        drop(lock);
        return 1;
    }
    let _ = fs::write(backup_dir.join("done"), now_ms().to_string());
    let arr: Vec<String> = files.iter().map(|(_, rel, a, b)| format!("{{\"file\":\"{}\",\"old\":\"{}\",\"new\":\"{}\"}}", esc(rel), esc(a), esc(b))).collect();
    println!("{{\"ok\":{},\"dryRun\":false,\"targetVersion\":\"{}\",\"applied\":{},\"level1Ok\":{},\"pendingBefore\":{},\"backupDir\":\"{}\",\"files\":[{}]}}", if l1_ok { "true" } else { "false" }, esc(&want), files.len(), if l1_ok { "true" } else { "false" }, pending, esc(&backup_dir.to_string_lossy()), arr.join(","));
    drop(lock);
    if l1_ok { 0 } else { 1 }
}

fn node_program() -> PathBuf {
    static NODE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    NODE.get_or_init(|| sys::find_exe("node.exe").unwrap_or_else(|| PathBuf::from("node"))).clone()
}

fn run_test(name: &str, base: &Path, root: &Path, use_job: bool, is_retry: bool) -> (String, String, u128, String) {
    let t0 = Instant::now();
    let tdir = base.join(name);
    let ddir = tdir.join("data");
    let ldir = tdir.join("logs");
    // TEMP 始终放系统 temp 独立目录，避免临时目录落在仓库内影响项目根判定。
    let run_slug = base.file_name().map(|x| x.to_string_lossy().to_string()).unwrap_or_else(|| "run".into());
    let tmpdir = run_root().join(run_slug).join(name).join("tmp");
    let _ = fs::create_dir_all(&ddir);
    let _ = fs::create_dir_all(&ldir);
    let _ = fs::create_dir_all(&tmpdir);
    let out_path = base.join(format!("{}.out", name));
    let err_path = base.join(format!("{}.err", name));
    let out_stdio = match File::create(&out_path) { Ok(f) => Stdio::from(f), Err(_) => Stdio::null() };
    let err_stdio = match File::create(&err_path) { Ok(f) => Stdio::from(f), Err(_) => Stdio::null() };
    let mut cmd = Command::new(node_program());
    cmd.arg(root.join("tests").join(format!("{}.mjs", name)))
        .current_dir(root)
        .stdin(Stdio::null())
        .stdout(out_stdio)
        .stderr(err_stdio);
    set_env(&mut cmd, "AGENT_MEMORY_DIR", &ddir);
    set_env(&mut cmd, "AGENT_MEMORY_LOG_DIR", &ldir);
    set_env(&mut cmd, "AGENT_MEMORY_NO_GUI", "1");
    set_env(&mut cmd, "AGENT_MEMORY_TEST", "1");
    // 每测试独立临时目录（TEMP/TMP/TMPDIR）：隔离测试自身在系统 temp 下创建的沙箱/控制文件。
    set_env(&mut cmd, "TEMP", &tmpdir);
    set_env(&mut cmd, "TMP", &tmpdir);
    set_env(&mut cmd, "TMPDIR", &tmpdir);
    #[cfg(windows)]
    { if use_job { cmd.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED); } }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return (name.into(), "FAIL".into(), t0.elapsed().as_millis(), format!("spawn error {}", e)),
    };
    let job = if use_job { sys::Job::new() } else { None };
    if use_job {
        if let Some(j) = &job {
            let ok = j.assign(&child);
            let _ = fs::write(base.join(format!("{}.job", name)), if ok { "assigned" } else { "assign-failed" });
        }
        #[cfg(windows)]
        {
            // 先归入 Job 再恢复主线程；启用 Job 时必须恢复。
            if !sys::resume_process(&child) {
                let _ = child.wait();
                return (name.into(), "FAIL".into(), t0.elapsed().as_millis(), "resume-process-failed".into());
            }
        }
    }
    let pid = child.id();
    // 与旧 run-all 对齐：recall-accuracy-synth 并行首轮预算 120s，串行重试才用 600s。
    let limit = if name == "recall-accuracy-synth" && !is_retry { 120000 } else { slow_timeout(name) };
    let deadline = Instant::now() + Duration::from_millis(limit);
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st.code()),
            Ok(None) => {
                if Instant::now() > deadline {
                    let _ = fs::copy(&out_path, base.join(format!("{}.timeout.out", name)));
                    let _ = fs::copy(&err_path, base.join(format!("{}.timeout.err", name)));
                    if let Ok(tl) = Command::new("tasklist").args(["/FI", &format!("PID eq {}", pid), "/NH", "/FO", "CSV"]).output() {
                        let _ = fs::write(base.join(format!("{}.timeout.proc", name)), String::from_utf8_lossy(&tl.stdout).to_string());
                    }
                    #[cfg(windows)]
                    if let Some(j) = &job { j.terminate(); }
                    let mut tk = Command::new("taskkill");
                    tk.args(["/PID", &pid.to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null());
                    #[cfg(windows)]
                    { tk.creation_flags(CREATE_NO_WINDOW); }
                    // taskkill 必须有界：若它自身阻塞（极端情况下），不能拖死整轮。
                    if let Ok(mut tkc) = tk.spawn() {
                        let tdl = Instant::now() + Duration::from_millis(800);
                        loop {
                            match tkc.try_wait() {
                                Ok(Some(_)) => break,
                                Ok(None) => {
                                    if Instant::now() > tdl { let _ = tkc.kill(); break; }
                                    thread::sleep(Duration::from_millis(5));
                                }
                                Err(_) => break,
                            }
                        }
                    }
                    // 直接结束测试进程本身，避免 taskkill 失败时 child.wait() 永久阻塞。
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                thread::sleep(Duration::from_millis(3));
            }
            Err(_) => break Some(Some(1)),
        }
    };
    let code = status.map(|c| c.unwrap_or(1));
    let st = match code { None => "FAIL", Some(0) => "PASS", Some(77) => "SKIP", _ => "FAIL" };
    let combined = format!("{}{}", read_str(&out_path), read_str(&err_path));
    let _ = fs::remove_file(&err_path);
    let _ = fs::write(&out_path, &combined);
    let last = combined.lines().filter(|l| !l.trim().is_empty()).last().unwrap_or("(no output)").trim().chars().take(200).collect::<String>();
    let d = if code.is_none() { format!("TIMEOUT {}ms", limit) } else { last };
    (name.into(), st.into(), t0.elapsed().as_millis(), d)
}
pub fn cmd_regress(root: &Path, args: &[String]) -> i32 {
    let all = parse_local(root);
    let only: Option<HashSet<String>> = arg(args, "--only").map(|s| s.split(',').map(|x| x.trim().to_string()).collect());
    let names: Vec<String> = all.into_iter().filter(|n| only.as_ref().map(|s| s.contains(n)).unwrap_or(true)).collect();
    let threads = arg(args, "--threads").and_then(|s| s.parse::<usize>().ok()).unwrap_or_else(|| {
        let n = thread::available_parallelism().map(|x| x.get()).unwrap_or(4);
        n.min(8).max(1)
    });
    let ex = exclusive_set();
    let use_job = has_flag(args, "--job-object");
    let mut parallel = Vec::new();
    let mut exclusive = Vec::new();
    for n in names.iter() { if ex.contains(n) { exclusive.push(n.clone()); } else { parallel.push(n.clone()); } }
    // 保持 LOCAL 顺序（与旧执行器一致）：重型测试不可集中同时启动，否则 CPU/磁盘/内存竞争反而变慢。
    let sandbox = root.join(".test-sandbox").join(format!("fastcheck-run-{}-{}", std::process::id(), now_ms()));
    let _ = fs::create_dir_all(&sandbox);
    let results: Arc<Mutex<Vec<(String, String, u128, String)>>> = Arc::new(Mutex::new(Vec::new()));
    let idx = Arc::new(AtomicUsize::new(0));
    let par = Arc::new(parallel);
    let base = Arc::new(sandbox.clone());
    let root_s = root.to_path_buf();
    let mut hs = Vec::new();
    for _ in 0..threads.min(par.len().max(1)) {
        let pn = par.clone();
        let ix = idx.clone();
        let res = results.clone();
        let b = base.clone();
        let r = root_s.clone();
        hs.push(thread::spawn(move || loop {
            let i = ix.fetch_add(1, Ordering::SeqCst);
            if i >= pn.len() { break; }
            let rr = run_test(&pn[i], &b, &r, use_job, false);
            res.lock().unwrap().push(rr);
        }));
    }
    for h in hs { let _ = h.join(); }
    let mut rs = results.lock().unwrap().clone();
    let retry_names: Vec<String> = rs.iter().filter(|r| r.1 == "FAIL" && r.3.starts_with("TIMEOUT ")).map(|r| r.0.clone()).collect();
    if !retry_names.is_empty() {
        rs.retain(|r| !(r.1 == "FAIL" && r.3.starts_with("TIMEOUT ")));
        for n in names.iter().filter(|n| retry_names.contains(n)) {
            let mut rr = run_test(n, &base, &root_s, use_job, true);
            let passed = rr.1 == "PASS";
            rr.3 = format!("{}（首次 TIMEOUT，串行重试{}）  {}", if passed { "PASS" } else { "FAIL" }, if passed { "通过" } else { "仍失败" }, rr.3);
            rs.push(rr);
        }
    }
    for n in exclusive { rs.push(run_test(&n, &base, &root_s, use_job, false)); }
    rs.sort_by(|a, b| a.0.cmp(&b.0));
    let manifest = run_root().join(format!("manifest-regress-{}-{}.txt", std::process::id(), now_ms()));
    let _ = fs::write(&manifest, format!("{}\n", sandbox.to_string_lossy()));
    let _ = fs::write(sandbox.join("MANIFEST.txt"), names.join("\n"));
    let (mut pass, mut fail, mut skip) = (0, 0, 0);
    for r in &rs { match r.1.as_str() { "PASS" => pass += 1, "SKIP" => skip += 1, _ => fail += 1 } }
    if has_flag(args, "--json") {
        let arr: Vec<String> = rs.iter().map(|(n, st, ms, d)| format!("{{\"name\":\"{}\",\"status\":\"{}\",\"ms\":{},\"detail\":\"{}\"}}", esc(n), st, ms, esc(d))).collect();
        println!("{{\"ok\":{},\"total\":{},\"pass\":{},\"fail\":{},\"skip\":{},\"threads\":{},\"sandbox\":\"{}\",\"manifest\":\"{}\",\"results\":[{}]}}", if fail == 0 { "true" } else { "false" }, names.len(), pass, fail, skip, threads, esc(&sandbox.to_string_lossy()), esc(&manifest.to_string_lossy()), arr.join(","));
    } else {
        for (n, st, ms, d) in &rs { println!("[{}] {} {}ms {}", n, st, ms, d); }
        println!("TOTAL {} PASS {} FAIL {} SKIP {} sandbox={} manifest={}", names.len(), pass, fail, skip, sandbox.display(), manifest.display());
    }
    if fail == 0 { 0 } else { 1 }
}

pub fn cmd_clean(args: &[String]) -> i32 {
    let manifest = match arg(args, "--manifest") { Some(m) => PathBuf::from(m), None => { eprintln!("clean 需要 --manifest <file>"); return 2; } };
    let apply = has_flag(args, "--apply");
    let home_tmp = sys::home_dir().join(".agent-memory").join("tmp");
    let home_canon = fs::canonicalize(&home_tmp).unwrap_or(home_tmp);
    let sys_tmp = sys::temp_dir();
    let sys_canon = fs::canonicalize(&sys_tmp).unwrap_or(sys_tmp);
    let text = read_str(&manifest);
    let allow_backups = has_flag(args, "--allow-backups");
    let mut items = Vec::new();
    let mut refused = 0usize;
    let mut total_bytes = 0u64;
    for line in text.lines() {
        let p = line.trim();
        if p.is_empty() { continue; }
        let pb = PathBuf::from(p);
        let canon = fs::canonicalize(&pb).unwrap_or_else(|_| pb.clone());
        let under_home = canon.strip_prefix(&home_canon).ok().map(|r| {
            let mut comps = r.components();
            let first = comps.next().map(|c| c.as_os_str().to_string_lossy().to_string()).unwrap_or_default();
            let second = comps.next().map(|c| c.as_os_str().to_string_lossy().to_string()).unwrap_or_default();
            let allowed_first = first.starts_with("alm-fastcheck") || first.starts_with("fastcheck-cache-");
            if !allowed_first { return (false, false); }
            let is_backup = first == "alm-fastcheck" && second.starts_with("backup-");
            (true, is_backup)
        });
        let under_sys = canon.strip_prefix(&sys_canon).ok().map(|r| {
            let first = r.components().next().map(|c| c.as_os_str().to_string_lossy().to_string()).unwrap_or_default();
            first == "alm-fastcheck" || first == "alm-fastcheck-old"
        }).unwrap_or(false);
        let (home_ok, is_backup) = under_home.unwrap_or((false, false));
        if !home_ok && !under_sys {
            refused += 1;
            items.push(format!("{{\"path\":\"{}\",\"action\":\"refused\"}}", esc(p)));
            continue;
        }
        if is_backup && !allow_backups {
            refused += 1;
            items.push(format!("{{\"path\":\"{}\",\"action\":\"refused-backup\"}}", esc(p)));
            continue;
        }
        let size = if canon.is_file() { fs::metadata(&canon).map(|m| m.len()).unwrap_or(0) } else { 0 };
        total_bytes += size;
        if apply {
            let r = if canon.is_dir() { fs::remove_dir_all(&canon) } else { fs::remove_file(&canon) };
            items.push(format!("{{\"path\":\"{}\",\"action\":\"{}\",\"bytes\":{}}}", esc(p), if r.is_ok() { "deleted" } else { "failed" }, size));
        } else {
            items.push(format!("{{\"path\":\"{}\",\"action\":\"would-delete\",\"bytes\":{}}}", esc(p), size));
        }
    }
    println!("{{\"ok\":{},\"dryRun\":{},\"refused\":{},\"bytes\":{},\"items\":[{}]}}", if refused == 0 { "true" } else { "false" }, if apply { "false" } else { "true" }, refused, total_bytes, items.join(","));
    if refused == 0 { 0 } else { 1 }
}

pub fn cmd_bench(root: &Path, runtime: Option<&Path>, args: &[String]) -> i32 {
    let n = arg(args, "--iterations").and_then(|s| s.parse::<usize>().ok()).unwrap_or(20).max(1);
    let cold_n = arg(args, "--cold-iterations").and_then(|s| s.parse::<usize>().ok()).unwrap_or(5).max(1);
    let cache_override = arg(args, "--cache-dir").map(PathBuf::from);
    let mut sm = Vec::new();
    let mut cm = Vec::new();
    let mut dm = Vec::new();
    for _ in 0..n {
        let t = Instant::now();
        let sc = selfcheck_impl(root, runtime);
        std::hint::black_box(sc);
        sm.push(t.elapsed().as_secs_f64() * 1000.0);
        let t = Instant::now();
        let cc = consistency_impl(root, runtime, false, cache_override.as_deref());
        std::hint::black_box(cc);
        cm.push(t.elapsed().as_secs_f64() * 1000.0);
    }
    for i in 0..n { dm.push(sm[i] + cm[i]); }
    let mut csm = Vec::new();
    let mut ccm = Vec::new();
    for _ in 0..cold_n {
        let t = Instant::now();
        let sc = selfcheck_impl(root, runtime);
        std::hint::black_box(sc);
        csm.push(t.elapsed().as_secs_f64() * 1000.0);
        let t = Instant::now();
        let cc = consistency_impl(root, runtime, true, cache_override.as_deref());
        std::hint::black_box(cc);
        ccm.push(t.elapsed().as_secs_f64() * 1000.0);
    }
    let med = |mut v: Vec<f64>| { v.sort_by(|a, b| a.partial_cmp(b).unwrap()); let i = v.len() / 2; (v[i] * 1000.0).round() / 1000.0 };
    let min = |v: &Vec<f64>| v.iter().cloned().fold(f64::INFINITY, f64::min);
    let max = |v: &Vec<f64>| v.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
    let stat = |v: &Vec<f64>| format!("{{\"min\":{:.3},\"median\":{:.3},\"max\":{:.3}}}", min(v), med(v.clone()), max(v));
    let d_pass = med(dm.clone()) <= 200.0;
    let cd = cache_dir(root, cache_override.as_deref());
    let json = format!(
        "{{\"ok\":true,\"tool\":\"alm-fastcheck\",\"version\":\"{}\",\"iterations\":{},\"cacheDir\":\"{}\",\"threads\":{},\"selfcheckMs\":{},\"consistencyMs\":{},\"dCombinedMs\":{},\"dTargetMs\":200,\"dPass\":{},\"coldIterations\":{},\"coldSelfcheckMs\":{},\"coldConsistencyMs\":{},\"healthMs\":null,\"healthExcluded\":true}}",
        TOOL_VERSION, n, esc(&cd.to_string_lossy()), thread::available_parallelism().map(|x| x.get()).unwrap_or(1),
        stat(&sm), stat(&cm), stat(&dm), if d_pass { "true" } else { "false" }, cold_n, stat(&csm), stat(&ccm)
    );
    if let Some(p) = arg(args, "--out") {
        let p = PathBuf::from(p);
        if let Some(par) = p.parent() { let _ = fs::create_dir_all(par); }
        let _ = fs::write(&p, format!("{}\n", json));
    }
    println!("{}", json);
    0
}

pub fn run_selfcheck_json(root: &Path, runtime: Option<&Path>, json: bool) -> i32 {
    let checks = selfcheck_impl(root, runtime);
    let ok = checks.iter().all(|c| c.ok);
    if json {
        let items: Vec<String> = checks.iter().map(|c| format!("{{\"id\":\"{}\",\"ok\":{},\"detail\":\"{}\"}}", esc(&c.id), c.ok, esc(&c.detail))).collect();
        println!("{{\"ok\":{},\"checks\":[{}]}}", ok, items.join(","));
    } else {
        for c in &checks { println!("{} {} {}", if c.ok { "PASS" } else { "FAIL" }, c.id, c.detail); }
    }
    if ok { 0 } else { 1 }
}
pub fn run_consistency_json(root: &Path, runtime: Option<&Path>, no_cache: bool, json: bool, cache_override: Option<&Path>) -> i32 {
    let diffs = consistency_impl(root, runtime, no_cache, cache_override);
    let ok = diffs.iter().all(|d| d.ok);
    if json {
        let items: Vec<String> = diffs.iter().map(|d| format!("{{\"id\":\"{}\",\"ok\":{},\"fixable\":{},\"detail\":\"{}\"}}", esc(&d.id), d.ok, d.fixable, esc(&d.detail))).collect();
        println!("{{\"ok\":{},\"diffs\":[{}]}}", ok, items.join(","));
    } else {
        for d in &diffs { println!("{} {} {}", if d.ok { "SAME" } else if d.fixable { "DIFF(fixable)" } else { "DIFF" }, d.id, d.detail); }
    }
    if ok { 0 } else { 1 }
}
pub fn selftest() -> i32 {
    let ok = sha256_hex(b"abc") == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        && sha256_hex(b"") == "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    println!("{{\"ok\":{},\"sha256Abc\":\"{}\"}}", ok, sha256_hex(b"abc"));
    if ok { 0 } else { 1 }
}
#[allow(dead_code)]
fn _unused(_f: File, _w: &mut dyn Write) {}
