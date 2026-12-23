//! Native encrypted persistence. The lock file is deliberately never removed.
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    ChaCha20Poly1305, Nonce,
};
use fs2::FileExt;
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

use crate::{
    error::{Error, Result},
    models::{AccountStatus, ConnectionState, Credentials},
    protocol::refreshed_identity,
};

const SCHEMA: &str = "gau-chatgpt-connections";
const VERSION: u32 = 1;
const MAX_BYTES: u64 = 16 * 1024 * 1024;
// Outlasts a refresh, which holds the lock through an OpenAI request.
const LOCK_TIMEOUT: Duration = Duration::from_secs(60);
const LOCK_RETRY: Duration = Duration::from_millis(25);
const STATE_FILE: &str = "chatgpt-connections.json.enc";
const LOCK_FILE: &str = "chatgpt-connections.lock";

/// Not exported by the crate: tests can supply a key without touching a user's vault.
pub(crate) trait KeyProvider: Send + Sync {
    fn get(&self) -> Result<Option<Zeroizing<[u8; 32]>>>;
    fn set(&self, key: &[u8; 32]) -> Result<()>;
    /// Remove the key. Succeeds when there is no key.
    fn delete(&self) -> Result<()>;
}

struct OsKeyProvider {
    service: String,
    account: String,
}

impl OsKeyProvider {
    fn entry(&self) -> Result<keyring::Entry> {
        keyring::Entry::new(&self.service, &self.account).map_err(|_| key_error())
    }
}

impl KeyProvider for OsKeyProvider {
    fn get(&self) -> Result<Option<Zeroizing<[u8; 32]>>> {
        match self.entry()?.get_secret() {
            Ok(secret) => {
                let secret = Zeroizing::new(secret);
                if secret.len() != 32 {
                    return Err(unreadable_error());
                }
                let mut key = Zeroizing::new([0; 32]);
                key.copy_from_slice(&secret);
                Ok(Some(key))
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(key_error()),
        }
    }

    fn set(&self, key: &[u8; 32]) -> Result<()> {
        self.entry()?.set_secret(key).map_err(|_| key_error())
    }

    fn delete(&self) -> Result<()> {
        match self.entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(key_error()),
        }
    }
}

#[derive(Clone)]
pub(crate) struct Store {
    directory: PathBuf,
    app_id: String,
    keys: Arc<dyn KeyProvider>,
}

pub(crate) struct LockedStore {
    store: Store,
    // Cloned into blocking jobs, so even dropping an async caller cannot release
    // the OS lock while its read or atomic replacement is still running.
    lock: Arc<File>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    schema: String,
    version: u32,
    nonce: String,
    ciphertext: String,
}

impl Store {
    pub(crate) fn new(directory: PathBuf, app_id: String) -> Result<Self> {
        // Entry creation and all credential-store calls are deferred until use.
        let keys = Arc::new(OsKeyProvider {
            service: format!("{app_id}/gau"),
            account: "chatgpt-store-v1".into(),
        });
        Self::with_keys(directory, app_id, keys)
    }

    pub(crate) fn with_keys(
        directory: PathBuf,
        app_id: String,
        keys: Arc<dyn KeyProvider>,
    ) -> Result<Self> {
        if directory.as_os_str().is_empty()
            || app_id.is_empty()
            || app_id.len() > 512
            || app_id.chars().any(char::is_control)
        {
            return Err(Error::new(
                "invalid_configuration",
                "The connection configuration is invalid.",
            ));
        }
        Ok(Self {
            directory,
            app_id,
            keys,
        })
    }

