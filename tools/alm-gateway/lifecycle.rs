// ALM Rust lifecycle executor (R2): OS named mutex + persistent named Job Object + CREATE_NO_WINDOW + audit.
// Usage: alm-lifecycle.exe exec <request-file>
// request-file NUL fields: mode(exec-spawn|exec-run|tree|terminate), lockName, cwd, timeoutMs, command, args...
#![cfg(windows)]
use std::ffi::{c_void, OsStr};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::ptr;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const CREATE_NO_WINDOW: u32 = 0x08000000;
const WAIT_OBJECT_0: u32 = 0;
const WAIT_ABANDONED: u32 = 0x80;
const WAIT_TIMEOUT: u32 = 0x102;
const JOB_OBJECT_ALL_ACCESS: u32 = 0x1F001F;
const JOB_INFO_BASIC_PROCESS_ID_LIST: i32 = 3;

#[link(name = "kernel32")]
extern "system" {
    fn CreateMutexW(attrs: *mut c_void, initial: i32, name: *const u16) -> *mut c_void;
    fn WaitForSingleObject(handle: *mut c_void, ms: u32) -> u32;
    fn ReleaseMutex(handle: *mut c_void) -> i32;
    fn CloseHandle(handle: *mut c_void) -> i32;
    fn CreateJobObjectW(attrs: *mut c_void, name: *const u16) -> *mut c_void;
    fn OpenJobObjectW(access: u32, inherit: i32, name: *const u16) -> *mut c_void;
    fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
    fn TerminateJobObject(job: *mut c_void, code: u32) -> i32;
    fn QueryInformationJobObject(job: *mut c_void, class: i32, info: *mut c_void, len: u32, ret: *mut u32) -> i32;
    fn GetCommandLineW() -> *const u16;
    fn LocalFree(h: *mut c_void) -> *mut c_void;
}
#[link(name = "shell32")]
extern "system" {
    fn CommandLineToArgvW(cmd: *const u16, argc: *mut i32) -> *mut *mut u16;
}

fn get_args() -> Vec<String> {
    unsafe {
        let mut argc: i32 = 0;
        let argv = CommandLineToArgvW(GetCommandLineW(), &mut argc);
        if argv.is_null() { return Vec::new(); }
        let mut out = Vec::new();
        for i in 0..argc {
            let p = *argv.add(i as usize);
            if p.is_null() { continue; }
            let mut len = 0usize;
            while *p.add(len) != 0 { len += 1; }
            out.push(String::from_utf16_lossy(std::slice::from_raw_parts(p, len)));
        }
        LocalFree(argv as *mut c_void);
        out
    }
}

fn wide(s: &str) -> Vec<u16> { OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect() }

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' | '\r' | '\t' => out.push(' '),
            c if (c as u32) < 0x20 => out.push(' '),
            c => out.push(c),
        }
    }
    out
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

struct MutexGuard { handle: *mut c_void }
impl Drop for MutexGuard { fn drop(&mut self) { unsafe { ReleaseMutex(self.handle); CloseHandle(self.handle); } } }

fn acquire(name: &str, wait_ms: u32) -> Result<MutexGuard, String> {
    let w = wide(&format!("Local\\ALM-MCP-{}", name));
    unsafe {
        let h = CreateMutexW(ptr::null_mut(), 0, w.as_ptr());
        if h.is_null() { return Err("CreateMutexW failed".into()); }
        let r = WaitForSingleObject(h, wait_ms);
        if r == WAIT_OBJECT_0 || r == WAIT_ABANDONED { Ok(MutexGuard { handle: h }) }
        else { CloseHandle(h); Err(if r == WAIT_TIMEOUT { "mutex-timeout".into() } else { format!("mutex-wait={}", r) }) }
    }
}

fn audit_path(req_file: &str) -> String {
    let p = Path::new(req_file);
    let tmp = p.parent().unwrap_or(Path::new("."));
    let base = tmp.parent().unwrap_or(tmp);
    base.join("lifecycle-audit.jsonl").to_string_lossy().to_string()
}

fn audit_write(path: &str, op: &str, lock: &str, pid: u32, pids: &[usize], exit: i64, ok: bool, note: &str) -> bool {
    let plist: Vec<String> = pids.iter().map(|p| p.to_string()).collect();
    let line = format!(
        "{{\"at\":{},\"op\":\"{}\",\"lock\":\"{}\",\"pid\":{},\"pids\":[{}],\"exit\":{},\"ok\":{},\"note\":\"{}\"}}\n",
        now_ms(), json_escape(op), json_escape(lock), pid, plist.join(","), exit, if ok { "true" } else { "false" }, json_escape(note)
    );
    OpenOptions::new().create(true).append(true).open(path).and_then(|mut f| f.write_all(line.as_bytes())).is_ok()
}

fn job_wide(lock: &str) -> Vec<u16> { wide(&format!("Local\\ALM-MCP-JOB-{}", lock)) }

fn job_pids(job: *mut c_void) -> Vec<usize> {
    let mut buf = vec![0u64; 8192];
    let ok = unsafe { QueryInformationJobObject(job, JOB_INFO_BASIC_PROCESS_ID_LIST, buf.as_mut_ptr() as *mut c_void, (buf.len() * 8) as u32, ptr::null_mut()) };
    if ok == 0 { return Vec::new(); }
    let words = buf.as_ptr() as *const u32;
    let count = unsafe { *words.add(1) } as usize;
    let cap = buf.len().saturating_sub(1);
    let n = count.min(cap);
    let arr = unsafe { std::slice::from_raw_parts((buf.as_ptr() as *const usize).add(1), n) };
    arr.iter().map(|v| *v).filter(|v| *v > 0).collect()
}

