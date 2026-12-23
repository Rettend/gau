use serde::{Deserialize, Serialize};

use crate::{error::Error, store::resource_ready};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum AccountStatus {
    Ready,
    IdentityOnly,
    SignedOut,
    ReauthRequired,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub issuer: String,
    pub subject: String,
    pub email: Option<String>,
    pub email_verified: Option<bool>,
    pub name: Option<String>,
    pub picture: Option<String>,
}

/// Account-picker data. Credentials are held separately in the native store.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub id: String,
    pub client_id: String,
    #[serde(flatten)]
    pub identity: Identity,
    pub scopes: Vec<String>,
    pub status: AccountStatus,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Credentials {
    pub access_token: Option<String>,
    pub refresh_token: Option<String>,
    pub id_token: Option<String>,
    pub expires_at: Option<u64>,
    pub refresh_after: Option<u64>,
    pub scopes: Vec<String>,
}

/// What a token refresh returned.
pub(crate) enum Refreshed {
    Renewed(Box<Grant>),
    /// The old refresh token is spent, so the new one must be saved although the rest is unusable.
    Incomplete {
        refresh_token: String,
        error: Error,
    },
}

/// Rotated tokens that tauri-plugin-gau 1.7 saved before checking them.
#[derive(Clone, Deserialize)]
pub(crate) struct PendingRefresh {
    pub candidate: PendingCandidate,
}

#[derive(Clone, Deserialize)]
pub(crate) struct PendingCandidate {
    pub credentials: Credentials,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredAccount {
    pub account: Account,
    pub redirect_uri: String,
    pub revision: u64,
    pub credentials: Option<Credentials>,
    #[serde(default, skip_serializing)]
    pub pending_refresh: Option<PendingRefresh>,
}

impl StoredAccount {
    pub(crate) fn refresh_token(&self) -> Option<&str> {
        self.credentials.as_ref()?.refresh_token.as_deref()
    }

    pub(crate) fn set_credentials(&mut self, identity: Identity, credentials: Credentials) {
        self.account.identity = identity;
        self.account.scopes = credentials.scopes.clone();
        self.account.status = if resource_ready(&credentials) {
            AccountStatus::Ready
        } else {
            AccountStatus::IdentityOnly
        };
        self.credentials = Some(credentials);
    }

    pub(crate) fn clear_credentials(&mut self, status: AccountStatus) {
        self.credentials = None; // includes ID-token and refresh-token login hints
        self.account.scopes.clear();
        self.account.status = status;
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectionState {
    pub version: u32,
    pub host_id: String,
    pub accounts: Vec<StoredAccount>,
}

pub(crate) struct Grant {
    pub client_id: String,
    pub identity: Identity,
    pub credentials: Credentials,
}

pub(crate) struct Attempt {
    pub host_id: String,
    pub state: String,
    pub nonce: String,
    pub verifier: String,
    pub challenge: String,
    pub redirect_uri: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConsentPrompt {
    Consent,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SignInOptions {
    pub account_id: Option<String>,
    pub prompt: Option<ConsentPrompt>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Revocation {
    Revoked,
    NotAttempted,
    Failed,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignOutResult {
    pub account: Account,
    pub revocation: Revocation,
}
