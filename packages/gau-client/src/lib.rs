//! A Tauri-free, async client for the Gau OAuth and bearer session APIs.
//!
//! Run network operations on Tokio. Enable `open` to launch the system browser
//! or `keyring` to persist the bearer token in the OS credential store.

mod client;
mod error;
mod loopback;
mod oauth;
mod session;
mod storage;

pub use client::{Client, LinkAccount, SignIn, REFRESHED_TOKEN_HEADER};
pub use error::{Error, Result};
pub use reqwest;
pub use session::{Account, Session, SessionClaims, User};
#[cfg(all(
    feature = "keyring",
    any(target_os = "windows", target_os = "macos", target_os = "linux")
))]
pub use storage::KeyringTokenStore;
pub use storage::{MemoryTokenStore, TokenStore};
pub use url::Url;

/// Launch the system browser. Pass this as the opener to a browser flow.
#[cfg(feature = "open")]
pub fn open_in_browser(url: &Url) -> std::io::Result<()> {
    open::that_detached(url.as_str())
}
