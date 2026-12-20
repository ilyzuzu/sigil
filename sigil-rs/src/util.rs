use serde_json::Value;
use std::fmt;

/// Error that reaches the page as `{ ok: false, error, status }`.
#[derive(Debug, Clone)]
pub struct AppError {
    pub msg: String,
    pub status: Option<u16>,
}

impl AppError {
    pub fn new(msg: impl Into<String>) -> Self {
        Self { msg: msg.into(), status: None }
    }
    pub fn status(status: u16, msg: impl Into<String>) -> Self {
        Self { msg: msg.into(), status: Some(status) }
    }
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.msg)
    }
}

impl From<String> for AppError {
    fn from(s: String) -> Self { Self::new(s) }
}
impl From<&str> for AppError {
    fn from(s: &str) -> Self { Self::new(s) }
}
impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self { Self::new(e.to_string()) }
}
impl From<serde_json::Error> for AppError {
    fn from(e: serde_json::Error) -> Self { Self::new(e.to_string()) }
}
impl From<reqwest::Error> for AppError {
    fn from(e: reqwest::Error) -> Self { Self::new(e.to_string()) }
}

pub type Res<T> = Result<T, AppError>;

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// JavaScript `Number(v)`: None where JS would give NaN or the value is missing.
pub fn js_number(v: Option<&Value>) -> Option<f64> {
    match v? {
        Value::Null => Some(0.0),
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::Number(n) => n.as_f64(),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() { Some(0.0) } else { t.parse::<f64>().ok().filter(|n| n.is_finite()) }
        }
        _ => None,
    }
}

/// JavaScript `String(v)` for the plain values the page sends.
pub fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        other => other.to_string(),
    }
}

pub fn get_str<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

/// encodeURIComponent
pub fn enc(s: &str) -> String {
    use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
    const SET: &AsciiSet = &NON_ALPHANUMERIC
        .remove(b'-').remove(b'_').remove(b'.').remove(b'!').remove(b'~')
        .remove(b'*').remove(b'\'').remove(b'(').remove(b')');
    utf8_percent_encode(s, SET).to_string()
}

pub fn write_atomic(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, path)
}
