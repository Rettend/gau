use std::{
    io,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use reqwest::{
    header::{ACCEPT, ORIGIN},
    Method, RequestBuilder, Response, StatusCode,
};
use serde::Deserialize;
use url::{Host, Url};
use zeroize::Zeroizing;

use crate::{
    loopback::Loopback,
    oauth::{self, Attempt},
    Error, MemoryTokenStore, Result, Session, TokenStore,
};

pub const REFRESHED_TOKEN_HEADER: &str = "x-refreshed-token";

/// A client for a Gau auth mount such as `https://app.example.com/api/auth`.
/// Clones share the same session and token store.
#[derive(Clone)]
pub struct Client {
    base_url: Url,
    http: reqwest::Client,
    state: Arc<SessionState>,
}

struct SessionState {
    tokens: Box<dyn TokenStore>,
    // Counts sign-ins and sign-outs. Hold the lock while using `tokens`, never during a request.
    generation: Mutex<u64>,
}

impl SessionState {
    fn new(tokens: impl TokenStore + 'static) -> Arc<Self> {
        Arc::new(Self {
            tokens: Box::new(tokens),
            generation: Mutex::new(0),
        })
    }

    fn lock(&self) -> MutexGuard<'_, u64> {
        self.generation
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    fn load(&self) -> Result<Option<Zeroizing<String>>> {
        Ok(self.tokens.load()?.map(Zeroizing::new))
    }

    fn is_current(&self, sent_token: &str) -> Result<bool> {
        Ok(self.load()?.is_some_and(|token| *token == sent_token))
    }
}

impl Client {
    /// Use the default rustls HTTP client and an in-memory token store. It
    /// trusts the certificates the operating system trusts, or Mozilla's
    /// bundled root certificates on Android.
    ///
    /// `base_url` must include the auth path and use HTTPS (HTTP is allowed
    /// for localhost and loopback IP addresses).
    pub fn new(base_url: impl AsRef<str>) -> Result<Self> {
        let base_url = parse_base(base_url.as_ref())?;
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .referer(false)
            .timeout(Duration::from_secs(30));
        // The system certificate check needs a Java component there.
        #[cfg(target_os = "android")]
        let http = http.tls_certs_only(
            webpki_root_certs::TLS_SERVER_ROOT_CERTS
                .iter()
                .map(|root| reqwest::Certificate::from_der(root))
                .collect::<reqwest::Result<Vec<_>>>()
                .map_err(Error::request)?,
        );
        let http = http.build().map_err(Error::request)?;
        Ok(Self::from_parts(base_url, http))
    }

    /// Use a caller-configured HTTP client instead of the default one.
    ///
    /// Disable redirects and cookie handling on this client: Gau expects
    /// bearer-only requests, and token exchange bodies must not be forwarded.
    pub fn with_http_client(base_url: impl AsRef<str>, http: reqwest::Client) -> Result<Self> {
        Ok(Self::from_parts(parse_base(base_url.as_ref())?, http))
    }

    fn from_parts(base_url: Url, http: reqwest::Client) -> Self {
        Self {
            base_url,
            http,
            state: SessionState::new(MemoryTokenStore::default()),
        }
    }

    /// Replace the default in-memory store before using the client.
    #[must_use]
    pub fn with_token_store(mut self, tokens: impl TokenStore + 'static) -> Self {
        self.state = SessionState::new(tokens);
        self
    }

    /// Read the stored bearer token for use with the application's API.
    pub fn session_token(&self) -> Result<Option<String>> {
        self.state.tokens.load()
    }

    /// Open a sign-in request using a custom scheme allowed by Gau.
    ///
    /// Register the scheme with your OS and pass the delivered URL to
    /// [`SignIn::complete_sign_in`]. The opener should launch the browser
    /// without waiting for it to close.
    pub fn sign_in(
        &self,
        provider: &str,
        redirect_to: &str,
        opener: impl FnOnce(&Url) -> io::Result<()>,
    ) -> Result<SignIn> {
        let attempt = Attempt::new(oauth::custom_redirect(redirect_to)?)?;
        let generation = self.open_sign_in(provider, &attempt, opener)?;
        Ok(SignIn {
            client: self.clone(),
            attempt,
            generation,
        })
    }

    /// Listen for one valid sign-in callback on a random IPv4 loopback port.
    ///
    /// The Gau server must set `allowLoopbackRedirects: true`.
    pub async fn sign_in_loopback(
        &self,
        provider: &str,
        timeout: Duration,
        opener: impl FnOnce(&Url) -> io::Result<()>,
    ) -> Result<String> {
        let listener = Loopback::bind().await?;
        let attempt = Attempt::new(listener.redirect().clone())?;
        let generation = self.open_sign_in(provider, &attempt, opener)?;
        let code = listener.wait(&attempt, timeout).await?;
        self.finish_sign_in(attempt, code, generation).await
    }

    fn open_sign_in(
        &self,
        provider: &str,
        attempt: &Attempt,
        opener: impl FnOnce(&Url) -> io::Result<()>,
    ) -> Result<u64> {
        let mut url = self.auth_endpoint(None, provider)?;
        attempt.add_query(&mut url);
        let generation = *self.state.lock();
        opener(&url).map_err(Error::Open)?;
        Ok(generation)
    }

    /// Fetch the client-safe session, including the configured providers.
    /// If Gau rejects the stored token with `401 SESSION_INVALID`, clear it
    /// and fetch the signed-out session. If the app signs in or out during the
    /// request, fetch again, so the result always belongs to the current session.
    pub async fn session(&self) -> Result<Session> {
        loop {
            let (generation, token) = {
                let generation = self.state.lock();
                (*generation, self.state.load()?)
            };
            let result = self
                .fetch_session(token.as_deref().map(String::as_str))
                .await;
            let mut current = self.state.lock();
            if let (Err(error), Some(token)) = (&result, &token) {
                self.clear_rejected_token(&mut current, error, token)?;
            }
            if *current != generation {
                continue;
            }
            let (session, refreshed) = result?;
            if let Some(token) = &token {
                self.save_refresh(token, refreshed)?;
            }
            return Ok(session);
        }
    }

    async fn fetch_session(
        &self,
        token: Option<&str>,
    ) -> Result<(Session, Option<Zeroizing<String>>)> {
        let response = self
            .send(self.request(Method::GET, self.endpoint(&["session"]), token))
            .await?;
        let refreshed = refreshed_token(&response)?;
        Ok((response.json().await.map_err(Error::request)?, refreshed))
    }

    /// Clear the local token, then ask Gau to sign out.
    ///
    /// The local token is cleared right away, even when it can't be read or the
    /// request fails, so the app is signed out locally; the error is still returned.
    ///
    /// `everywhere` also revokes the user's other sessions when the server
    /// supports session revocation. Otherwise Gau only clears browser cookies;
    /// discarding this client's bearer token is what signs out locally.
    pub async fn sign_out(&self, everywhere: bool) -> Result<()> {
        let token = {
            let mut generation = self.state.lock();
            *generation += 1;
            let token = self.state.load();
            self.state.tokens.clear()?;
            token?
        };
        let mut url = self.endpoint(&["signout"]);
        if everywhere {
            if token.is_none() {
                return Err(Error::Unauthorized);
            }
            url.query_pairs_mut().append_pair("everywhere", "true");
        }
        self.send(self.request(Method::POST, url, token.as_deref().map(String::as_str)))
            .await?;
        Ok(())
    }

    /// Start linking another OAuth account to the current session, opening
    /// a one-time browser URL without the bearer token in it.
    pub async fn link_account(
        &self,
        provider: &str,
        redirect_to: &str,
        opener: impl FnOnce(&Url) -> io::Result<()>,
    ) -> Result<LinkAccount> {
        let attempt = Attempt::new(oauth::custom_redirect(redirect_to)?)?;
        let generation = self.open_link(provider, &attempt, opener).await?;
        Ok(LinkAccount {
            client: self.clone(),
            attempt,
            provider: provider.to_owned(),
            generation,
        })
    }

    /// Link an account using a random IPv4 loopback port. The same server
    /// redirect requirements as [`Self::sign_in_loopback`] apply. The current
    /// session stays signed in; call [`Self::session`] to see the new account.
    pub async fn link_account_loopback(
        &self,
        provider: &str,
        timeout: Duration,
        opener: impl FnOnce(&Url) -> io::Result<()>,
    ) -> Result<()> {
        let listener = Loopback::bind().await?;
        let attempt = Attempt::new(listener.redirect().clone())?;
        let generation = self.open_link(provider, &attempt, opener).await?;
        listener
            .wait_for(timeout, |url| attempt.parse_link_callback(url, provider))
            .await?;
        self.finish_link(generation)
    }

    async fn open_link(
        &self,
        provider: &str,
        attempt: &Attempt,
        opener: impl FnOnce(&Url) -> io::Result<()>,
    ) -> Result<u64> {
        let mut url = self.auth_endpoint(Some("link"), provider)?;
        attempt.add_query(&mut url);
        url.query_pairs_mut().append_pair("redirect", "false");
        let (generation, token) = self.require_token()?;
        let response = self
            .send_authenticated(Method::GET, url.clone(), &token)
            .await?;
        let refreshed = refreshed_token(&response)?;
        let body: HandoffResponse = response.json().await.map_err(Error::request)?;
        let handoff = oauth::link_handoff(&url, &body.url)?;
        {
            let current = self.state.lock();
            if *current != generation {
                return Err(Error::SessionChanged);
            }
            self.save_refresh(&token, refreshed)?;
        }
        opener(&handoff).map_err(Error::Open)?;
        Ok(generation)
    }

    /// Unlink a provider from the current session.
    pub async fn unlink_account(&self, provider: &str) -> Result<()> {
        let url = self.auth_endpoint(Some("unlink"), provider)?;
        let (_, token) = self.require_token()?;
        let response = self.send_authenticated(Method::POST, url, &token).await?;
        let refreshed = refreshed_token(&response)?;
        let _current = self.state.lock();
        self.save_refresh(&token, refreshed)
    }

    /// Store a refresh sent by a same-origin application API, provided
    /// `sent_token` is still the current token. Pass the token you used in
    /// `Authorization`, not the token returned in the response.
    ///
    /// The client handles refresh headers on its own requests automatically.
    pub async fn apply_refreshed_token(&self, sent_token: &str, response: &Response) -> Result<()> {
        if response.url().origin() != self.base_url.origin() {
            return Ok(());
        }
        let refreshed = refreshed_token(response)?;
        let _current = self.state.lock();
        self.save_refresh(sent_token, refreshed)
    }

    async fn finish_sign_in(&self, attempt: Attempt, code: String, started: u64) -> Result<String> {
        if *self.state.lock() != started {
            return Err(Error::Superseded);
        }
        let token = self.exchange(attempt, code).await?;
        let mut current = self.state.lock();
        if *current != started {
            return Err(Error::Superseded);
        }
        self.state.tokens.save(&token)?;
        *current += 1;
        Ok(token)
    }

    fn finish_link(&self, started: u64) -> Result<()> {
        let current = self.state.lock();
        if *current != started || self.state.load()?.is_none() {
            return Err(Error::SessionChanged);
        }
        Ok(())
    }

    async fn exchange(&self, attempt: Attempt, code: String) -> Result<String> {
        let params = ExchangeRequest {
            code: &code,
            code_verifier: attempt.verifier(),
        };
        let request = self
            .request(Method::POST, self.endpoint(&["token"]), None)
            .json(&params);
        let body: ExchangeResponse = self
            .send(request)
            .await?
            .json()
            .await
            .map_err(Error::request)?;
        if !valid_token(&body.token) {
            return Err(Error::Protocol("invalid session token"));
        }
        Ok(body.token)
    }

    fn auth_endpoint(&self, action: Option<&str>, provider: &str) -> Result<Url> {
        // Gau uses the serialized pathname segment as its provider ID.
        if provider.is_empty()
            || matches!(provider, "." | "..")
            || (action != Some("unlink") && provider == "email")
            || (action.is_none() && matches!(provider, "session" | "jwks"))
            || !provider
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-._~".contains(&byte))
        {
            return Err(Error::InvalidProvider);
        }
        Ok(match action {
            Some(action) => self.endpoint(&[action, provider]),
            None => self.endpoint(&[provider]),
        })
    }

    fn endpoint(&self, segments: &[&str]) -> Url {
        let mut url = self.base_url.clone();
        url.path_segments_mut()
            .expect("validated HTTP URL")
            .pop_if_empty()
            .extend(segments.iter().copied());
        url
    }

    fn request(&self, method: Method, url: Url, token: Option<&str>) -> RequestBuilder {
        let is_post = method == Method::POST;
        let mut request = self
            .http
            .request(method, url)
            .header(ACCEPT, "application/json");
        if is_post {
            request = request.header(ORIGIN, self.base_url.origin().ascii_serialization());
        }
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        request
    }

    async fn send(&self, request: RequestBuilder) -> Result<Response> {
        success(request.send().await.map_err(Error::request)?).await
    }

    async fn send_authenticated(&self, method: Method, url: Url, token: &str) -> Result<Response> {
        let result = self.send(self.request(method, url, Some(token))).await;
        if let Err(error) = &result {
            self.clear_rejected_token(&mut self.state.lock(), error, token)?;
        }
        result
    }

    fn require_token(&self) -> Result<(u64, Zeroizing<String>)> {
        let generation = self.state.lock();
        let token = self.state.load()?.ok_or(Error::Unauthorized)?;
        Ok((*generation, token))
    }

    fn clear_rejected_token(
        &self,
        generation: &mut u64,
        error: &Error,
        sent_token: &str,
    ) -> Result<()> {
        if error.status() == Some(StatusCode::UNAUTHORIZED)
            && error.code() == Some("SESSION_INVALID")
            && self.state.is_current(sent_token)?
        {
            self.state.tokens.clear()?;
            *generation += 1;
        }
        Ok(())
    }

    // Call with the session lock held. A token replaced since the request keeps priority.
    fn save_refresh(&self, sent_token: &str, refreshed: Option<Zeroizing<String>>) -> Result<()> {
        match refreshed {
            Some(refreshed) if self.state.is_current(sent_token)? => {
                self.state.tokens.save(&refreshed)
            }
            _ => Ok(()),
        }
    }
}

/// One pending custom-scheme sign-in. Keep it until the app receives the callback.
#[must_use]
pub struct SignIn {
    client: Client,
    attempt: Attempt,
    generation: u64,
}

impl SignIn {
    /// Check the redirect URL and state without consuming this sign-in.
    /// Error callbacks also match. [`Self::complete_sign_in`] validates the result.
    pub fn matches_callback(&self, url: &str) -> bool {
        self.attempt.callback_url(url).is_ok()
    }

    /// Validate the callback, exchange its code, and store and return the bearer token.
    /// Returns [`Error::Superseded`] if the session changed since launch.
    pub async fn complete_sign_in(self, url: &str) -> Result<String> {
        let code = self.attempt.parse_callback(url)?;
        self.client
            .finish_sign_in(self.attempt, code, self.generation)
            .await
    }
}

/// One pending custom-scheme linking attempt.
#[must_use]
pub struct LinkAccount {
    client: Client,
    attempt: Attempt,
    provider: String,
    generation: u64,
}

impl LinkAccount {
    /// Check the redirect URL and state without consuming this linking attempt.
    /// Error callbacks also match. [`Self::complete_link`] validates the result.
    pub fn matches_callback(&self, url: &str) -> bool {
        self.attempt.callback_url(url).is_ok()
    }

    /// Validate the callback for a finished link. The current session stays
    /// signed in; call [`Client::session`] to see the new account.
    pub async fn complete_link(self, url: &str) -> Result<()> {
        self.attempt.parse_link_callback(url, &self.provider)?;
        self.client.finish_link(self.generation)
    }
}

fn parse_base(value: &str) -> Result<Url> {
    let url = Url::parse(value).map_err(|_| Error::InvalidBaseUrl)?;
    let http_loopback = url.scheme() == "http"
        && match url.host() {
            Some(Host::Domain("localhost")) => true,
            Some(Host::Ipv4(address)) => address.is_loopback(),
            Some(Host::Ipv6(address)) => address.is_loopback(),
            _ => false,
        };
    if !(url.scheme() == "https" || http_loopback)
        || !value.split_once("://").is_some_and(|(scheme, rest)| {
            scheme.eq_ignore_ascii_case(url.scheme()) && !rest.starts_with('/')
        })
        || value
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control() || ch == '\\')
        || !url.has_host()
        || url.port() == Some(0)
        || url.path().starts_with("//")
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(Error::InvalidBaseUrl);
    }
    let auth_path = url.path().trim_end_matches('/');
    Url::parse(&format!(
        "{}{auth_path}/",
        url.origin().ascii_serialization()
    ))
    .map_err(|_| Error::InvalidBaseUrl)
}

