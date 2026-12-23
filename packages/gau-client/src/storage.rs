use std::sync::{Arc, Mutex};

use zeroize::Zeroizing;

use crate::{Error, Result};

/// Storage for one Gau bearer token. Use a separate slot for each client/session.
///
/// Methods are synchronous, including when called by an async client method.
pub trait TokenStore: Send + Sync {
    fn load(&self) -> Result<Option<String>>;
    fn save(&self, token: &str) -> Result<()>;
    /// Remove any token. Succeeds if there was no stored token.
    fn clear(&self) -> Result<()>;
}

impl<T: TokenStore + ?Sized> TokenStore for Arc<T> {
    fn load(&self) -> Result<Option<String>> {
        (**self).load()
    }

    fn save(&self, token: &str) -> Result<()> {
        (**self).save(token)
    }

    fn clear(&self) -> Result<()> {
        (**self).clear()
    }
}

/// An initially empty, in-process store that does not persist across restarts.
#[derive(Default)]
pub struct MemoryTokenStore(Mutex<Option<Zeroizing<String>>>);

impl TokenStore for MemoryTokenStore {
    fn load(&self) -> Result<Option<String>> {
        let token = self.0.lock().map_err(|_| poisoned())?;
        Ok(token.as_ref().map(|token| token.to_string()))
    }

    fn save(&self, token: &str) -> Result<()> {
        *self.0.lock().map_err(|_| poisoned())? = Some(Zeroizing::new(token.to_owned()));
        Ok(())
    }

    fn clear(&self) -> Result<()> {
        *self.0.lock().map_err(|_| poisoned())? = None;
        Ok(())
    }
}

fn poisoned() -> Error {
    Error::TokenStore("the in-memory token store lock is poisoned".into())
}

#[cfg(all(
    feature = "keyring",
    any(target_os = "windows", target_os = "macos", target_os = "linux")
))]
pub use os::KeyringTokenStore;

#[cfg(all(
    feature = "keyring",
    any(target_os = "windows", target_os = "macos", target_os = "linux")
))]
mod os {
    use super::*;

    /// Store the session token in the Windows, macOS, or Linux credential store.
    ///
    /// Linux requires a running Secret Service. Credential operations may block
    /// while the operating system unlocks the store. Windows rejects tokens
    /// longer than 2,560 bytes.
    pub struct KeyringTokenStore(keyring::Entry);

    impl KeyringTokenStore {
        /// Choose a service and account unique to the application and Gau server.
        pub fn new(service: &str, account: &str) -> Result<Self> {
            if service.is_empty() || account.is_empty() {
                return Err(Error::TokenStore(
                    "the keyring service and account must not be empty".into(),
                ));
            }
            keyring::Entry::new(service, account)
                .map(Self)
                .map_err(keyring_error)
        }
    }

    impl TokenStore for KeyringTokenStore {
        fn load(&self) -> Result<Option<String>> {
            match self.0.get_secret() {
                Ok(token) => String::from_utf8(token)
                    .map(Some)
                    .map_err(|error| Error::TokenStore(Box::new(error.utf8_error()))),
                Err(keyring::Error::NoEntry) => Ok(None),
                Err(error) => Err(keyring_error(error)),
            }
        }

        fn save(&self, token: &str) -> Result<()> {
            self.0.set_secret(token.as_bytes()).map_err(keyring_error)
        }

        fn clear(&self) -> Result<()> {
            match self.0.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(error) => Err(keyring_error(error)),
            }
        }
    }

    fn keyring_error(error: keyring::Error) -> Error {
        Error::TokenStore(Box::new(error))
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn rejects_an_empty_slot_with_a_cause() {
            let Err(error) = KeyringTokenStore::new("", "gau-session") else {
                panic!("an empty service must be rejected");
            };
            let source = std::error::Error::source(&error).unwrap();
            assert!(source.to_string().contains("must not be empty"));
        }

        #[test]
        #[ignore = "writes a temporary credential to the operating system's store"]
        fn holds_the_longest_token_windows_accepts() {
            let account = format!("gau-client-test-{}", std::process::id());
            let store = KeyringTokenStore::new("dev.gau.test", &account).unwrap();
            let token = "x".repeat(2560);
            let saved = store.save(&token).and_then(|()| store.load());
            store.clear().unwrap();
            assert_eq!(saved.unwrap().as_deref(), Some(token.as_str()));
            assert!(store.load().unwrap().is_none());
        }
    }
}
