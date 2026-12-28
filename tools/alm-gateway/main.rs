// ALM Rust gateway (R2 skeleton): pure std, parameterized listen host/port (never hardcodes 8784).
// /health + in-memory hot snapshots (poll backend <=200ms) + static SPA + cold proxy to Node backend.
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::sync::atomic::{AtomicU16, AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[derive(Clone)]
struct Config { host: String, port: u16, gui_dir: String, backend_port: u16, data_dir: String, project: String, no_auth: bool, affinity: Option<usize>, product_version: String }

#[derive(Default)]
struct Snapshot { mcp: String, runtime: String, config: String, summary: String, computed_at_ms: Option<u64>, updated: Option<Instant> }

fn now_epoch_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

// 1.5.13 R2 Node 根因治理（P1-1）：年龄从 Node 快照 worker 的 computedAt 起算，不得漏算 Node 缓存年龄。
fn snapshot_age_ms(s: &Snapshot) -> u64 {
    if let Some(c) = s.computed_at_ms { return now_epoch_ms().saturating_sub(c); }
    match s.updated { Some(t) => t.elapsed().as_millis() as u64, None => 0 }
}

fn age_headers(age: u64, computed_at: Option<u64>) -> String {
    match computed_at {
        Some(c) => format!("x-state-age-ms: {}\r\nx-state-computed-at: {}\r\n", age, c),
        None => format!("x-state-age-ms: {}\r\n", age),
    }
}

// 提取顶层 JSON 对象字段的原始值文本（纯 std，支持嵌套对象/数组与字符串转义）。
fn json_top_raw(s: &str, key: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut i = 0usize;
    while i < b.len() && b[i] != b'{' { i += 1; }
    if i >= b.len() { return None; }
    i += 1;
    loop {
        while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n' | b',') { i += 1; }
        if i >= b.len() || b[i] == b'}' { return None; }
        if b[i] != b'"' { return None; }
        let ks = i;
        i += 1;
        while i < b.len() {
            if b[i] == b'\\' { i += 2; continue; }
            if b[i] == b'"' { break; }
            i += 1;
        }
        if i >= b.len() { return None; }
        let kname = &s[ks + 1..i];
        i += 1;
        while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') { i += 1; }
        if i >= b.len() || b[i] != b':' { return None; }
        i += 1;
        while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\r' | b'\n') { i += 1; }
        if i >= b.len() { return None; }
        let vs = i;
        if b[i] == b'"' {
            i += 1;
            while i < b.len() {
                if b[i] == b'\\' { i += 2; continue; }
                if b[i] == b'"' { break; }
                i += 1;
            }
            if i >= b.len() { return None; }
            i += 1;
        } else if b[i] == b'{' || b[i] == b'[' {
            let mut curly = 0i32;
            let mut square = 0i32;
            let mut in_str = false;
            while i < b.len() {
                let c = b[i];
                if in_str {
                    if c == b'\\' { i += 2; continue; }
                    if c == b'"' { in_str = false; }
                } else if c == b'"' {
                    in_str = true;
                } else if c == b'{' {
                    curly += 1;
                } else if c == b'}' {
                    curly -= 1;
                } else if c == b'[' {
                    square += 1;
                } else if c == b']' {
                    square -= 1;
                }
                i += 1;
                if !in_str && curly == 0 && square == 0 { break; }
            }
            if curly != 0 || square != 0 { return None; }
        } else {
            while i < b.len() && !matches!(b[i], b',' | b'}' | b' ' | b'\t' | b'\r' | b'\n') { i += 1; }
        }
        if kname == key { return Some(s[vs..i].to_string()); }
    }
}

fn apply_snapshot(body: &str, s: &mut Snapshot) -> bool {
    let mcp = json_top_raw(body, "mcp");
    let runtime = json_top_raw(body, "runtime");
    let config = json_top_raw(body, "config");
    let summary = json_top_raw(body, "summary");
    if let (Some(m), Some(r), Some(c), Some(sm)) = (mcp, runtime, config, summary) {
        s.mcp = m;
        s.runtime = r;
        s.config = c;
        s.summary = sm;
        let computed = json_top_raw(body, "computedAt").and_then(|v| v.trim().parse::<u64>().ok());
        s.computed_at_ms = computed;
        s.updated = Some(Instant::now());
        return true;
    }
    false
}

static INDEX_HTML: std::sync::OnceLock<Vec<u8>> = std::sync::OnceLock::new();
thread_local! { static RESP_KEEP: std::cell::Cell<bool> = const { std::cell::Cell::new(false) }; }

fn usage() -> ! {
    eprintln!("usage: alm-gateway --port <1-65535> [--host 127.0.0.1] --gui-dir <dir> [--backend-port <port>] [--data-dir <dir>] [--project <dir>] [--product-version <x.y.z>] [--no-auth]");
    std::process::exit(2);
}

#[cfg(windows)]
fn get_args() -> Vec<String> {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" { fn GetCommandLineW() -> *const u16; fn LocalFree(h: *mut c_void) -> *mut c_void; }
    #[link(name = "shell32")]
    extern "system" { fn CommandLineToArgvW(cmd: *const u16, argc: *mut i32) -> *mut *mut u16; }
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
#[cfg(not(windows))]
fn get_args() -> Vec<String> { Vec::new() }

// 1.6.0：/health 与 /api/runtime 的版本不再硬编码，改为 --product-version 或从包内 project-meta.json/runtime.json 读取（避免升级后仍报旧版）。
fn extract_version_from_json(txt: &str) -> Option<String> {
    let i = txt.find("\"version\"")?;
    let rest = &txt[i + 9..];
    let c = rest.find(':')?;
    let rest2 = rest[c + 1..].trim_start();
    if !rest2.starts_with('"') { return None; }
    let rest3 = &rest2[1..];
    let end = rest3.find('"')?;
    let v = &rest3[..end];
    if v.is_empty() { None } else { Some(v.to_string()) }
}
fn detect_version_from_gui_dir(gui_dir: &str) -> String {
    let mut dir: Option<&Path> = Path::new(gui_dir).parent();
    for _ in 0..3 {
        let d = match dir { Some(x) => x, None => break };
        for name in ["project-meta.json", "runtime.json"] {
            let p = d.join(name);
            if let Ok(txt) = fs::read_to_string(&p) {
                if let Some(v) = extract_version_from_json(&txt) { return v; }
            }
        }
        dir = d.parent();
    }
    String::from("0.0.0")
}

fn parse_args() -> Config {
    let args: Vec<String> = get_args().into_iter().skip(1).collect();
    let mut host = String::new();
    let mut port: Option<u16> = None;
    let mut gui_dir = String::new();
    let mut backend_port: u16 = 0;
    let mut data_dir = String::new();
    let mut project = String::new();
    let mut no_auth = false;
    let mut affinity: Option<usize> = None;
    let mut product_version = String::new();
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        let mut next = || -> String { i += 1; if i >= args.len() { usage(); } args[i].clone() };
        match a {
            "--host" => host = next(),
            "--port" => match next().parse::<u16>() { Ok(p) if p > 0 => port = Some(p), _ => usage() },
            "--gui-dir" => gui_dir = next(),
            "--backend-port" => backend_port = next().parse::<u16>().unwrap_or(0),
            "--data-dir" => data_dir = next(),
            "--project" => project = next(),
            "--no-auth" => no_auth = true,
            "--product-version" => product_version = next(),
            "--affinity" => {
                let v = next();
                affinity = usize::from_str_radix(v.trim_start_matches("0x"), 16).ok();
                if affinity.is_none() { usage(); }
            }
            "-h" | "--help" => usage(),
            _ => usage(),
        }
        i += 1;
    }
    if host.is_empty() { host = "127.0.0.1".to_string(); }
    if !(host == "127.0.0.1" || host == "localhost" || host == "::1") { eprintln!("alm-gateway: loopback host only"); std::process::exit(2); }
    let port = match port { Some(p) => p, None => usage() };
    if gui_dir.is_empty() { usage(); }
    if product_version.is_empty() { product_version = detect_version_from_gui_dir(&gui_dir); }
    Config { host, port, gui_dir, backend_port, data_dir, project, no_auth, affinity, product_version }
}

#[cfg(windows)]
fn apply_affinity(mask: usize) {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" { fn GetCurrentProcess() -> *mut c_void; fn SetProcessAffinityMask(h: *mut c_void, mask: usize) -> i32; }
    unsafe { let _ = SetProcessAffinityMask(GetCurrentProcess(), mask); }
}
#[cfg(not(windows))]
fn apply_affinity(_mask: usize) {}

fn http_get(port: u16, path: &str) -> Result<String, String> {
    if port == 0 { return Err("no backend".into()); }
    let mut s = TcpStream::connect(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    let _ = s.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = s.set_write_timeout(Some(Duration::from_millis(500)));
    let req = format!("GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\nAccept: application/json\r\n\r\n", path, port);
    s.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&buf).to_string();
    let (head, body) = text.split_once("\r\n\r\n").ok_or_else(|| "bad backend response".to_string())?;
    let status = head.lines().next().unwrap_or("");
    if !status.contains(" 200 ") { return Err(format!("backend status {}", status)); }
    Ok(body.to_string())
}

fn start_poller(cfg: Config, snap: Arc<RwLock<Snapshot>>, boost_until: Arc<AtomicU64>) {
    if cfg.backend_port == 0 { return; }
    // 1.5.13 R2 Node 根因治理（P1-1）：单线程组合轮询 /api/gateway/snapshot，常规 80ms；代理写成功后 1s 加速为 20ms。
    // 请求频率由 80 req/s（4 资源 × 50ms）降至 12.5 req/s；快照计算在 Node worker_threads 内完成，不阻塞 Node 主线程。
    thread::spawn(move || loop {
        if let Ok(v) = http_get(cfg.backend_port, "/api/gateway/snapshot") {
            let mut w = snap.write().unwrap();
            apply_snapshot(&v, &mut w);
        }
        let now = now_epoch_ms();
        let boosted = boost_until.load(Ordering::Relaxed) > now;
        thread::sleep(Duration::from_millis(if boosted { 20 } else { 80 }));
    });
}

fn boost_after_write(boost_until: &Arc<AtomicU64>, method: &str, code: u16) {
    if method == "GET" || method == "HEAD" || method == "OPTIONS" { return; }
    if (200..300).contains(&code) {
        boost_until.store(now_epoch_ms() + 1000, Ordering::Relaxed);
    }
}

fn mime_for(path: &str) -> &'static str {
    if path.ends_with(".html") { "text/html; charset=utf-8" }
    else if path.ends_with(".js") || path.ends_with(".mjs") { "application/javascript; charset=utf-8" }
    else if path.ends_with(".css") { "text/css; charset=utf-8" }
    else if path.ends_with(".json") { "application/json; charset=utf-8" }
    else if path.ends_with(".svg") { "image/svg+xml" }
    else if path.ends_with(".png") { "image/png" }
    else { "application/octet-stream" }
}