#[derive(Deserialize)]
struct WireErrorEnvelope {
    error: WireError,
}

#[derive(Deserialize)]
struct WireError {
    code: String,
    // Keep Display and Debug independent of arbitrary server text.
    #[serde(rename = "message")]
    _message: String,
}

#[derive(Deserialize)]
struct HandoffResponse {
    url: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ExchangeRequest<'a> {
    code: &'a str,
    code_verifier: &'a str,
}

#[derive(Deserialize)]
struct ExchangeResponse {
    token: String,
}

async fn success(response: Response) -> Result<Response> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    match response.json::<WireErrorEnvelope>().await {
        Ok(body) if !body.error.code.is_empty() => Err(Error::Api {
            status,
            error: Box::new(Error::from_code(body.error.code)),
        }),
        _ => Err(Error::HttpStatus(status)),
    }
}

fn valid_token(token: &str) -> bool {
    // RFC 6750 bearer tokens (Gau normally uses JWTs).
    let raw = token.trim_end_matches('=');
    !raw.is_empty()
        && raw
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-._~+/".contains(&byte))
}

fn refreshed_token(response: &Response) -> Result<Option<Zeroizing<String>>> {
    let mut values = response.headers().get_all(REFRESHED_TOKEN_HEADER).iter();
    let Some(value) = values.next() else {
        return Ok(None);
    };
    let token = value
        .to_str()
        .ok()
        .filter(|token| valid_token(token) && values.next().is_none())
        .ok_or(Error::Protocol("invalid refreshed token header"))?;
    Ok(Some(Zeroizing::new(token.to_owned())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_auth_mount_and_encodes_parameters() {
        let client = Client::new("https://example.test/v1/my%20auth///").unwrap();
        let mut url = client.auth_endpoint(None, "test-provider").unwrap();
        let attempt =
            Attempt::new(oauth::custom_redirect("gau://oauth/callback?app=foo").unwrap()).unwrap();
        attempt.add_query(&mut url);
        assert_eq!(url.path(), "/v1/my%20auth/test-provider");
        let params: std::collections::HashMap<_, _> = url.query_pairs().collect();
        assert_eq!(params.len(), 2);
        assert!(params["redirectTo"].starts_with("gau://oauth/callback?app=foo&state="));
        assert_eq!(params["code_challenge"].len(), 43);
        assert_eq!(
            client.endpoint(&["session"]).path(),
            "/v1/my%20auth/session"
        );
    }

    #[test]
    fn validates_base_url_and_provider() {
        for value in [
            "/api/auth",
            "https:example.test",
            "https:///example.test",
            "https://u:p@example.test/auth",
            "https://example.test/auth?foo",
            "https://example.test/auth#bar",
            "http://example.test/auth",
            "ftp://example.test",
        ] {
            assert!(
                matches!(Client::new(value), Err(Error::InvalidBaseUrl)),
                "{value}"
            );
        }
        let client = Client::new("http://127.0.0.1:8080").unwrap();
        assert_eq!(client.endpoint(&["session"]).path(), "/session");
        for provider in ["", "..", "x/y", "x%2Fy", "session", "jwks", "email"] {
            assert!(matches!(
                client.auth_endpoint(None, provider),
                Err(Error::InvalidProvider)
            ));
        }
    }
}
