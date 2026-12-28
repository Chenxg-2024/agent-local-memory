mod ops;
mod sha;
mod sys;

use std::path::PathBuf;

fn main() {
    let args = sys::args();
    let rest: Vec<String> = if args.len() > 1 { args[1..].to_vec() } else { Vec::new() };
    if rest.is_empty() || ops::has_flag(&rest, "--help") || rest[0] == "help" {
        println!("alm-fastcheck {} - subcommands: inventory|selfcheck|consistency|regress|fix|clean|bench|selftest", ops::TOOL_VERSION);
        std::process::exit(0);
    }
    let cmd = rest[0].as_str();
    let root = ops::arg(&rest, "--root").map(PathBuf::from).unwrap_or_else(|| std::fs::canonicalize(".").unwrap_or_else(|_| PathBuf::from(".")));
    let runtime = ops::arg(&rest, "--runtime").map(PathBuf::from);
    let cache_override = ops::arg(&rest, "--cache-dir").map(PathBuf::from);
    let code = match cmd {
        "inventory" => ops::cmd_inventory(&root, &rest),
        "selftest" => ops::selftest(),
        "selfcheck" => ops::run_selfcheck_json(&root, runtime.as_deref(), ops::has_flag(&rest, "--json")),
        "consistency" => ops::run_consistency_json(&root, runtime.as_deref(), ops::has_flag(&rest, "--no-cache"), ops::has_flag(&rest, "--json"), cache_override.as_deref()),
        "fix" => ops::cmd_fix(&root, &rest),
        "regress" => ops::cmd_regress(&root, &rest),
        "clean" => ops::cmd_clean(&rest),
        "bench" => ops::cmd_bench(&root, runtime.as_deref(), &rest),
        "version" => { println!("alm-fastcheck {}", ops::TOOL_VERSION); 0 }
        other => { eprintln!("unknown subcommand: {}", other); 2 }
    };
    std::process::exit(code);
}
