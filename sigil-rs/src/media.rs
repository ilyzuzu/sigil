// Serving background files with HTTP Range support (mirrors app/src/media.js).
// WebView2 asks for byte ranges to play, seek and loop MP4/WEBM backgrounds.
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use tauri::http::{Response, StatusCode};

/// Largest slice sent per range reply; the webview asks again for the rest.
const MAX_CHUNK: u64 = 4 * 1024 * 1024;

pub fn mime_for(path: &Path) -> &'static str {
    match path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        _ => "application/octet-stream",
    }
}

#[derive(Debug, PartialEq)]
pub enum Range {
    /// No usable Range header: send the whole file.
    Whole,
    /// Inclusive byte range.
    Part(u64, u64),
    /// Can't be satisfied (416).
    Unsatisfiable,
}

/// Parses a single "bytes=a-b" range, like app/src/media.js parseRange.
pub fn parse_range(header: Option<&str>, size: u64) -> Range {
    let Some(spec) = header.map(str::trim).and_then(|h| h.strip_prefix("bytes=")) else { return Range::Whole };
    if spec.contains(',') { return Range::Whole; }
    let Some((a, b)) = spec.split_once('-') else { return Range::Whole };
    let num = |s: &str| if s.is_empty() || !s.bytes().all(|c| c.is_ascii_digit()) { None } else { s.parse::<u64>().ok() };
    let (start, end) = match (a.is_empty(), b.is_empty()) {
        (true, true) => return Range::Whole,
        (true, false) => {
            let Some(n) = num(b) else { return Range::Whole };
            if n == 0 { return Range::Unsatisfiable; }
            (size.saturating_sub(n), size.saturating_sub(1))
        }
        _ => {
            let Some(s) = num(a) else { return Range::Whole };
            let e = if b.is_empty() { size.saturating_sub(1) } else { match num(b) { Some(e) => e.min(size.saturating_sub(1)), None => return Range::Whole } };
            (s, e)
        }
    };
    if size == 0 || start >= size || start > end { return Range::Unsatisfiable; }
    Range::Part(start, end)
}

fn not_found() -> Response<Vec<u8>> {
    Response::builder().status(StatusCode::NOT_FOUND).body(b"not found".to_vec()).unwrap()
}

/// Reply for a background file request, honouring the Range header.
pub fn ranged_file_response(path: Option<&Path>, range_header: Option<&str>) -> Response<Vec<u8>> {
    let Some(path) = path else { return not_found() };
    let Ok(mut f) = std::fs::File::open(path) else { return not_found() };
    let size = f.metadata().map(|m| m.len()).unwrap_or(0);
    let mime = mime_for(path);
    let base = || Response::builder().header("Content-Type", mime).header("Accept-Ranges", "bytes").header("Cache-Control", "no-cache");
    match parse_range(range_header, size) {
        Range::Whole => {
            let mut buf = Vec::with_capacity(size as usize);
            if f.read_to_end(&mut buf).is_err() { return not_found(); }
            base().body(buf).unwrap()
        }
        Range::Unsatisfiable => base()
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header("Content-Range", format!("bytes */{size}"))
            .body(Vec::new())
            .unwrap(),
        Range::Part(start, end) => {
            let end = end.min(start + MAX_CHUNK - 1);
            let len = end - start + 1;
            let mut buf = vec![0u8; len as usize];
            if f.seek(SeekFrom::Start(start)).is_err() || f.read_exact(&mut buf).is_err() { return not_found(); }
            base()
                .status(StatusCode::PARTIAL_CONTENT)
                .header("Content-Range", format!("bytes {start}-{end}/{size}"))
                .header("Content-Length", len.to_string())
                .body(buf)
                .unwrap()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges() {
        assert_eq!(parse_range(None, 100), Range::Whole);
        assert_eq!(parse_range(Some("bytes=0-"), 100), Range::Part(0, 99));
        assert_eq!(parse_range(Some("bytes=10-19"), 100), Range::Part(10, 19));
        assert_eq!(parse_range(Some("bytes=90-500"), 100), Range::Part(90, 99));
        assert_eq!(parse_range(Some("bytes=-10"), 100), Range::Part(90, 99));
        assert_eq!(parse_range(Some("bytes=100-"), 100), Range::Unsatisfiable);
        assert_eq!(parse_range(Some("bytes=5-2"), 100), Range::Unsatisfiable);
        assert_eq!(parse_range(Some("bytes=0-1,5-6"), 100), Range::Whole);
        assert_eq!(parse_range(Some("items=0-1"), 100), Range::Whole);
    }

    #[test]
    fn serves_parts() {
        let dir = std::env::temp_dir().join(format!("sigil-media-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("clip.mp4");
        std::fs::write(&f, b"0123456789").unwrap();
        let r = ranged_file_response(Some(&f), Some("bytes=2-5"));
        assert_eq!(r.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(r.headers()["content-type"], "video/mp4");
        assert_eq!(r.headers()["content-range"], "bytes 2-5/10");
        assert_eq!(r.body(), b"2345");
        assert_eq!(ranged_file_response(Some(&f), None).body(), b"0123456789");
        assert_eq!(ranged_file_response(Some(&f), Some("bytes=20-")).status(), StatusCode::RANGE_NOT_SATISFIABLE);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
