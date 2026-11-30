//! Secure vault: one OS-protected item holding a JSON object {key: value}.
//! Backend trait per platform; a lazy in-memory cache with write-through
//! semantics and revert-on-failure.

use std::collections::BTreeMap;
use std::sync::Mutex;

use crate::ipc::NativeError;

#[cfg(target_os = "android")]
pub mod android;
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub mod apple;
pub mod memory;

pub trait VaultBackend: Send + Sync {
    fn read(&self) -> Result<Option<String>, NativeError>;
    fn write(&self, blob: &str) -> Result<(), NativeError>;
}

pub const MAX_KEY_CHARS: usize = 256;
pub const MAX_VALUE_BYTES: usize = 64 * 1024;
pub const MAX_ENTRIES: usize = 256;
pub const MAX_BLOB_BYTES: usize = 1024 * 1024;

fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && key.chars().count() <= MAX_KEY_CHARS
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-'))
}

pub struct Vault {
    backend: Box<dyn VaultBackend>,
    cache: Mutex<Option<BTreeMap<String, String>>>,
}

impl Vault {
    pub fn new(backend: Box<dyn VaultBackend>) -> Self {
        Self {
            backend,
            cache: Mutex::new(None),
        }
    }

    /// Load the backend blob into the cache if it isn't there yet.
    /// Caller must hold the cache lock.
    fn ensure_cache(
        &self,
        cache: &mut Option<BTreeMap<String, String>>,
    ) -> Result<(), NativeError> {
        if cache.is_some() {
            return Ok(());
        }
        let map = match self.backend.read()? {
            None => BTreeMap::new(),
            Some(blob) => match serde_json::from_str::<BTreeMap<String, String>>(&blob) {
                Ok(m) => m,
                Err(_) => {
                    log::warn!("secure vault blob is corrupt; treating as empty");
                    BTreeMap::new()
                }
            },
        };
        *cache = Some(map);
        Ok(())
    }

    /// Write the blob and update the cache on success. Caller must hold the
    /// cache lock; on write failure the cache is left untouched, which is
    /// what implements revert-on-failure.
    fn store_locked(
        &self,
        cache: &mut Option<BTreeMap<String, String>>,
        map: BTreeMap<String, String>,
    ) -> Result<(), NativeError> {
        let blob = serde_json::to_string(&map)
            .map_err(|_| NativeError::internal("vault serialization failed"))?;
        if blob.len() > MAX_BLOB_BYTES {
            return Err(NativeError::invalid_state("vault blob exceeds 1 MiB"));
        }
        self.backend.write(&blob)?;
        *cache = Some(map);
        Ok(())
    }

    /// Read-modify-write under a single held lock so concurrent mutations
    /// from the main and selection webviews can't lose updates.
    fn mutate(
        &self,
        f: impl FnOnce(&mut BTreeMap<String, String>) -> Result<bool, NativeError>,
    ) -> Result<(), NativeError> {
        let mut cache = self.cache.lock().expect("vault cache poisoned");
        self.ensure_cache(&mut cache)?;
        let mut map = cache.as_ref().expect("cache just ensured").clone();
        if !f(&mut map)? {
            return Ok(()); // no change needed
        }
        self.store_locked(&mut cache, map)
    }

    pub fn load(&self) -> Result<BTreeMap<String, String>, NativeError> {
        let mut cache = self.cache.lock().expect("vault cache poisoned");
        self.ensure_cache(&mut cache)?;
        Ok(cache.as_ref().expect("cache just ensured").clone())
    }

    pub fn set(&self, key: &str, value: &str) -> Result<(), NativeError> {
        if !valid_key(key) {
            return Err(NativeError::invalid_state(
                "vault key must be 1-256 chars of [A-Za-z0-9._:-]",
            ));
        }
        if value.len() > MAX_VALUE_BYTES {
            return Err(NativeError::invalid_state("vault value exceeds 64 KiB"));
        }
        self.mutate(|map| {
            if !map.contains_key(key) && map.len() >= MAX_ENTRIES {
                return Err(NativeError::invalid_state("vault is full (256 entries)"));
            }
            map.insert(key.to_string(), value.to_string());
            Ok(true)
        })
    }

    pub fn remove(&self, key: &str) -> Result<(), NativeError> {
        self.mutate(|map| {
            // removing an absent key is a no-op success
            Ok(map.remove(key).is_some())
        })
    }