fn safe_join(root: &str, req_path: &str) -> Option<PathBuf> {
    let clean = req_path.split('?').next().unwrap_or("/");
    let rel = if clean == "/" { "index.html" } else { clean.trim_start_matches('/') };
    if rel.contains('\\') || rel.contains(':') || rel.split('/').any(|p| p == "..") { return None; }
    let p = Path::new(root).join(rel);
    if !p.starts_with(Path::new(root)) { return None; }
    Some(p)
}

fn status_text(code: u16) -> &'static str {
    match code { 200 => "OK", 400 => "Bad Request", 403 => "Forbidden", 404 => "Not Found", 405 => "Method Not Allowed", 409 => "Conflict", 413 => "Payload Too Large", 500 => "Internal Server Error", 502 => "Bad Gateway", _ => "Error" }
}

fn respond(stream: &mut TcpStream, code: u16, ctype: &str, body: &[u8], extra: &str) {
    let keep = RESP_KEEP.with(|c| c.get());
    let head = format!("HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: {}\r\n{}\r\n", code, status_text(code), ctype, body.len(), if keep { "keep-alive" } else { "close" }, extra);
    let mut out = Vec::with_capacity(head.len() + body.len());
    out.extend_from_slice(head.as_bytes());
    out.extend_from_slice(body);
    let _ = stream.write_all(&out);
    let _ = stream.flush();
}

