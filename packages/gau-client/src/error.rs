use reqwest::StatusCode;

pub type Result<T> = std::result::Result<T, Error>;

macro_rules! errors {
    ($($variant:ident = $code:literal, $message:literal;)+) => {
        /// A Gau server error, browser callback failure, or local client error.
        #[derive(Debug, thiserror::Error)]
        #[non_exhaustive]
        pub enum Error {
            $(#[error($message)] $variant,)+
            // Preserve the code, but don't use arbitrary server text in Display.
            #[error("Gau returned an unrecognized error")]
            Other(String),
            /// A Gau HTTP error with a recognized or unrecognized error code.
            #[error("Gau returned HTTP {status}: {error}")]
            Api {
                status: StatusCode,
                #[source]
                error: Box<Error>,
            },
            #[error("Gau returned HTTP {0} without an error code")]
            HttpStatus(StatusCode),
            #[error("The request to Gau failed")]
            Network(#[source] reqwest::Error),
            #[error("Invalid auth base URL")]
            InvalidBaseUrl,
            #[error("Invalid OAuth provider ID")]
            InvalidProvider,
            #[error("Invalid custom-scheme redirect URL")]
            InvalidRedirect,
            #[error("The URL is not for this browser callback")]
            CallbackMismatch,
            #[error("The browser callback state does not match this attempt")]
            StateMismatch,
            #[error("The browser callback did not contain an exchange code")]
            MissingCode,
            #[error("Invalid browser callback")]
            InvalidCallback,
            #[error("Invalid Gau response: {0}")]
            Protocol(&'static str),
            #[error("The session changed before account linking could finish")]
            SessionChanged,
            #[error("This sign-in attempt is no longer current")]
            Superseded,
            #[error("Could not generate random bytes for OAuth")]
            Random,
            #[error("Could not open the browser")]
            Open(#[source] std::io::Error),
            #[error("The loopback callback listener failed")]
            Listener(#[source] std::io::Error),
            #[error("Waiting for the browser callback timed out")]
            Timeout,
            #[error("The token store could not be accessed")]
            TokenStore(#[source] Box<dyn std::error::Error + Send + Sync>),
        }

        impl Error {
            pub(crate) fn from_code(code: String) -> Self {
                match code.as_str() {
                    $($code => Self::$variant,)+
                    _ => Self::Other(code),
                }
            }

            /// The machine-readable code of an API error or browser callback error.
            pub fn code(&self) -> Option<&str> {
                match self {
                    $(Self::$variant => Some($code),)+
                    Self::Other(code) => Some(code),
                    Self::Api { error, .. } => error.code(),
                    _ => None,
                }
            }

            /// The HTTP status of an API error, when available.
            pub fn status(&self) -> Option<StatusCode> {
                match self {
                    Self::Api { status, .. } | Self::HttpStatus(status) => Some(*status),
                    _ => None,
                }
            }
        }
    }
}

errors! {
    EmailVerificationInvalid = "EMAIL_VERIFICATION_INVALID", "The email code or link is invalid or expired";
    EmailRateLimited = "EMAIL_RATE_LIMITED", "Too many email requests";
    EmailSendFailed = "EMAIL_SEND_FAILED", "Could not send the email";
    EmailBrowserMismatch = "EMAIL_BROWSER_MISMATCH", "The link was opened in a different browser";
    CsrfInvalid = "CSRF_INVALID", "Invalid CSRF token";
    PkceMissing = "PKCE_MISSING", "Missing PKCE verifier";
    PkceChallengeMissing = "PKCE_CHALLENGE_MISSING", "Missing PKCE challenge";
    OAuthCancelled = "OAUTH_CANCELLED", "Authentication was cancelled";
    ProviderNotFound = "PROVIDER_NOT_FOUND", "Provider not found";
    AuthorizationUrlFailed = "AUTHORIZATION_URL_FAILED", "Could not create the authorization URL";
    UserNotFound = "USER_NOT_FOUND", "User not found";
    UserCreateFailed = "USER_CREATE_FAILED", "Could not create the user";
    AccountAlreadyLinked = "ACCOUNT_ALREADY_LINKED", "The account is already linked to another user";
    AccountLinkFailed = "ACCOUNT_LINK_FAILED", "Could not link the account";
    AccountNotLinked = "ACCOUNT_NOT_LINKED", "The account is not linked";
    CannotUnlinkLastAccount = "CANNOT_UNLINK_LAST_ACCOUNT", "Cannot unlink the last account";
    CannotUnlinkLastLogin = "CANNOT_UNLINK_LAST_LOGIN", "Cannot unlink the last usable sign-in account";
    CannotUnlinkRequiredProvider = "CANNOT_UNLINK_REQUIRED_PROVIDER", "Cannot unlink a required provider";
    EmailAlreadyExists = "EMAIL_ALREADY_EXISTS", "An account with this email already exists";
    EmailMismatch = "EMAIL_MISMATCH", "The provider's email does not match the account";
    LinkingNotAllowed = "LINKING_NOT_ALLOWED", "Account linking is not allowed";
    AuthHookFailed = "AUTH_HOOK_FAILED", "The application refused the request";
    LinkOnlyProvider = "LINK_ONLY_PROVIDER", "This provider can only be linked to an existing account";
    Unauthorized = "UNAUTHORIZED", "Unauthorized";
    Forbidden = "FORBIDDEN", "Forbidden";
    SessionInvalid = "SESSION_INVALID", "Invalid session";
    SessionValidationFailed = "SESSION_VALIDATION_FAILED", "Could not validate the session";
    TokenInvalid = "TOKEN_INVALID", "Invalid token";
    TokenExpired = "TOKEN_EXPIRED", "The token or exchange code has expired";
    CodeVerifierInvalid = "CODE_VERIFIER_INVALID", "Invalid PKCE verifier";
    NotFound = "NOT_FOUND", "Not found";
    MethodNotAllowed = "METHOD_NOT_ALLOWED", "Method not allowed";
    PayloadTooLarge = "PAYLOAD_TOO_LARGE", "Request body is too large";
    InvalidRequest = "INVALID_REQUEST", "Invalid request";
    InvalidRedirectUrl = "INVALID_REDIRECT_URL", "Gau rejected the redirect URL";
    UntrustedHost = "UNTRUSTED_HOST", "Untrusted redirect host";
    InternalError = "INTERNAL_ERROR", "An unexpected server error occurred";
    ImpersonationNotAllowed = "IMPERSONATION_NOT_ALLOWED", "Impersonation is not allowed";
    ImpersonationTargetProtected = "IMPERSONATION_TARGET_PROTECTED", "The target cannot be impersonated";
    NetworkError = "NETWORK_ERROR", "Cannot reach the auth server";
    HttpError = "HTTP_ERROR", "The auth server returned an error";
    InvalidResponse = "INVALID_RESPONSE", "The auth server returned an invalid response";
    InvalidSession = "INVALID_SESSION", "The auth server did not return a valid session";
    InvalidProof = "INVALID_PROOF", "The sign-in request expired";
    TokenStorageFailed = "TOKEN_STORAGE_FAILED", "Could not access the session token storage";
    ClientFlowFailed = "CLIENT_FLOW_FAILED", "Could not complete the auth action";
}

impl Error {
    pub(crate) fn request(error: reqwest::Error) -> Self {
        if error.is_decode() {
            Self::Protocol("invalid JSON")
        } else {
            Self::Network(error.without_url())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_typescript_error_codes() {
        // The sibling TypeScript package is available in the repo but not in
        // standalone Cargo packages of gau-client.
        let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let path = manifest.join("../gau/src/shared/errorCodes.ts");
        let source = match std::fs::read_to_string(&path) {
            Ok(source) => source,
            Err(error)
                if error.kind() == std::io::ErrorKind::NotFound
                    && !manifest.join("../../package.json").is_file() =>
            {
                return;
            }
            Err(error) => panic!("Could not read {}: {error}", path.display()),
        };
        let codes = source
            .split_once("export const ErrorMessages = {")
            .and_then(|(_, rest)| rest.split_once("} as const"))
            .expect("expected TypeScript ErrorMessages object")
            .0;
        for line in codes.lines().map(str::trim) {
            if line.is_empty() || line.starts_with("//") {
                continue;
            }
            let (code, _) = line.split_once(':').expect("expected an error code");
            let code = code.trim_matches(['\'', '"']);
            let error = Error::from_code(code.to_owned());
            assert!(
                !matches!(error, Error::Other(_)),
                "missing Rust code {code}"
            );
            assert_eq!(error.code(), Some(code));
        }
    }

    #[test]
    fn maps_known_and_future_codes() {
        for code in ["CSRF_INVALID", "FORBIDDEN", "CANNOT_UNLINK_LAST_LOGIN"] {
            let error = Error::from_code(code.to_owned());
            assert!(!matches!(error, Error::Other(_)));
            assert_eq!(error.code(), Some(code));
        }
        let error = Error::from_code("FUTURE_ERROR".into());
        assert!(matches!(&error, Error::Other(code) if code == "FUTURE_ERROR"));
        assert_eq!(error.code(), Some("FUTURE_ERROR"));
    }
}
