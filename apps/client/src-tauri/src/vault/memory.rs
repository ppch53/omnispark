//! In-memory backend — tests and non-secure fallback for unit testing only.

use std::sync::Mutex;

use super::{NativeError, VaultBackend};

pub struct MemoryBackend {
    blob: Mutex<Option<String>>,
}

impl MemoryBackend {
    pub fn new() -> Self {
        Self {
            blob: Mutex::new(None),
        }
    }
}

impl Default for MemoryBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl VaultBackend for MemoryBackend {
    fn read(&self) -> Result<Option<String>, NativeError> {
        Ok(self.blob.lock().expect("memory vault poisoned").clone())
    }
    fn write(&self, blob: &str) -> Result<(), NativeError> {
        *self.blob.lock().expect("memory vault poisoned") = Some(blob.to_string());
        Ok(())
    }
}
