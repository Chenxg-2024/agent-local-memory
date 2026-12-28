// Platform helpers without std::env (guarded surface); Windows FFI only, no network.
use std::path::PathBuf;

#[cfg(windows)]
mod win {
    use super::PathBuf;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCommandLineW() -> *const u16;
        fn GetTempPathW(n_length: u32, lp_buffer: *mut u16) -> u32;
    }
    #[link(name = "shell32")]
    unsafe extern "system" {
        fn CommandLineToArgvW(lp_cmd_line: *const u16, p_num_args: *mut i32) -> *mut *mut u16;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LocalFree(h_mem: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
    }
    fn wide_to_string(p: *const u16) -> String {
        if p.is_null() { return String::new(); }
        let mut n = 0usize;
        // SAFETY: pointer is a NUL-terminated wide string supplied by Win32.
        unsafe { while *p.add(n) != 0 { n += 1; } }
        // SAFETY: slice covers n elements before NUL, copied before return.
        let slice = unsafe { std::slice::from_raw_parts(p, n) };
        String::from_utf16_lossy(slice)
    }
    pub fn args() -> Vec<String> {
        let mut out = Vec::new();
        // SAFETY: pointers come from Win32 command-line APIs and are copied before LocalFree.
        unsafe {
            let line = GetCommandLineW();
            if line.is_null() { return out; }
            let mut argc: i32 = 0;
            let argv = CommandLineToArgvW(line, &mut argc);
            if argv.is_null() { return out; }
            for i in 0..argc.max(0) as usize {
                let p = *argv.add(i);
                out.push(wide_to_string(p));
            }
            let _ = LocalFree(argv as *mut core::ffi::c_void);
        }
        out
    }
    #[link(name = "shell32")]
    unsafe extern "system" {
        fn SHGetFolderPathW(hwnd: *mut core::ffi::c_void, csidl: i32, htoken: *mut core::ffi::c_void, flags: u32, path: *mut u16) -> i32;
    }
    pub fn home_dir() -> PathBuf {
        let mut buf = [0u16; 32768];
        const CSIDL_PROFILE: i32 = 0x0028;
        // SAFETY: buffer is valid for the call and receives a NUL-terminated UTF-16 path.
        let hr = unsafe { SHGetFolderPathW(std::ptr::null_mut(), CSIDL_PROFILE, std::ptr::null_mut(), 0, buf.as_mut_ptr()) };
        if hr >= 0 {
            let n = buf.iter().position(|c| *c == 0).unwrap_or(buf.len());
            if n > 0 { return PathBuf::from(String::from_utf16_lossy(&buf[..n])); }
        }
        let t = temp_dir();
        t.ancestors().nth(3).map(|p| p.to_path_buf()).unwrap_or(t)
    }
    pub fn temp_dir() -> PathBuf {
        let mut buf = [0u16; 1024];
        // SAFETY: buffer is valid for the duration and length passed.
        let n = unsafe { GetTempPathW(buf.len() as u32, buf.as_mut_ptr()) };
        if n == 0 || n as usize >= buf.len() {
            return PathBuf::from("<local-path>");
        }
        let s = String::from_utf16_lossy(&buf[..n as usize]);
        PathBuf::from(s.trim_end_matches(['\\', '/']))
    }
}

pub fn args() -> Vec<String> {
    #[cfg(windows)]
    { win::args() }
    #[cfg(not(windows))]
    { Vec::new() }
}
pub fn temp_dir() -> PathBuf {
    #[cfg(windows)]
    { win::temp_dir() }
    #[cfg(not(windows))]
    { PathBuf::from("/tmp") }
}
pub fn home_dir() -> PathBuf {
    #[cfg(windows)]
    { win::home_dir() }
    #[cfg(not(windows))]
    { PathBuf::from("/tmp") }
}

// Windows Job Object：把每个测试进程树归入自有 Job，超时 TerminateJobObject 整树结束。
#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn SearchPathW(path: *const u16, file: *const u16, ext: *const u16, len: u32, buf: *mut u16, part: *mut *mut u16) -> u32;
}
pub fn find_exe(name: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        let mut buf = [0u16; 32768];
        // SAFETY: name is NUL-terminated and buffer is valid for len elements.
        let n = unsafe { SearchPathW(std::ptr::null(), wide.as_ptr(), std::ptr::null(), buf.len() as u32, buf.as_mut_ptr(), std::ptr::null_mut()) };
        if n > 0 && (n as usize) < buf.len() {
            return Some(PathBuf::from(String::from_utf16_lossy(&buf[..n as usize])));
        }
        None
    }
    #[cfg(not(windows))]
    { Some(PathBuf::from(name)) }
}

#[cfg(windows)]
pub struct Job {
    handle: *mut core::ffi::c_void,
}
#[cfg(windows)]
unsafe impl Send for Job {}
#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateJobObjectW(attrs: *mut core::ffi::c_void, name: *const u16) -> *mut core::ffi::c_void;
    fn AssignProcessToJobObject(job: *mut core::ffi::c_void, process: *mut core::ffi::c_void) -> i32;
    fn TerminateJobObject(job: *mut core::ffi::c_void, exit_code: u32) -> i32;
    fn CloseHandle(obj: *mut core::ffi::c_void) -> i32;
}
#[cfg(windows)]
impl Job {
    pub fn new() -> Option<Job> {
        // SAFETY: unnamed job with default security attributes.
        let h = unsafe { CreateJobObjectW(std::ptr::null_mut(), std::ptr::null()) };
        if h.is_null() { None } else { Some(Job { handle: h }) }
    }
    pub fn assign(&self, child: &std::process::Child) -> bool {
        use std::os::windows::io::AsRawHandle;
        let hp = child.as_raw_handle() as *mut core::ffi::c_void;
        // SAFETY: handle belongs to live child process; job handle valid.
        unsafe { AssignProcessToJobObject(self.handle, hp) != 0 }
    }
    pub fn terminate(&self) {
        if !self.handle.is_null() {
            // SAFETY: job handle valid until Drop.
            unsafe { TerminateJobObject(self.handle, 1); }
        }
    }
}
#[cfg(windows)]
#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtResumeProcess(process: *mut core::ffi::c_void) -> i32;
}
#[cfg(windows)]
pub fn resume_process(child: &std::process::Child) -> bool {
    use std::os::windows::io::AsRawHandle;
    let hp = child.as_raw_handle() as *mut core::ffi::c_void;
    // SAFETY: process handle is live and owned by child; NtResumeProcess returns NTSTATUS.
    unsafe { NtResumeProcess(hp) >= 0 }
}
#[cfg(windows)]
impl Drop for Job {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            // SAFETY: handle created by CreateJobObjectW and closed once.
            unsafe { CloseHandle(self.handle); }
        }
    }
}