fn emit_pids(pids: &[usize], job_found: bool) {
    let list: Vec<String> = pids.iter().map(|p| p.to_string()).collect();
    println!("{{\"ok\":true,\"jobFound\":{},\"pids\":[{}]}}", if job_found { "true" } else { "false" }, list.join(","));
}

fn parse_req(req_file: &str) -> Vec<String> {
    let mut raw = Vec::new();
    if fs::File::open(req_file).and_then(|mut f| f.read_to_end(&mut raw)).is_err() { return Vec::new(); }
    raw.split(|b| *b == 0).map(|b| String::from_utf8_lossy(b).to_string()).collect()
}

fn main() {
    let args = get_args();
    if args.len() < 3 || args[1] != "exec" { eprintln!("usage: alm-lifecycle exec <request-file>"); std::process::exit(2); }
    let req_file = args[2].clone();
    let fields = parse_req(&req_file);
    if fields.len() < 2 { eprintln!("request-invalid"); std::process::exit(2); }
    let mode = fields[0].as_str();
    let lock_name = fields[1].as_str();
    let audit = audit_path(&req_file);

    if mode == "tree" || mode == "terminate" {
        let _lock = match acquire(lock_name, 15000) { Ok(g) => g, Err(e) => { eprintln!("{}", e); std::process::exit(75); } };
        let jw = job_wide(lock_name);
        let job = unsafe { OpenJobObjectW(JOB_OBJECT_ALL_ACCESS, 0, jw.as_ptr()) };
        if job.is_null() {
            let ok = audit_write(&audit, mode, lock_name, 0, &[], 0, true, "no-job");
            if !ok { eprintln!("audit-failed"); std::process::exit(78); }
            emit_pids(&[], false);
            std::process::exit(0);
        }
        let pids = job_pids(job);
        if mode == "terminate" && !pids.is_empty() {
            unsafe { TerminateJobObject(job, 1); }
        }
        unsafe { CloseHandle(job); }
        let ok = audit_write(&audit, mode, lock_name, 0, &pids, 0, true, if mode == "terminate" { "terminated" } else { "tree" });
        if !ok { eprintln!("audit-failed"); std::process::exit(78); }
        emit_pids(&pids, true);
        std::process::exit(0);
    }

    if fields.len() < 5 { eprintln!("request-invalid"); std::process::exit(2); }
    let cwd = fields[2].as_str();
    let timeout_ms: u64 = fields[3].parse().unwrap_or(30000);
    let command = fields[4].as_str();
    let cmd_args = &fields[5..];
    let is_spawn = mode == "spawn";
    let _lock = match acquire(lock_name, 15000) { Ok(g) => g, Err(e) => { eprintln!("{}", e); std::process::exit(75); } };
    let mut cmd = Command::new(command);
    if !cwd.is_empty() { cmd.current_dir(cwd); }
    cmd.args(cmd_args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).creation_flags(CREATE_NO_WINDOW);
    let mut child = match cmd.spawn() { Ok(c) => c, Err(e) => { audit_write(&audit, mode, lock_name, 0, &[], -1, false, &format!("spawn-failed: {}", e)); eprintln!("spawn-failed: {}", e); std::process::exit(76); } };
    let pid = child.id();
    let jw = job_wide(lock_name);
    let job = unsafe { CreateJobObjectW(ptr::null_mut(), jw.as_ptr()) };
    let mut assigned = false;
    if !job.is_null() {
        assigned = unsafe { AssignProcessToJobObject(job, child.as_raw_handle() as *mut c_void) } != 0;
    }
    if is_spawn {
        let pids = if !job.is_null() { let v = job_pids(job); if v.is_empty() { vec![pid as usize] } else { v } } else { vec![pid as usize] };
        let audited = audit_write(&audit, mode, lock_name, pid, &pids, 0, true, if assigned { "spawned" } else { "spawned-no-job-assign" });
        if !audited {
            if !job.is_null() { unsafe { TerminateJobObject(job, 1); CloseHandle(job); } }
            let _ = child.kill();
            eprintln!("audit-failed");
            std::process::exit(78);
        }
        println!("{}", pid);
        let _ = std::io::stdout().flush();
        // 释放互斥量后作为 Job keeper 常驻：持有命名 Job 句柄（不做 KILL_ON_JOB_CLOSE），
        // 让后续 tree/terminate 跨进程可打开同一 Job 枚举/终止本方进程树；Job 连续 2s 无存活进程自动释放退出。
        drop(_lock);
        let mut idle_ticks = 0u32;
        loop {
            thread::sleep(Duration::from_millis(250));
            let cur = job_pids(job);
            if cur.is_empty() {
                idle_ticks += 1;
                if idle_ticks >= 8 { break; }
            } else {
                idle_ticks = 0;
            }
        }
        unsafe { CloseHandle(job); }
        std::process::exit(0);
    }
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                let pids = if !job.is_null() { job_pids(job) } else { Vec::new() };
                let code = st.code().unwrap_or(1);
                let audited = audit_write(&audit, mode, lock_name, pid, &pids, code as i64, code == 0, if assigned { "exited" } else { "exited-no-job-assign" });
                if !job.is_null() { unsafe { CloseHandle(job); } }
                if !audited { eprintln!("audit-failed"); std::process::exit(78); }
                std::process::exit(code);
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let pids = if !job.is_null() { job_pids(job) } else { Vec::new() };
                    if !job.is_null() { unsafe { TerminateJobObject(job, 1); CloseHandle(job); } }
                    let _ = child.kill();
                    audit_write(&audit, mode, lock_name, pid, &pids, 124, false, "timeout");
                    eprintln!("timeout");
                    std::process::exit(124);
                }
                thread::sleep(Duration::from_millis(25));
            }
            Err(e) => { eprintln!("wait-error: {}", e); std::process::exit(77); }
        }
    }
}