fn json_escape(s: &str) -> String { s.replace('\\', "\\\\").replace('"', "\\\"") }

fn body_port(body: &[u8]) -> Option<u16> {
    let s = String::from_utf8_lossy(body);
    let pos = s.find("\"port\"")?;
    let rest = &s[pos + 6..];
    let colon = rest.find(':')?;
    let digits: String = rest[colon + 1..].trim_start().chars().take_while(|c| c.is_ascii_digit()).collect();
    let p = digits.parse::<u16>().ok()?;
    if p >= 1024 { Some(p) } else { None }
}

fn host_allowed(h: &str, port: u16) -> bool {
    let raw = h.trim();
    let lower = raw.to_ascii_lowercase();
    lower == format!("127.0.0.1:{}", port) || lower == format!("localhost:{}", port) || lower == format!("[::1]:{}", port)
}

fn origin_allowed(o: &str, port: u16) -> bool {
    let lower = o.trim().to_ascii_lowercase();
    lower == format!("http://127.0.0.1:{}", port) || lower == format!("http://localhost:{}", port) || lower == format!("http://[::1]:{}", port)
}

fn proxy(cfg: &Config, method: &str, target: &str, headers: &[String], body: &[u8]) -> Result<(u16, String, Vec<u8>), String> {
    let mut s = TcpStream::connect(("127.0.0.1", cfg.backend_port)).map_err(|e| e.to_string())?;
    let _ = s.set_read_timeout(Some(Duration::from_secs(60)));
    let mut req = format!("{} {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n", method, target, cfg.backend_port);
    for h in headers {
        let lower = h.to_ascii_lowercase();
        if lower.starts_with("host:") || lower.starts_with("content-length:") || lower.starts_with("connection:") { continue; }
        if lower.starts_with("origin:") {
            req.push_str(&format!("Origin: http://127.0.0.1:{}\r\n", cfg.backend_port));
            continue;
        }
        req.push_str(h);
        req.push_str("\r\n");
    }
    req.push_str(&format!("Content-Length: {}\r\n\r\n", body.len()));
    s.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    if !body.is_empty() { s.write_all(body).map_err(|e| e.to_string())?; }
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).map_err(|e| e.to_string())?;
    let pos = buf.windows(4).position(|w| w == b"\r\n\r\n").ok_or_else(|| "bad proxy response".to_string())?;
    let head = String::from_utf8_lossy(&buf[..pos]).to_string();
    let status = head.lines().next().unwrap_or("").split_whitespace().nth(1).and_then(|x| x.parse::<u16>().ok()).unwrap_or(502);
    Ok((status, head, buf[pos + 4..].to_vec()))
}

