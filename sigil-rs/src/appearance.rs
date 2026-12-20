// Theme definitions and validation for user customisation.
use crate::util::js_number;
use regex::Regex;
use serde_json::{json, Value};
use std::sync::OnceLock;

pub fn color_keys() -> Value {
    json!({
        "bg": "App background",
        "panel": "Cards",
        "panel2": "Inner panels & inputs",
        "line": "Borders",
        "text": "Text",
        "muted": "Secondary text",
        "gold": "Titles & level ring",
        "accent": "Buttons & highlights",
        "win": "Wins",
        "loss": "Losses"
    })
}

pub fn presets() -> Value {
    json!({
        "Sigil Chrome (default)": { "bg": "#060709", "panel": "#0d0f13", "panel2": "#14171d", "line": "#2a2e36", "text": "#eceff3", "muted": "#8c929c", "gold": "#d5dae1", "accent": "#c9d1db", "win": "#4fc58f", "loss": "#e5575f" },
        "Hextech": { "bg": "#0b0f17", "panel": "#131a26", "panel2": "#1a2333", "line": "#263247", "text": "#e6ebf3", "muted": "#8b97ab", "gold": "#c8aa6e", "accent": "#0ac8b9", "win": "#3fb68b", "loss": "#e0525a" },
        "Noxus": { "bg": "#120a0b", "panel": "#1d1113", "panel2": "#28171a", "line": "#3d2226", "text": "#f2e6e6", "muted": "#a88d90", "gold": "#d4a24c", "accent": "#d63b3b", "win": "#4cb782", "loss": "#ff5c5c" },
        "Shadow Isles": { "bg": "#061412", "panel": "#0c201d", "panel2": "#122b27", "line": "#1d3f39", "text": "#dff5ef", "muted": "#7fa59c", "gold": "#5ee6c4", "accent": "#2fe0a8", "win": "#4fd39a", "loss": "#e46a7a" },
        "Piltover": { "bg": "#14110b", "panel": "#201b12", "panel2": "#2a2418", "line": "#3e3524", "text": "#f6eedc", "muted": "#ad9f84", "gold": "#e8b04b", "accent": "#e8913a", "win": "#6ac27a", "loss": "#e0604f" },
        "Arcane Violet": { "bg": "#0e0a17", "panel": "#181126", "panel2": "#211833", "line": "#33264a", "text": "#ece6f7", "muted": "#9a8db3", "gold": "#d6a6ff", "accent": "#ff4fb4", "win": "#52d1a0", "loss": "#ff6b81" },
        "Freljord": { "bg": "#0a1119", "panel": "#122030", "panel2": "#192a3d", "line": "#27405a", "text": "#e8f3fb", "muted": "#8aa6bd", "gold": "#9fd8ff", "accent": "#4fb1ff", "win": "#47c494", "loss": "#e66070" },
        "Light": { "bg": "#eef1f6", "panel": "#ffffff", "panel2": "#f2f4f8", "line": "#d6dce6", "text": "#18202c", "muted": "#5f6b7d", "gold": "#9a7a35", "accent": "#0a8f86", "win": "#1f9d6b", "loss": "#cf3d47" }
    })
}

pub fn preset_extras() -> Value {
    json!({ "Sigil Chrome (default)": { "cardOpacity": 82, "cardBlur": 6 } })
}

pub fn default_appearance() -> Value {
    json!({
        "colors": presets()["Sigil Chrome (default)"].clone(),
        "finish": "chrome",
        "background": { "file": null, "fit": "cover", "dim": 40, "blur": 0, "loop": true },
        "cardOpacity": 82,
        "cardBlur": 6,
        "radius": 12,
        "fontScale": 100,
        "cardWidth": 340
    })
}

/// Video background extensions (everything else is an image).
pub const VIDEO_EXTS: [&str; 2] = ["mp4", "webm"];
pub const MAX_BG_IMAGE_MB: u64 = 100;
pub const MAX_BG_VIDEO_MB: u64 = 1024;
/// GIFs above this ask before use: every frame is decoded into memory.
pub const BIG_GIF_MB: u64 = 20;