    pub(crate) async fn lock(&self, cancel: Option<CancellationToken>) -> Result<LockedStore> {
        let store = self.clone();
        blocking(move || {
            if cancel.as_ref().is_some_and(CancellationToken::is_cancelled) {
                return Err(Error::cancelled());
            }
            create_directory(&store.directory)?;
            let lock = open_lock(&store.directory.join(LOCK_FILE))?;
            let deadline = Instant::now() + LOCK_TIMEOUT;
            loop {
                if cancel.as_ref().is_some_and(CancellationToken::is_cancelled) {
                    return Err(Error::cancelled());
                }
                match FileExt::try_lock_exclusive(&lock) {
                    Ok(()) => break,
                    Err(error)
                        if error.kind() == ErrorKind::WouldBlock
                            || error.raw_os_error()
                                == fs2::lock_contended_error().raw_os_error() => {}
                    Err(_) => return Err(io_error()),
                }
                if Instant::now() >= deadline {
                    return Err(Error::new(
                        "store_busy",
                        "The connection store is busy. Try again.",
                    ));
                }
                std::thread::sleep(LOCK_RETRY);
            }
            Ok(LockedStore {
                store,
                lock: Arc::new(lock),
            })
        })
        .await
    }
}

impl LockedStore {
    pub(crate) async fn read(&self) -> Result<Option<ConnectionState>> {
        let store = self.store.clone();
        let lock = self.lock.clone();
        blocking(move || {
            let _lock = lock;
            let Some(bytes) = read_file(&store.directory.join(STATE_FILE))? else {
                return Ok(None);
            };
            let key = store.keys.get()?.ok_or_else(unreadable_error)?;
            let state = decrypt_saved(&store.app_id, &key, &bytes)?;
            Ok(Some(state))
        })
        .await
    }

    pub(crate) async fn write(&self, state: &ConnectionState) -> Result<()> {
        validate_state(state)?;
        let state = state.clone();
        let store = self.store.clone();
        let lock = self.lock.clone();
        // Never race this job against cancellation: it must finish before the
        // caller reports cancellation or returns a rotated credential.
        blocking(move || {
            let _lock = lock;
            let target = store.directory.join(STATE_FILE);
            let saved = read_file(&target)?;
            let key = match store.keys.get()? {
                Some(key) => key,
                None if saved.is_some() => return Err(unreadable_error()),
                None => {
                    let mut key = Zeroizing::new([0; 32]);
                    OsRng.fill_bytes(key.as_mut());
                    store.keys.set(&key)?;
                    key
                }
            };
            // An internal write must never turn corrupt ciphertext into a reset.
            if let Some(bytes) = saved {
                decrypt_saved(&store.app_id, &key, &bytes)?;
            }
            let bytes = encrypt(&store.app_id, &key, &state)?;
            atomic_write(&store.directory, &target, &bytes)
        })
        .await
    }

    /// Delete the saved connections and then their key without reading them,
    /// so an unreadable store can be replaced by connecting again.
    pub(crate) async fn reset(&self) -> Result<()> {
        let store = self.store.clone();
        let lock = self.lock.clone();
        blocking(move || {
            let _lock = lock;
            match fs::remove_file(store.directory.join(STATE_FILE)) {
                Ok(()) => sync_directory(&store.directory)?,
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Err(_) => return Err(io_error()),
            }
            // A key left behind by a failure here is reused by the next write.
            store.keys.delete()
        })
        .await
    }
}

async fn blocking<T: Send + 'static>(
    job: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(job)
        .await
        .map_err(|_| io_error())?
}

fn associated_data(app_id: &str) -> Vec<u8> {
    // The length prefix makes the application namespace unambiguous.
    format!("{SCHEMA}\0{VERSION}\0{}\0{app_id}", app_id.len()).into_bytes()
}

fn encrypt(app_id: &str, key: &[u8; 32], state: &impl Serialize) -> Result<Vec<u8>> {
    let plaintext = Zeroizing::new(serde_json::to_vec(state).map_err(|_| corrupt_error())?);
    if plaintext.len() as u64 > MAX_BYTES {
        return Err(size_error());
    }
    let mut nonce = [0; 12];
    OsRng.fill_bytes(&mut nonce);
    let ciphertext = ChaCha20Poly1305::new(key.into())
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &plaintext,
                aad: &associated_data(app_id),
            },
        )
        .map_err(|_| corrupt_error())?;
    let bytes = serde_json::to_vec(&Envelope {
        schema: SCHEMA.into(),
        version: VERSION,
        nonce: STANDARD.encode(nonce),
        ciphertext: STANDARD.encode(ciphertext),
    })
    .map_err(|_| corrupt_error())?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(size_error());
    }
    Ok(bytes)
}