fn proxy_stream(stream: &mut TcpStream, cfg: &Config, target: &str, headers: &[String]) -> Result<(), String> {
    let mut s = TcpStream::connect(("127.0.0.1", cfg.backend_port)).map_err(|e| e.to_string())?;
    let _ = s.set_read_timeout(Some(Duration::from_millis(700)));
    let _ = s.set_nodelay(true);
    let mut req = format!("GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: keep-alive\r\nAccept: text/event-stream\r\n", target, cfg.backend_port);
    for h in headers {
        let lower = h.to_ascii_lowercase();
        if lower.starts_with("host:") || lower.starts_with("content-length:") || lower.starts_with("connection:") || lower.starts_with("accept:") { continue; }
        if lower.starts_with("origin:") { req.push_str(&format!("Origin: http://127.0.0.1:{}\r\n", cfg.backend_port)); continue; }
        req.push_str(h); req.push_str("\r\n");
    }
    req.push_str("\r\n");
    s.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    let _ = stream.set_write_timeout(None);
    let mut buf = [0u8; 8192];
    loop {
        match s.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => { if stream.write_all(&buf[..n]).is_err() { break; } let _ = stream.flush(); }
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => {
                // 后端 SSE 空闲时向前端发注释心跳并探测客户端断开，及时释放工作线程与后端连接。
                if stream.write_all(b": keepalive\n\n").is_err() { break; }
                let _ = stream.flush();
            }
            Err(_) => break,
        }
    }
    Ok(())
}

