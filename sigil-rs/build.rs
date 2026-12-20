// Embeds the built-in Riot API key (scrambled the same way as the Electron
// build: reversed, then base64) when `builtin-key.txt` exists next to this
// file. That file is git-ignored. Without it the app asks for a key in Settings.
fn main() {
    println!("cargo:rerun-if-changed=builtin-key.txt");
    let scrambled = std::fs::read_to_string("builtin-key.txt").unwrap_or_default();
    println!("cargo:rustc-env=SIGIL_SCRAMBLED_KEY={}", scrambled.trim());
    tauri_build::build()
}