    pub fn clear_prefix(&self, prefix: &str) -> Result<(), NativeError> {
        self.mutate(|map| {
            let keys: Vec<String> = map
                .keys()
                .filter(|k| k.starts_with(prefix))
                .cloned()
                .collect();
            if keys.is_empty() {
                return Ok(false);
            }
            for k in keys {
                map.remove(&k);
            }
            Ok(true)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use memory::MemoryBackend;
    use std::sync::atomic::{AtomicBool, Ordering};

    fn vault() -> Vault {
        Vault::new(Box::new(MemoryBackend::new()))
    }

    #[test]
    fn set_load_roundtrip() {
        let v = vault();
        v.set("k1", "value1").unwrap();
        v.set("k2", "value2").unwrap();
        let map = v.load().unwrap();
        assert_eq!(map.get("k1").map(String::as_str), Some("value1"));
        assert_eq!(map.get("k2").map(String::as_str), Some("value2"));
        assert_eq!(map.len(), 2);
    }

    #[test]
    fn invalid_keys_rejected() {
        let v = vault();
        assert!(v.set("", "x").is_err());
        assert!(v.set("has space", "x").is_err());
        assert!(v.set("unicode-密钥", "x").is_err());
        assert!(v.set(&"a".repeat(257), "x").is_err());
        assert!(v.set(&"a".repeat(256), "x").is_ok());
        assert!(v.set("ok.key_1:x-y", "x").is_ok());
    }

    #[test]
    fn value_size_limit() {
        let v = vault();
        assert!(v.set("k", &"x".repeat(MAX_VALUE_BYTES)).is_ok());
        assert!(v.set("k", &"x".repeat(MAX_VALUE_BYTES + 1)).is_err());
    }

    #[test]
    fn entry_count_limit() {
        let v = vault();
        for i in 0..MAX_ENTRIES {
            v.set(&format!("key{i}"), "v").unwrap();
        }
        assert!(v.set("one-more", "v").is_err());
        // overwriting an existing key is still fine
        assert!(v.set("key0", "v2").is_ok());
    }

    struct Shared(MemoryBackend, std::sync::Arc<AtomicBool>);
    impl VaultBackend for Shared {
        fn read(&self) -> Result<Option<String>, NativeError> {
            self.0.read()
        }
        fn write(&self, blob: &str) -> Result<(), NativeError> {
            if self.1.load(Ordering::SeqCst) {
                return Err(NativeError::internal("backend write failure"));
            }
            self.0.write(blob)
        }
    }

    #[test]
    fn write_failure_reverts_memory_change() {
        let fail = std::sync::Arc::new(AtomicBool::new(false));
        let inner = MemoryBackend::new();
        let v = Vault::new(Box::new(Shared(inner, fail.clone())));
        v.set("k", "good").unwrap();
        fail.store(true, Ordering::SeqCst);
        assert!(v.set("k", "bad").is_err());
        fail.store(false, Ordering::SeqCst);
        // in-memory state must not show the failed write
        let map = v.load().unwrap();
        assert_eq!(map.get("k").map(String::as_str), Some("good"));
    }

    #[test]
    fn remove_and_clear_prefix() {
        let v = vault();
        v.set("tok.a", "1").unwrap();
        v.set("tok.b", "2").unwrap();
        v.set("other", "3").unwrap();
        v.remove("tok.a").unwrap();
        assert!(!v.load().unwrap().contains_key("tok.a"));
        v.clear_prefix("tok.").unwrap();
        let map = v.load().unwrap();
        assert!(!map.contains_key("tok.b"));
        assert_eq!(map.get("other").map(String::as_str), Some("3"));
    }

    #[test]
    fn concurrent_sets_no_lost_updates() {
        use std::sync::Arc;
        let v = Arc::new(vault());
        let mut handles = vec![];
        for t in 0..8 {
            let vc = v.clone();
            handles.push(std::thread::spawn(move || {
                for i in 0..25 {
                    vc.set(&format!("t{t}.k{i}"), "x").unwrap();
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let map = v.load().unwrap();
        assert_eq!(map.len(), 200);
    }

    #[test]
    fn corrupt_blob_treated_as_empty() {
        let inner = MemoryBackend::new();
        inner.write("not json {{{").unwrap();
        let v = Vault::new(Box::new(inner));
        let map = v.load().unwrap();
        assert!(map.is_empty());
    }
}
