// Update check for the Rust build. Builds with a built-in key server read
// <server>/updates/sigil-rust.json
// ({"version": "0.4.8", "file": "Sigil-Rust-0.4.8-Windows.zip", "notes": ["What changed", ...]})
// and, when it lists a newer version, show the update bar and "What's new".
// "Update" downloads the new zip, swaps the new Sigil-Rust.exe (and
// WebView2Loader.dll) in for the old ones in the same folder, and restarts.
// It stays a portable app: nothing is installed, and the data folder isn't touched.
use serde_json::{json, Value};
use std::sync::Mutex;
use std::time::Duration;

pub const CHECK_EVERY: Duration = Duration::from_secs(4 * 60 * 60);

#[derive(Default)]
struct State {
    version: Option<String>,
    url: Option<String>,
    notes: Vec<String>,
    error: Option<String>,
}

#[derive(Default)]
pub struct Updater {
    state: Mutex<State>,
}

impl Updater {
    /// `skipped`: the version the user chose to skip (kept in the store).
    pub fn status(&self, skipped: Option<String>) -> Value {
        let st = self.state.lock().unwrap();
        json!({
            "status": if st.version.is_some() { "available" } else { "idle" },
            "version": st.version, "current": env!("CARGO_PKG_VERSION"), "notes": st.notes,
            "skippedVersion": skipped, "portable": true, "selfUpdate": true, "error": st.error,
        })
    }

    pub fn download_url(&self) -> Option<String> {
        self.state.lock().unwrap().url.clone()
    }

    pub async fn check(&self, http: &reqwest::Client, server: &str) {
        let result = async {
            let r = http.get(format!("{server}/updates/sigil-rust.json")).send().await.map_err(|e| e.to_string())?;
            if !r.status().is_success() { return Err(format!("HTTP {}", r.status().as_u16())); }
            r.json::<Value>().await.map_err(|e| e.to_string())
        }.await;
        let mut st = self.state.lock().unwrap();
        match result {
            Ok(v) => {
                st.error = None;
                if let Some((version, file)) = newer_release(&v, env!("CARGO_PKG_VERSION")) {
                    st.url = Some(format!("{server}/updates/{file}"));
                    st.version = Some(version);
                    st.notes = release_notes(v.get("notes"));
                }
            }
            Err(e) => st.error = Some(e.chars().take(200).collect()),
        }
    }
}

/// Download the new version, put it in place of this one and restart.
/// Returns once the restart is scheduled; the caller then exits the app.
pub async fn self_update(http: &reqwest::Client, url: &str) -> Result<(), String> {
    let r = http.get(url).timeout(Duration::from_secs(300)).send().await.map_err(|e| format!("download failed: {e}"))?;
    if !r.status().is_success() { return Err(format!("download failed (HTTP {})", r.status().as_u16())); }
    let bytes = r.bytes().await.map_err(|e| format!("download failed: {e}"))?;
    let files = files_from_zip(&bytes)?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("can't find Sigil's folder")?.to_path_buf();
    for (name, data) in &files {
        let target = if name.eq_ignore_ascii_case("Sigil-Rust.exe") { exe.clone() } else { dir.join(name) };
        replace_file(&target, data).map_err(|e| format!("couldn't replace {name}: {e}"))?;
    }
    restart(&exe)
}

/// Sigil-Rust.exe and WebView2Loader.dll from the release zip (any folder inside it).
pub fn files_from_zip(bytes: &[u8]) -> Result<Vec<(String, Vec<u8>)>, String> {
    use std::io::Read;
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|_| "the download isn't a zip file")?;
    let mut out = vec![];
    for i in 0..zip.len() {
        let mut f = zip.by_index(i).map_err(|e| e.to_string())?;
        let Some(name) = f.name().rsplit('/').next().map(str::to_string) else { continue };
        let wanted = ["Sigil-Rust.exe", "WebView2Loader.dll"].iter().any(|w| w.eq_ignore_ascii_case(&name));
        if !wanted || f.is_dir() { continue; }
        let mut data = vec![];
        f.read_to_end(&mut data).map_err(|e| e.to_string())?;
        if !data.starts_with(b"MZ") { return Err(format!("{name} in the download is damaged")); }
        out.push((name, data));
    }
    if !out.iter().any(|(n, _)| n.eq_ignore_ascii_case("Sigil-Rust.exe")) { return Err("the download has no Sigil-Rust.exe".into()); }
    Ok(out)
}

/// Windows lets a running .exe/.dll be renamed but not overwritten, so the
/// old one moves aside to <name>.old (deleted on the next start).
fn replace_file(target: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    let new = with_suffix(target, ".new");
    std::fs::write(&new, data)?;
    let old = with_suffix(target, ".old");
    let _ = std::fs::remove_file(&old);
    if target.exists() {
        if let Err(e) = std::fs::rename(target, &old) { let _ = std::fs::remove_file(&new); return Err(e); }
    }
    if let Err(e) = std::fs::rename(&new, target) {
        let _ = std::fs::rename(&old, target); // put the old one back
        return Err(e);
    }
    Ok(())
}

fn with_suffix(p: &std::path::Path, suffix: &str) -> std::path::PathBuf {
    let mut s = p.as_os_str().to_os_string();
    s.push(suffix);
    s.into()
}

