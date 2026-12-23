use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::{rngs::OsRng, RngCore};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use url::Url;
use zeroize::Zeroizing;

use crate::{Error, Result};

pub(crate) struct Attempt {
    redirect: Url,
    state: String,
    verifier: Zeroizing<String>,
}

impl Attempt {
    pub(crate) fn new(mut redirect: Url) -> Result<Self> {
        let state = random_value()?;
        let verifier = Zeroizing::new(random_value()?);
        // Gau uses its own OAuth state with the provider. It preserves our
        // redirectTo query when appending its independent session-exchange code.
        redirect.query_pairs_mut().append_pair("state", &state);
        Ok(Self {
            redirect,
            state,
            verifier,
        })
    }

    pub(crate) fn add_query(&self, start: &mut Url) {
        start
            .query_pairs_mut()
            .append_pair("redirectTo", self.redirect.as_str())
            .append_pair("code_challenge", &challenge(&self.verifier));
    }

    pub(crate) fn verifier(&self) -> &str {
        &self.verifier
    }

    /// Read a sign-in callback and return its one-time session-exchange code.
    pub(crate) fn parse_callback(&self, value: &str) -> Result<String> {
        let result = self.read_callback(value)?;
        if result.linked.is_some() {
            return Err(Error::InvalidCallback);
        }
        // Gau reports cancellation and failures with an `error` parameter, so a
        // callback without a code is malformed.
        let code = result
            .code
            .filter(|code| !code.is_empty())
            .ok_or(Error::MissingCode)?;
        if code.len() != 43
            || !code
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
        {
            return Err(Error::InvalidCallback);
        }
        Ok(code)
    }

    /// Read a link callback. Gau keeps the current session after linking, so
    /// the callback names the linked provider and never carries a code.
    pub(crate) fn parse_link_callback(&self, value: &str, provider: &str) -> Result<()> {
        let result = self.read_callback(value)?;
        if result.code.is_some() || result.linked.as_deref() != Some(provider) {
            return Err(Error::InvalidCallback);
        }
        Ok(())
    }

    pub(crate) fn callback_url(&self, value: &str) -> Result<Url> {
        let url = clean_url(value).ok_or(Error::CallbackMismatch)?;
        if url.scheme() != self.redirect.scheme()
            || url.has_authority() != self.redirect.has_authority()
            || url.host() != self.redirect.host()
            || url.port() != self.redirect.port()
            || url.path() != self.redirect.path()
            || !url.query_pairs().filter(|(key, _)| !reserved(key)).eq(self
                .redirect
                .query_pairs()
                .filter(|(key, _)| !reserved(key)))
        {
            return Err(Error::CallbackMismatch);
        }
        if !matches!(callback_param(&url, "state"), Ok(Some(state)) if bool::from(state.as_bytes().ct_eq(self.state.as_bytes())))
        {
            return Err(Error::StateMismatch);
        }
        Ok(url)
    }

    fn read_callback(&self, value: &str) -> Result<Callback> {
        let url = self.callback_url(value)?;
        let code = callback_param(&url, "code")?;
        let linked = callback_param(&url, "linked")?;
        if let Some(error) = callback_param(&url, "error")? {
            if code.is_some() || linked.is_some() || error.is_empty() {
                return Err(Error::InvalidCallback);
            }
            if error == "access_denied" {
                return Err(Error::OAuthCancelled);
            }
            return Err(Error::from_code(error));
        }
        Ok(Callback { code, linked })
    }
}

fn callback_param(url: &Url, name: &str) -> Result<Option<String>> {
    let mut matches = url.query_pairs().filter(|(key, _)| key == name);
    let value = matches.next().map(|(_, value)| value.into_owned());
    if matches.next().is_some() {
        return Err(Error::InvalidCallback);
    }
    Ok(value)
}

struct Callback {
    code: Option<String>,
    linked: Option<String>,
}

fn random_value() -> Result<String> {
    let mut random = Zeroizing::new([0_u8; 32]);
    OsRng
        .try_fill_bytes(&mut *random)
        .map_err(|_| Error::Random)?;
    Ok(URL_SAFE_NO_PAD.encode(random.as_slice()))
}

fn challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn reserved(key: &str) -> bool {
    matches!(
        key,
        "state" | "code" | "linked" | "error" | "error_description"
    )
}

fn clean_url(value: &str) -> Option<Url> {
    if value
        .chars()
        .any(|ch| ch.is_whitespace() || ch.is_control() || ch == '\\')
    {
        return None;
    }
    let url = Url::parse(value).ok()?;
    (url.username().is_empty() && url.password().is_none() && url.fragment().is_none())
        .then_some(url)
}

pub(crate) fn custom_redirect(value: &str) -> Result<Url> {
    clean_url(value)
        .filter(|url| {
            !matches!(
                url.scheme(),
                "http" | "https" | "javascript" | "data" | "vbscript" | "blob" | "file"
            ) && (url.has_host() || !url.path().is_empty())
                && !url.query_pairs().any(|(key, _)| reserved(&key))
        })
        .ok_or(Error::InvalidRedirect)
}

