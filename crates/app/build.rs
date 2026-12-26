fn main() {
    let ver = std::env::var("CARGO_PKG_VERSION").expect("CARGO_PKG_VERSION");
    let out_dir = std::path::PathBuf::from(std::env::var_os("OUT_DIR").expect("OUT_DIR"));
    let src = std::fs::read_to_string("../../sdm_extension/manifest.chromium.json").expect("manifest.chromium.json");
    let stamped: String = src
        .lines()
        .map(|l| {
            if l.trim_start().starts_with("\"version\":") {
                format!("  \"version\": \"{ver}\",\n")
            } else {
                format!("{l}\n")
            }
        })
        .collect();
    std::fs::write(out_dir.join("manifest.chromium.json"), stamped).expect("write stamped manifest");

    // Bake the fixed Chromium extension ID into the binary.
    let id = std::fs::read_to_string("../../sdm_extension/EXTENSION_ID").expect("sdm_extension/EXTENSION_ID");
    println!("cargo:rustc-env=SDM_EXTENSION_ID={}", id.trim());
    println!("cargo:rerun-if-env-changed=CARGO_PKG_VERSION");
    println!("cargo:rerun-if-changed=../../Cargo.toml");
    println!("cargo:rerun-if-changed=../../sdm_extension");
    println!("cargo:rerun-if-changed=../../packaging");

    let cfg = slint_build::CompilerConfiguration::new().with_style("fluent".into());
    slint_build::compile_with_config("ui/app.slint", cfg).unwrap();
}
