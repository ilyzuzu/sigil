// Secrets (passwords, API key, server code) are encrypted with the OS:
// Windows DPAPI, tied to your Windows user. On other systems this build
// has no keychain backend yet, so secrets can't be saved there (like the
// Electron build without a keyring).

#[cfg(windows)]
mod dpapi {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB};

    fn call(data: &[u8], protect: bool) -> Option<Vec<u8>> {
        let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        // SAFETY: plain Win32 calls; `out` is freed with LocalFree as documented.
        unsafe {
            let ok = if protect {
                CryptProtectData(&input, std::ptr::null(), std::ptr::null(), std::ptr::null(), std::ptr::null(), 0, &mut out)
            } else {
                CryptUnprotectData(&input, std::ptr::null_mut(), std::ptr::null(), std::ptr::null(), std::ptr::null(), 0, &mut out)
            };
            if ok == 0 || out.pbData.is_null() {
                return None;
            }
            let v = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
            LocalFree(out.pbData as _);
            Some(v)
        }
    }

    pub fn protect(data: &[u8]) -> Option<Vec<u8>> { call(data, true) }
    pub fn unprotect(data: &[u8]) -> Option<Vec<u8>> { call(data, false) }
}

use base64::{engine::general_purpose::STANDARD as B64, Engine};

pub fn available() -> bool { cfg!(windows) }
pub fn backend() -> Option<&'static str> { if cfg!(windows) { Some("dpapi") } else { None } }

pub fn encrypt(plain: &str) -> Result<String, String> {
    #[cfg(windows)]
    {
        return dpapi::protect(plain.as_bytes()).map(|b| B64.encode(b)).ok_or_else(|| "Windows couldn’t encrypt the secret".into());
    }
    #[allow(unreachable_code)]
    {
        let _ = plain;
        Err("OS keychain encryption is not available in this build on this system, so secrets cannot be stored safely.".into())
    }
}

pub fn decrypt(b64: &str) -> Result<String, String> {
    if b64.is_empty() {
        return Ok(String::new());
    }
    let raw = B64.decode(b64).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        let plain = dpapi::unprotect(&raw).ok_or("Couldn’t decrypt (was this saved by another Windows user?)")?;
        return String::from_utf8(plain).map_err(|e| e.to_string());
    }
    #[allow(unreachable_code)]
    {
        let _ = raw;
        Err("OS keychain encryption is not available".into())
    }
}

/// Reads secrets written by the Electron build (Chromium's os_crypt: an
/// AES-256-GCM key in "Local State", itself protected by DPAPI). Used once,
/// to import your existing accounts. Windows only.
pub struct ElectronSecrets {
    #[allow(dead_code)]
    key: Option<Vec<u8>>,
}

impl ElectronSecrets {
    pub fn load(electron_dir: &std::path::Path) -> Self {
        #[cfg(windows)]
        {
            let key = (|| {
                let ls: serde_json::Value = serde_json::from_slice(&std::fs::read(electron_dir.join("Local State")).ok()?).ok()?;
                let enc = B64.decode(ls.pointer("/os_crypt/encrypted_key")?.as_str()?).ok()?;
                let enc = enc.strip_prefix(b"DPAPI")?;
                dpapi::unprotect(enc)
            })();
            return Self { key };
        }
        #[allow(unreachable_code)]
        {
            let _ = electron_dir;
            Self { key: None }
        }
    }

    pub fn decrypt(&self, b64: &str) -> Option<String> {
        #[cfg(windows)]
        {
            use aes_gcm::{aead::Aead, Aes256Gcm, KeyInit, Nonce};
            let raw = B64.decode(b64).ok()?;
            let plain = if let Some(rest) = raw.strip_prefix(b"v10") {
                let key = self.key.as_ref()?;
                if rest.len() < 12 + 16 { return None; }
                let cipher = Aes256Gcm::new_from_slice(key).ok()?;
                cipher.decrypt(Nonce::from_slice(&rest[..12]), &rest[12..]).ok()?
            } else {
                dpapi::unprotect(&raw)?
            };
            return String::from_utf8(plain).ok();
        }
        #[allow(unreachable_code)]
        {
            let _ = b64;
            None
        }
    }
}