/// Warning text when `file` is a GIF large enough to slow the app (mirrors store.js bigGifWarning).
pub fn big_gif_warning(file: &std::path::Path) -> Option<String> {
    let ext = file.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    if ext != "gif" { return None; }
    let mb = std::fs::metadata(file).ok()?.len() as f64 / (1024.0 * 1024.0);
    if mb <= BIG_GIF_MB as f64 { return None; }
    Some(format!("This GIF is {} MB. Large GIFs use a lot of memory and can make Sigil feel slow or laggy. For smoother playback, convert it to an MP4.\n\nUse it anyway?", mb.round()))
}

pub fn bg_file_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^[\w-]+\.(png|jpe?g|gif|webp|mp4|webm)$").unwrap())
}

fn clamp(v: Option<&Value>, lo: f64, hi: f64, d: &Value) -> Value {
    match js_number(v) {
        Some(n) => num(n.max(lo).min(hi)),
        None => d.clone(),
    }
}

fn num(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 1e15 { json!(n as i64) } else { json!(n) }
}

pub fn sanitize(input: &Value) -> Value {
    let mut out = default_appearance();
    static HEX: OnceLock<Regex> = OnceLock::new();
    let hex = HEX.get_or_init(|| Regex::new(r"(?i)^#[0-9a-f]{6}$").unwrap());
    if let Some(keys) = color_keys().as_object() {
        for k in keys.keys() {
            if let Some(c) = input.pointer(&format!("/colors/{k}")).and_then(Value::as_str) {
                if hex.is_match(c) {
                    out["colors"][k] = json!(c.to_lowercase());
                }
            }
        }
    }
    let empty = json!({});
    let bg = input.get("background").filter(|b| b.is_object()).unwrap_or(&empty);
    if let Some(f) = bg.get("file") {
        out["background"]["file"] = match f.as_str() {
            Some(s) if bg_file_re().is_match(s) => json!(s),
            _ => Value::Null,
        };
    }
    if let Some(fit) = bg.get("fit").and_then(Value::as_str) {
        if ["cover", "contain", "tile", "stretch"].contains(&fit) {
            out["background"]["fit"] = json!(fit);
        }
    }
    out["background"]["dim"] = clamp(bg.get("dim"), 0.0, 95.0, &out["background"]["dim"].clone());
    out["background"]["blur"] = clamp(bg.get("blur"), 0.0, 30.0, &out["background"]["blur"].clone());
    if let Some(l) = bg.get("loop").and_then(Value::as_bool) {
        out["background"]["loop"] = json!(l);
    }
    for (k, lo, hi) in [("cardOpacity", 20.0, 100.0), ("cardBlur", 0.0, 30.0), ("radius", 0.0, 24.0), ("fontScale", 80.0, 130.0), ("cardWidth", 280.0, 520.0)] {
        let d = out[k].clone();
        out[k] = clamp(input.get(k), lo, hi, &d);
    }
    if let Some(f) = input.get("finish").and_then(Value::as_str) {
        if ["chrome", "flat"].contains(&f) {
            out["finish"] = json!(f);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn big_gif_warning() {
        let dir = std::env::temp_dir().join(format!("sigil-gif-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let small = dir.join("a.gif");
        std::fs::write(&small, b"GIF89a").unwrap();
        assert!(super::big_gif_warning(&small).is_none());
        let big = dir.join("b.gif");
        std::fs::File::create(&big).unwrap().set_len(25 * 1024 * 1024).unwrap();
        assert!(super::big_gif_warning(&big).unwrap().contains("25 MB"));
        let video = dir.join("c.mp4");
        std::fs::File::create(&video).unwrap().set_len(25 * 1024 * 1024).unwrap();
        assert!(super::big_gif_warning(&video).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