fn handle(mut stream: TcpStream, cfg: Config, snap: Arc<RwLock<Snapshot>>, current: Arc<AtomicU16>, boost: Arc<AtomicU64>, listen_port: u16) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_nodelay(true);
    loop {
    RESP_KEEP.with(|c| c.set(false));
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end;
    loop {
        match stream.read(&mut tmp) {
            Ok(0) => return,
            Ok(n) => {
                buf.extend_from_slice(&tmp[..n]);
                if buf.len() > 70 * 1024 * 1024 { return; }
                if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") { header_end = p; break; }
                if buf.len() > 256 * 1024 { return; }
            }
            Err(_) => return,
        }
    }
    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = head.split("\r\n");
    let first = lines.next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("/");
    let mut content_len = 0usize;
    let mut headers = Vec::new();
    let mut host_header = String::new();
    let mut origin_header = String::new();
    let mut client_keep = true;
    for l in lines {
        let lower = l.to_ascii_lowercase();
        if let Some(v) = lower.strip_prefix("content-length:") {
            content_len = v.trim().parse::<usize>().unwrap_or(0);
        }
        if lower.starts_with("connection:") && lower.contains("close") { client_keep = false; }
        if let Some((_, v)) = l.split_once(':') {
            if lower.starts_with("host:") { host_header = v.trim().to_string(); }
            if lower.starts_with("origin:") { origin_header = v.trim().to_string(); }
        }
        headers.push(l.to_string());
    }
    let body_start = header_end + 4;
    if content_len > 70 * 1024 * 1024 { respond(&mut stream, 413, "application/json", br#"{"ok":false,"code":"body-too-large"}"#, ""); return; }
    while buf.len() < body_start + content_len {
        match stream.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => buf.extend_from_slice(&tmp[..n]),
            Err(_) => break,
        }
    }
    let body = &buf[body_start..std::cmp::min(buf.len(), body_start + content_len)];
    let path = target.split('?').next().unwrap_or("/");
    if !host_allowed(&host_header, listen_port) {
        respond(&mut stream, 403, "application/json; charset=utf-8", br#"{"ok":false,"code":"host-invalid"}"#, "");
        return;
    }
    if method != "GET" && method != "HEAD" && method != "OPTIONS" && !origin_header.is_empty() && !origin_allowed(&origin_header, listen_port) {
        respond(&mut stream, 403, "application/json; charset=utf-8", br#"{"ok":false,"code":"origin-invalid"}"#, "");
        return;
    }
    if method == "POST" && path == "/api/gui/restart" {
        let target_port = match body_port(body) { Some(p) => p, None => { respond(&mut stream, 400, "application/json; charset=utf-8", br#"{"ok":false,"code":"param","error":"port invalid"}"#, ""); return; } };
        let old_port = current.load(Ordering::SeqCst);
        if target_port == old_port { respond(&mut stream, 200, "application/json; charset=utf-8", format!("{{\"ok\":true,\"port\":{},\"switched\":false}}", target_port).as_bytes(), ""); return; }
        let bind_addr = format!("{}:{}", cfg.host, target_port);
        match TcpListener::bind(&bind_addr) {
            Ok(new_listener) => {
                current.store(target_port, Ordering::SeqCst);
                spawn_accept(new_listener, cfg.clone(), snap.clone(), current.clone(), boost.clone(), target_port);
                // 旧端口 60s 过渡：立即自连接唤醒旧 accept 记录过渡起点；60s 后再次自连接触发旧监听退出关闭。
                thread::spawn(move || {
                    let _ = TcpStream::connect(("127.0.0.1", old_port));
                    thread::sleep(Duration::from_secs(60));
                    let _ = TcpStream::connect(("127.0.0.1", old_port));
                });
                let body = format!("{{\"ok\":true,\"port\":{},\"switched\":true,\"oldPort\":{}}}", target_port, old_port);
                respond(&mut stream, 200, "application/json; charset=utf-8", body.as_bytes(), "");
            }
            Err(e) => {
                let body = format!("{{\"ok\":false,\"code\":\"port-busy\",\"error\":\"{}\"}}", json_escape(&e.to_string()));
                respond(&mut stream, 409, "application/json; charset=utf-8", body.as_bytes(), "");
            }
        }
        return;
    }
    let new_port = current.load(Ordering::SeqCst);
    if listen_port != new_port {
        if method == "GET" && !path.starts_with("/api/") && !path.starts_with("/mcp") {
            let loc = format!("Location: http://127.0.0.1:{}{}\r\n", new_port, target);
            respond(&mut stream, 302, "text/plain; charset=utf-8", b"redirect", &loc);
        } else {
            let body = format!("{{\"ok\":false,\"code\":\"port-changed\",\"newPort\":{}}}", new_port);
            let cors = if origin_header.is_empty() { String::new() } else { format!("Access-Control-Allow-Origin: {}\r\nvary: Origin\r\n", origin_header) };
            respond(&mut stream, 409, "application/json; charset=utf-8", body.as_bytes(), &cors);
        }
        return;
    }
    // P2-2：/api/gateway/* 仅供网关内部 poller 直连 Node 后端；经网关访问一律 404，不代理给浏览器。
    if path == "/api/gateway" || path.starts_with("/api/gateway/") {
        respond(&mut stream, 404, "application/json; charset=utf-8", br#"{"ok":false,"code":"not-found"}"#, "");
        return;
    }
    if method == "GET" && path == "/api/mcp-plugins/events" && cfg.backend_port > 0 {
        let _ = proxy_stream(&mut stream, &cfg, target, &headers);
        return;
    }
    if !cfg.no_auth && path.starts_with("/api/") {
        if cfg.backend_port == 0 { respond(&mut stream, 502, "application/json; charset=utf-8", br#"{"ok":false,"code":"backend-unavailable"}"#, ""); return; }
        match proxy(&cfg, method, target, &headers, body) {
            Ok((code, _head, out)) => { boost_after_write(&boost, method, code); respond(&mut stream, code, "application/json; charset=utf-8", &out, ""); },
            Err(_) => respond(&mut stream, 502, "application/json; charset=utf-8", br#"{"ok":false,"code":"backend-unavailable"}"#, ""),
        }
        return;
    }
    if path == "/health" {
        let (age, backend_ok) = {
            let s = snap.read().unwrap();
            let has = s.computed_at_ms.is_some() || s.updated.is_some();
            let age = if has { snapshot_age_ms(&s) } else { 999999 };
            (age, has && age <= 2000)
        };
        let body = format!("{{\"ok\":true,\"name\":\"agent-memory\",\"version\":\"{}\",\"server\":\"rust\",\"executor\":\"rust\",\"auth\":{},\"port\":{},\"pid\":{},\"backend\":{{\"reachable\":{},\"stateAgeMs\":{}}}}}",
            cfg.product_version, if cfg.no_auth { "false" } else { "true" }, listen_port, std::process::id(), if backend_ok { "true" } else { "false" }, age);
        RESP_KEEP.with(|c| c.set(client_keep));
        respond(&mut stream, 200, "application/json; charset=utf-8", body.as_bytes(), "");
        if client_keep { continue; }
        return;
    }
    if method == "GET" && (path == "/api/mcp-plugins" || path == "/api/mcp-plugins/") {
        let (body, age, cta) = { let s = snap.read().unwrap(); (if s.mcp.is_empty() { r#"{"ok":true,"items":[],"total":0,"enabled":true}"#.to_string() } else { s.mcp.clone() }, snapshot_age_ms(&s), s.computed_at_ms) };
        RESP_KEEP.with(|c| c.set(client_keep));
        respond(&mut stream, 200, "application/json; charset=utf-8", body.as_bytes(), &age_headers(age, cta));
        if client_keep { continue; }
        return;
    }
    if method == "GET" && path == "/api/mcp-plugins/summary" {
        let (body, age, cta) = { let s = snap.read().unwrap(); (if s.summary.is_empty() { r#"{"ok":true,"summary":true,"enabled":true,"total":0,"items":[]}"#.to_string() } else { s.summary.clone() }, snapshot_age_ms(&s), s.computed_at_ms) };
        RESP_KEEP.with(|c| c.set(client_keep));
        respond(&mut stream, 200, "application/json; charset=utf-8", body.as_bytes(), &age_headers(age, cta));
        if client_keep { continue; }
        return;
    }
    if method == "GET" && path == "/api/runtime" {
        let (body, age, cta) = { let s = snap.read().unwrap(); (if s.runtime.is_empty() { format!("{{\"ok\":true,\"version\":\"{}\",\"server\":\"rust\"}}", cfg.product_version) } else { s.runtime.clone() }, snapshot_age_ms(&s), s.computed_at_ms) };
        RESP_KEEP.with(|c| c.set(client_keep));
        respond(&mut stream, 200, "application/json; charset=utf-8", body.as_bytes(), &age_headers(age, cta));
        if client_keep { continue; }
        return;
    }
    if method == "GET" && path == "/api/gui/config" {
        let (body, age, cta) = { let s = snap.read().unwrap(); (if s.config.is_empty() { r#"{"ok":true,"params":{}}"#.to_string() } else { s.config.clone() }, snapshot_age_ms(&s), s.computed_at_ms) };
        RESP_KEEP.with(|c| c.set(client_keep));
        respond(&mut stream, 200, "application/json; charset=utf-8", body.as_bytes(), &age_headers(age, cta));
        if client_keep { continue; }
        return;
    }
    if path.starts_with("/api/mcp-plugins/") && path.ends_with("/state") && method == "GET" {
        let id = path.trim_start_matches("/api/mcp-plugins/").trim_end_matches("/state");
        let (mcp, age, cta) = { let s = snap.read().unwrap(); (s.mcp.clone(), snapshot_age_ms(&s), s.computed_at_ms) };
        let needle = format!("\"id\":\"{}\"", json_escape(id));
        if let Some(pos) = mcp.find(&needle) {
            let start = mcp[..pos].rfind('{').unwrap_or(0);
            let mut depth = 0i32;
            let mut end = mcp.len();
            for (i, ch) in mcp[start..].char_indices() {
                if ch == '{' { depth += 1; }
                if ch == '}' { depth -= 1; if depth == 0 { end = start + i + 1; break; } }
            }
            let body = format!("{{\"ok\":true,\"stateAgeMs\":{},\"item\":{}}}", age, &mcp[start..end]);
            RESP_KEEP.with(|c| c.set(client_keep));
            respond(&mut stream, 200, "application/json; charset=utf-8", body.as_bytes(), &age_headers(age, cta));
            if client_keep { continue; }
        } else {
            respond(&mut stream, 404, "application/json; charset=utf-8", br#"{"ok":false,"code":"not-found"}"#, "");
        }
        return;
    }
    if path.starts_with("/api/") || path == "/mcp" {
        if cfg.backend_port == 0 { respond(&mut stream, 502, "application/json; charset=utf-8", br#"{"ok":false,"code":"backend-unavailable"}"#, ""); return; }
        match proxy(&cfg, method, target, &headers, body) {
            Ok((code, _head, out)) => { boost_after_write(&boost, method, code); respond(&mut stream, code, "application/json; charset=utf-8", &out, ""); },
            Err(_) => respond(&mut stream, 502, "application/json; charset=utf-8", br#"{"ok":false,"code":"backend-unavailable"}"#, ""),
        }
        return;
    }
    if method == "GET" && (path == "/" || path == "/index.html") {
        let bytes = INDEX_HTML.get_or_init(|| fs::read(Path::new(&cfg.gui_dir).join("index.html")).unwrap_or_default());
        if !bytes.is_empty() {
            RESP_KEEP.with(|c| c.set(client_keep));
            respond(&mut stream, 200, "text/html; charset=utf-8", bytes, "cache-control: no-cache\r\n");
            if client_keep { continue; }
            return;
        }
    }
    if method == "GET" {
        if let Some(p) = safe_join(&cfg.gui_dir, path) {
            match fs::read(&p) {
                Ok(bytes) => {
                    RESP_KEEP.with(|c| c.set(client_keep));
                    respond(&mut stream, 200, mime_for(path), &bytes, "cache-control: no-cache\r\n");
                    if client_keep { continue; }
                    return;
                }
                Err(_) => { respond(&mut stream, 404, "text/plain; charset=utf-8", b"not found", ""); return; }
            }
        }
        respond(&mut stream, 403, "text/plain; charset=utf-8", b"forbidden", "");
        return;
    }
    respond(&mut stream, 405, "application/json; charset=utf-8", br#"{"ok":false,"code":"method-not-allowed"}"#, "");
    }
}

fn spawn_accept(listener: TcpListener, cfg: Config, snap: Arc<RwLock<Snapshot>>, current: Arc<AtomicU16>, boost: Arc<AtomicU64>, listen_port: u16) {
    let _ = listener.set_nonblocking(false);
    // 阻塞 accept + 每连接独立线程：keep-alive 连接由同一线程持续处理多请求；任意并发连接均有服务线程，不被固定池长连接占满饿死。
    thread::spawn(move || {
        let mut old_since: Option<Instant> = None;
        loop {
            match listener.accept() {
                Ok((s, _)) => {
                    if current.load(Ordering::SeqCst) != listen_port {
                        let since = *old_since.get_or_insert_with(Instant::now);
                        if since.elapsed() >= Duration::from_secs(60) { break; }
                    }
                    let c = cfg.clone();
                    let sn = snap.clone();
                    let cur = current.clone();
                    let bo = boost.clone();
                    thread::spawn(move || handle(s, c, sn, cur, bo, listen_port));
                }
                Err(_) => thread::sleep(Duration::from_millis(5)),
            }
        }
    });
}

fn main() {
    let cfg = parse_args();
    if let Some(m) = cfg.affinity { apply_affinity(m); }
    let snap = Arc::new(RwLock::new(Snapshot::default()));
    let current = Arc::new(AtomicU16::new(cfg.port));
    let boost_until = Arc::new(AtomicU64::new(0));
    start_poller(cfg.clone(), snap.clone(), boost_until.clone());
    let addr = format!("{}:{}", cfg.host, cfg.port);
    let listener = TcpListener::bind(&addr).unwrap_or_else(|e| { eprintln!("alm-gateway: bind {} failed: {}", addr, e); std::process::exit(1); });
    eprintln!("alm-gateway listening on {} (backend_port={})", addr, cfg.backend_port);
    spawn_accept(listener, cfg.clone(), snap.clone(), current.clone(), boost_until.clone(), cfg.port);
    loop { thread::park_timeout(Duration::from_secs(3600)); }
}
