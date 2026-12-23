use serde::Deserialize;

/// Client-safe data from `GET /session`. A signed-out response has no user or
/// session, but still lists the providers people can sign in with.
#[derive(Clone, Debug, Deserialize)]
#[non_exhaustive]
pub struct Session {
    pub user: Option<User>,
    pub session: Option<SessionClaims>,
    pub accounts: Option<Vec<Account>>,
    pub providers: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct User {
    pub id: String,
    pub name: Option<String>,
    pub email: Option<String>,
    pub email_verified: Option<bool>,
    pub image: Option<String>,
    pub role: Option<String>,
    pub is_admin: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct SessionClaims {
    pub sub: String,
    pub iat: Option<i64>,
    pub exp: Option<i64>,
    pub impersonated_by: Option<String>,
    pub impersonation_expires_at: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Account {
    pub provider: String,
    pub provider_account_id: String,
}