fn decrypt(app_id: &str, key: &[u8; 32], bytes: &[u8]) -> Result<ConnectionState> {
    let envelope: Envelope = serde_json::from_slice(bytes).map_err(|_| corrupt_error())?;
    if envelope.schema != SCHEMA || envelope.version != VERSION {
        return Err(corrupt_error());
    }
    let nonce = STANDARD
        .decode(envelope.nonce)
        .map_err(|_| corrupt_error())?;
    let ciphertext = STANDARD
        .decode(envelope.ciphertext)
        .map_err(|_| corrupt_error())?;
    if nonce.len() != 12 {
        return Err(corrupt_error());
    }
    let plaintext = Zeroizing::new(
        ChaCha20Poly1305::new(key.into())
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &ciphertext,
                    aad: &associated_data(app_id),
                },
            )
            .map_err(|_| corrupt_error())?,
    );
    let mut state: ConnectionState =
        serde_json::from_slice(&plaintext).map_err(|_| corrupt_error())?;
    for account in &mut state.accounts {
        let Some(pending) = account.pending_refresh.take() else {
            continue;
        };
        let credentials = pending.candidate.credentials;
        match refreshed_identity(credentials.id_token.as_deref(), account) {
            Ok((id_token, identity)) => account.set_credentials(
                identity,
                Credentials {
                    id_token,
                    ..credentials
                },
            ),
            Err(_) => account.clear_credentials(AccountStatus::ReauthRequired),
        }
    }
    Ok(state)
}

/// Read an existing store file. Any failure means only a reset can recover it.
fn decrypt_saved(app_id: &str, key: &[u8; 32], bytes: &[u8]) -> Result<ConnectionState> {
    let state = decrypt(app_id, key, bytes).map_err(|_| unreadable_error())?;
    validate_state(&state).map_err(|_| unreadable_error())?;
    Ok(state)
}

pub(crate) fn resource_ready(credentials: &Credentials) -> bool {
    credentials
        .access_token
        .as_ref()
        .is_some_and(|token| !token.is_empty())
        && ["resource.invoke", "chatgpt.tokens.use.direct"]
            .iter()
            .all(|scope| credentials.scopes.iter().any(|value| value == scope))
}

pub(crate) fn valid_credentials(credentials: &Credentials) -> bool {
    let nonempty = |value: &Option<String>| value.as_ref().is_none_or(|value| !value.is_empty());
    let access = match (&credentials.access_token, credentials.expires_at) {
        (Some(token), Some(expiry)) => !token.is_empty() && expiry > 0,
        (None, None) => credentials
            .id_token
            .as_ref()
            .is_some_and(|value| !value.is_empty()),
        _ => false,
    };
    access
        && nonempty(&credentials.refresh_token)
        && nonempty(&credentials.id_token)
        && credentials.scopes.iter().all(|scope| !scope.is_empty())
}

fn validate_state(state: &ConnectionState) -> Result<()> {
    if state.version != VERSION
        || !state.host_id.strip_prefix("urn:uuid:").is_some_and(|id| {
            id.len() == 36
                && uuid::Uuid::parse_str(id)
                    .is_ok_and(|uuid| uuid.hyphenated().to_string().eq_ignore_ascii_case(id))
        })
    {
        return Err(corrupt_error());
    }
    let mut ids = HashSet::new();
    let mut registrations = HashSet::new();
    for stored in &state.accounts {
        let account = &stored.account;
        if account.id.is_empty()
            || account.client_id.is_empty()
            || account.identity.issuer.is_empty()
            || account.identity.subject.is_empty()
            || !ids.insert(&account.id)
            || !registrations.insert((
                &account.identity.issuer,
                &account.client_id,
                &account.identity.subject,
            ))
            || account.scopes.iter().any(|scope| scope.is_empty())
        {
            return Err(corrupt_error());
        }
        let redirect = url::Url::parse(&stored.redirect_uri).map_err(|_| corrupt_error())?;
        if !stored.redirect_uri.starts_with("http://127.0.0.1:")
            || redirect.scheme() != "http"
            || redirect.host_str() != Some("127.0.0.1")
            || redirect.port().is_none_or(|port| port == 0)
            || redirect.path() != "/auth/callback"
            || !redirect.username().is_empty()
            || redirect.password().is_some()
            || redirect.query().is_some()
            || redirect.fragment().is_some()
        {
            return Err(corrupt_error());
        }
        match &stored.credentials {
            Some(credentials) => {
                let expected = if resource_ready(credentials) {
                    AccountStatus::Ready
                } else {
                    AccountStatus::IdentityOnly
                };
                if !valid_credentials(credentials)
                    || account.scopes != credentials.scopes
                    || account.status != expected
                {
                    return Err(corrupt_error());
                }
            }
            None if !account.scopes.is_empty()
                || !matches!(
                    account.status,
                    AccountStatus::SignedOut | AccountStatus::ReauthRequired
                ) =>
            {
                return Err(corrupt_error());
            }
            None => {}
        }
    }
    Ok(())
}

