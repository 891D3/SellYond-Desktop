use std::{env, process::Command};

fn main() {
    tauri_build::build();
    println!("cargo:rerun-if-env-changed=SELLYOND_SOURCE_SHA");
    let configured = env::var("SELLYOND_SOURCE_SHA").ok();
    let git_sha = Command::new("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .output()
        .ok()
        .filter(|result| result.status.success())
        .and_then(|result| String::from_utf8(result.stdout).ok())
        .map(|value| value.trim().to_owned());
    let working_tree_clean = Command::new("git").args(["status", "--porcelain"]).current_dir(env!("CARGO_MANIFEST_DIR")).output().ok().is_some_and(|result| result.status.success() && result.stdout.is_empty());
    let build_source = configured.or_else(|| git_sha.map(|sha| if working_tree_clean { sha } else { format!("{sha}-dirty") }))
        .filter(|value| value.len() == 40 && value.bytes().all(|byte| byte.is_ascii_hexdigit()) || value.ends_with("-dirty") && value[..value.len() - 6].len() == 40 && value[..value.len() - 6].bytes().all(|byte| byte.is_ascii_hexdigit()))
        .unwrap_or_else(|| "unknown".to_owned());
    println!("cargo:rustc-env=SELLYOND_SOURCE_SHA={build_source}");
}