/// Remove the .old files a previous update left next to the exe.
pub fn clean_up_old_files() {
    let Ok(exe) = std::env::current_exe() else { return };
    let Some(dir) = exe.parent() else { return };
    for name in ["Sigil-Rust.exe.old", "WebView2Loader.dll.old"] { let _ = std::fs::remove_file(dir.join(name)); }
    let _ = std::fs::remove_file(with_suffix(&exe, ".old"));
}

/// Start the new exe two seconds from now, once this one has closed (only one
/// Sigil can run at a time).
#[cfg(windows)]
fn restart(exe: &std::path::Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let exe = exe.to_string_lossy();
    if exe.contains('"') { return Err("odd folder name".into()); }
    std::process::Command::new("cmd")
        .raw_arg(format!("/d /s /c \"ping -n 3 127.0.0.1 >nul & start \"\" \"{exe}\"\""))
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("couldn't restart Sigil: {e}"))
}

#[cfg(not(windows))]
fn restart(exe: &std::path::Path) -> Result<(), String> {
    std::process::Command::new("sh").arg("-c").arg("sleep 2; exec \"$0\"").arg(exe).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// (version, file) when the manifest lists a version newer than `current`.
pub fn newer_release(manifest: &Value, current: &str) -> Option<(String, String)> {
    let version = manifest.get("version")?.as_str()?.trim().trim_start_matches('v');
    let file = manifest.get("file")?.as_str()?.trim();
    let safe = !file.is_empty() && !file.starts_with('.') && file.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c));
    (safe && parse(version)? > parse(current)?).then(|| (version.to_string(), file.to_string()))
}

/// The manifest's "notes": a list of lines, or one string with a line per change.
pub fn release_notes(notes: Option<&Value>) -> Vec<String> {
    let lines: Vec<String> = match notes {
        Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).map(str::to_string).collect(),
        Some(Value::String(s)) => s.lines().map(str::to_string).collect(),
        _ => vec![],
    };
    lines.iter()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(|l| l.trim_start_matches(['-', '*', '•']).trim().replace("**", ""))
        .map(|l| l.chars().take(300).collect())
        .take(30)
        .collect()
}

fn parse(v: &str) -> Option<Vec<u64>> {
    v.split(['-', '+']).next()?.split('.').map(|p| p.parse().ok()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn compares_versions_and_checks_file_names() {
        let m = |v: &str, f: &str| json!({ "version": v, "file": f });
        assert_eq!(newer_release(&m("0.4.8", "Sigil-Rust-0.4.8-Windows.zip"), "0.4.7"), Some(("0.4.8".into(), "Sigil-Rust-0.4.8-Windows.zip".into())));
        assert_eq!(newer_release(&m("0.10.0", "a.zip"), "0.9.9").map(|r| r.0), Some("0.10.0".into()));
        assert_eq!(newer_release(&m("0.4.7", "a.zip"), "0.4.7"), None);
        assert_eq!(newer_release(&m("0.4.6", "a.zip"), "0.4.7"), None);
        assert_eq!(newer_release(&m("0.5.0", "../x.zip"), "0.4.7"), None);
        assert_eq!(newer_release(&m("0.5.0", "a/b.zip"), "0.4.7"), None);
        assert_eq!(newer_release(&m("junk", "a.zip"), "0.4.7"), None);
    }

    #[test]
    fn picks_the_app_files_out_of_the_zip() {
        use std::io::Write;
        let mut buf = std::io::Cursor::new(vec![]);
        {
            let mut z = zip::ZipWriter::new(&mut buf);
            let o = zip::write::SimpleFileOptions::default();
            for (n, d) in [("Sigil-Rust/Sigil-Rust.exe", &b"MZexe"[..]), ("Sigil-Rust/WebView2Loader.dll", b"MZdll"), ("Sigil-Rust/README.txt", b"hi")] {
                z.start_file(n, o).unwrap();
                z.write_all(d).unwrap();
            }
            z.finish().unwrap();
        }
        let files = files_from_zip(buf.get_ref()).unwrap();
        assert_eq!(files.iter().map(|f| f.0.as_str()).collect::<Vec<_>>(), vec!["Sigil-Rust.exe", "WebView2Loader.dll"]);
        assert!(files_from_zip(b"junk").is_err());
    }

    #[test]
    fn swaps_a_file_and_keeps_the_old_one_aside() {
        let dir = std::env::temp_dir().join(format!("sigil-upd-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let t = dir.join("Sigil-Rust.exe");
        std::fs::write(&t, b"old").unwrap();
        replace_file(&t, b"new").unwrap();
        assert_eq!(std::fs::read(&t).unwrap(), b"new");
        assert_eq!(std::fs::read(dir.join("Sigil-Rust.exe.old")).unwrap(), b"old");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_release_notes() {
        assert_eq!(release_notes(Some(&json!(["- One", "Two", ""]))), vec!["One", "Two"]);
        assert_eq!(release_notes(Some(&json!("# 0.4.8\n- **New** thing\n* Fix"))), vec!["New thing", "Fix"]);
        assert!(release_notes(None).is_empty());
    }
}