fn create_directory(directory: &Path) -> Result<()> {
    fs::create_dir_all(directory).map_err(|_| io_error())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(directory, fs::Permissions::from_mode(0o700))
            .map_err(|_| io_error())?;
    }
    Ok(())
}

fn sync_directory(_directory: &Path) -> Result<()> {
    #[cfg(unix)]
    File::open(_directory)
        .and_then(|file| file.sync_all())
        .map_err(|_| io_error())?;
    Ok(())
}

fn read_file(path: &Path) -> Result<Option<Vec<u8>>> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(io_error()),
    };
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| io_error())?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(unreadable_error());
    }
    Ok(Some(bytes))
}

fn open_lock(path: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Prevent deletion/replacement while any process has this file open.
        options.share_mode(0x1 | 0x2);
    }
    options.open(path).map_err(|_| io_error())
}

fn atomic_write(directory: &Path, target: &Path, bytes: &[u8]) -> Result<()> {
    let mut temporary = tempfile::Builder::new()
        .prefix(".gau-chatgpt-")
        .tempfile_in(directory)
        .map_err(|_| io_error())?;
    temporary.write_all(bytes).map_err(|_| io_error())?;
    temporary.as_file().sync_all().map_err(|_| io_error())?;
    let temporary = temporary.into_temp_path(); // close before replacement on Windows
    replace(&temporary, target)?;
    // TempPath cleanup only concerns its now-missing old path, never the target.
    sync_directory(directory)
}

#[cfg(not(windows))]
fn replace(source: &Path, target: &Path) -> Result<()> {
    fs::rename(source, target).map_err(|_| io_error())
}

#[cfg(windows)]
fn replace(source: &Path, target: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(existing: *const u16, replacement: *const u16, flags: u32) -> i32;
    }
    let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let target: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        // REPLACE_EXISTING | WRITE_THROUGH: both file and rename are durable.
        let moved = unsafe { MoveFileExW(source.as_ptr(), target.as_ptr(), 0x1 | 0x8) };
        if moved != 0 {
            return Ok(());
        }
        let code = std::io::Error::last_os_error().raw_os_error();
        // A reader or antivirus can briefly deny replacement on Windows, even
        // with delete sharing. Retry only these failures; never delete the old
        // file or fall back to a non-atomic copy/truncate operation.
        if !matches!(code, Some(5 | 32 | 33)) || Instant::now() >= deadline {
            return Err(io_error());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn io_error() -> Error {
    Error::new(
        "store_unavailable",
        "The connection store could not be accessed.",
    )
}
fn key_error() -> Error {
    Error::new(
        "keystore_unavailable",
        "The operating system credential store is unavailable.",
    )
}
fn size_error() -> Error {
    Error::new(
        "store_too_large",
        "The connection store exceeds its size limit.",
    )
}
fn corrupt_error() -> Error {
    Error::new("invalid_store", "The connection state is invalid.")
}
fn unreadable_error() -> Error {
    Error::new(
        "store_unreadable",
        "The saved connections cannot be read. Reset them to connect again.",
    )
}

#[cfg(test)]
#[path = "store/tests.rs"]
mod tests;

#[cfg(test)]
#[path = "store/test_keys.rs"]
pub(crate) mod test_keys;
