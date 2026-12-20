// First run: copy accounts, settings, theme and caches from the Electron
// build's data folder (read-only; the Electron app is left untouched).
// Secrets are decrypted with the Electron key and re-encrypted for this app.
use crate::crypto::{self, ElectronSecrets};
use serde_json::Value;
use std::path::Path;

fn copy_dir(src: &Path, dst: &Path) {
    let Ok(rd) = std::fs::read_dir(src) else { return };
    let _ = std::fs::create_dir_all(dst);
    for e in rd.flatten() {
        if e.file_type().map(|t| t.is_file()).unwrap_or(false) {
            let _ = std::fs::copy(e.path(), dst.join(e.file_name()));
        }
    }
}

/// Returns a short note on what was imported, or None if nothing was.
pub fn import_from_electron(src: &Path, dst: &Path) -> Option<String> {
    if dst.join("accounts.json").exists() { return None; }
    let mut data: Value = serde_json::from_slice(&std::fs::read(src.join("accounts.json")).ok()?).ok()?;
    let secrets = ElectronSecrets::load(src);
    let (mut ok, mut lost) = (0, 0);
    let mut convert = |v: &mut Value| {
        let Some(s) = v.as_str().filter(|s| !s.is_empty()) else { return };
        match secrets.decrypt(s).and_then(|p| crypto::encrypt(&p).ok()) {
            Some(n) => { *v = Value::String(n); ok += 1; }
            None => { *v = Value::Null; lost += 1; }
        }
    };
    convert(&mut data["apiKey"]);
    convert(&mut data["serverCode"]);
    if let Some(accs) = data["accounts"].as_array_mut() {
        for a in accs {
            if let Some(p) = a.get_mut("password") { convert(p); }
        }
    }
    let _ = std::fs::create_dir_all(dst);
    std::fs::write(dst.join("accounts.json"), serde_json::to_string_pretty(&data).ok()?).ok()?;
    for f in ["match-cache.json", "pros-leaguepedia.json", "pros-lolpros.json", "tracker.json"] {
        let _ = std::fs::copy(src.join(f), dst.join(f));
    }
    copy_dir(&src.join("backgrounds"), &dst.join("backgrounds"));
    copy_dir(&src.join("emblems"), &dst.join("emblems"));
    let n = data["accounts"].as_array().map(|a| a.len()).unwrap_or(0);
    Some(format!("Imported {n} accounts from Sigil ({ok} secrets carried over, {lost} couldn't be)"))
}