pub(crate) fn link_handoff(start: &Url, value: &str) -> Result<Url> {
    let bad_handoff = Error::Protocol("invalid account linking URL");
    let url = clean_url(value).ok_or(bad_handoff)?;
    let mut query = url.query_pairs();
    if url.origin() != start.origin()
        || url.path() != start.path()
        || !query
            .next()
            .is_some_and(|(key, value)| key == "link_code" && !value.is_empty())
        || query.next().is_some()
    {
        return Err(Error::Protocol("invalid account linking URL"));
    }
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_s256_and_url_safe_random_values() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        assert_eq!(
            challenge(verifier),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );

        let first = random_value().unwrap();
        let second = random_value().unwrap();
        assert_eq!(first.len(), 43);
        assert_eq!(URL_SAFE_NO_PAD.decode(&first).unwrap().len(), 32);
        assert_ne!(first, second);
    }

    #[test]
    fn validates_callback_destination_state_and_result() {
        let code = random_value().unwrap();
        let redirect = custom_redirect("myapp://oauth/callback?source=mobile").unwrap();
        let attempt = Attempt::new(redirect).unwrap();
        let callback = attempt.redirect.as_str();

        assert!(matches!(
            attempt.parse_callback("myapp://oauth/callback?source=mobile&state=wrong&code=ok"),
            Err(Error::StateMismatch)
        ));
        assert!(matches!(
            attempt.parse_callback(&format!("{callback}&state=duplicate&code=ok")),
            Err(Error::StateMismatch)
        ));
        assert!(matches!(
            attempt.parse_callback(&callback.replace("/callback", "/other")),
            Err(Error::CallbackMismatch)
        ));
        assert!(matches!(
            attempt.parse_callback(&callback.replace("source=mobile", "source=other")),
            Err(Error::CallbackMismatch)
        ));
        assert!(matches!(
            attempt.parse_callback(callback),
            Err(Error::MissingCode)
        ));
        assert!(matches!(
            attempt.parse_callback(&format!(
                "{callback}&error=access_denied&error_description=ignored"
            )),
            Err(Error::OAuthCancelled)
        ));
        assert!(matches!(
            attempt.parse_callback(&format!("{callback}&error=PROVIDER_NOT_FOUND")),
            Err(Error::ProviderNotFound)
        ));
        assert!(matches!(
            attempt.parse_callback(&format!("{callback}&code=one&code=two")),
            Err(Error::InvalidCallback)
        ));
        assert!(matches!(
            attempt.parse_callback(&format!("{callback}&code=one&error=access_denied")),
            Err(Error::InvalidCallback)
        ));
        assert!(matches!(
            attempt.parse_callback(&format!("{callback}&code=short")),
            Err(Error::InvalidCallback)
        ));
        assert_eq!(
            attempt
                .parse_callback(&format!("{callback}&code={code}"))
                .unwrap(),
            code
        );
    }

    #[test]
    fn link_callbacks_name_the_provider_and_carry_no_code() {
        let code = random_value().unwrap();
        let attempt = Attempt::new(custom_redirect("myapp://oauth/link").unwrap()).unwrap();
        let callback = attempt.redirect.as_str();

        attempt
            .parse_link_callback(&format!("{callback}&linked=github"), "github")
            .unwrap();
        for value in [
            format!("{callback}&code={code}"),
            format!("{callback}&linked=github&code={code}"),
            format!("{callback}&linked=discord"),
            format!("{callback}&linked=github&linked=github"),
            format!("{callback}&linked=github&error=FORBIDDEN"),
            callback.to_owned(),
        ] {
            assert!(
                matches!(
                    attempt.parse_link_callback(&value, "github"),
                    Err(Error::InvalidCallback)
                ),
                "{value}"
            );
        }
        assert!(matches!(
            attempt.parse_link_callback(&format!("{callback}&error=LINKING_NOT_ALLOWED"), "github"),
            Err(Error::LinkingNotAllowed)
        ));
        assert!(matches!(
            attempt.parse_link_callback("myapp://oauth/link?state=wrong&linked=github", "github"),
            Err(Error::StateMismatch)
        ));
        // A sign-in never accepts a link result.
        assert!(matches!(
            attempt.parse_callback(&format!("{callback}&linked=github&code={code}")),
            Err(Error::InvalidCallback)
        ));
    }

    #[test]
    fn rejects_unsafe_or_ambiguous_custom_redirects() {
        for value in [
            "myapp://oauth/callback?%73tate=predefined",
            "myapp://oauth/callback?code=predefined",
            "myapp://oauth/callback?linked=github",
            "myapp://user@oauth/callback",
            "myapp://oauth/callback#fragment",
            "https://example.test/auth",
            "file:///tmp/path",
            "javascript:alert(42)",
        ] {
            assert!(
                matches!(custom_redirect(value), Err(Error::InvalidRedirect)),
                "{value}"
            );
        }
    }

    #[test]
    fn handoff_must_be_the_link_endpoint_with_only_the_one_time_code() {
        let start = Url::parse("https://example.test/v1/link/provider?redirect=false").unwrap();
        for value in [
            "https://other.test/v1/link/provider?link_code=one",
            "https://example.test/v1/link/other?link_code=one",
            "https://example.test/v1/link/provider?link_code=",
            "https://example.test/v1/link/provider?link_code=one&link_code=two",
            "https://example.test/v1/link/provider?link_code=one&token=secret",
        ] {
            assert!(link_handoff(&start, value).is_err(), "{value}");
        }
        assert!(link_handoff(
            &start,
            "https://example.test/v1/link/provider?link_code=one"
        )
        .is_ok());
    }
}
