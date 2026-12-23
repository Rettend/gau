use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use gau_client::{Client, Error, MemoryTokenStore, TokenStore, Url};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use wiremock::{
    matchers::{header, method, path, query_param},
    Mock, MockServer, Request, ResponseTemplate,
};

const MOUNT: &str = "/native/auth";
const CODE: &str = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

// Captured from Gau's TypeScript createHandler with the memory adapter.
const SESSION_INVALID_BODY: &str =
    r#"{"error":{"code":"SESSION_INVALID","message":"Invalid session"}}"#;
const GUEST_SESSION_BODY: &str =
    r#"{"user":null,"session":null,"accounts":null,"providers":["github"]}"#;
const UNAUTHORIZED_BODY: &str = r#"{"error":{"code":"UNAUTHORIZED","message":"Unauthorized"}}"#;
const INVALID_REQUEST_BODY: &str =
    r#"{"error":{"code":"INVALID_REQUEST","message":"Missing code or codeVerifier"}}"#;

fn json_response(status: u16, body: &'static str) -> ResponseTemplate {
    ResponseTemplate::new(status).set_body_raw(body, "application/json")
}

fn base_url(server: &MockServer) -> String {
    format!("{}{MOUNT}", server.uri())
}

fn query(url: &Url, name: &str) -> String {
    url.query_pairs()
        .find(|(key, _)| key == name)
        .unwrap()
        .1
        .into_owned()
}

fn query_redirect(start: &Url) -> Url {
    Url::parse(&query(start, "redirectTo")).unwrap()
}

fn callback(mut redirect: Url) -> Url {
    redirect.query_pairs_mut().append_pair("code", CODE);
    redirect
}

fn linked(mut redirect: Url, provider: &str) -> Url {
    redirect.query_pairs_mut().append_pair("linked", provider);
    redirect
}

async fn refuse_exchange(server: &MockServer) {
    Mock::given(path(format!("{MOUNT}/token")))
        .respond_with(ResponseTemplate::new(500))
        .expect(0)
        .mount(server)
        .await;
}

async fn mount_exchange(server: &MockServer, challenge: String, token: &'static str) {
    exchange_mock(server, challenge, token)
        .expect(1)
        .mount(server)
        .await;
}

fn exchange_mock(server: &MockServer, challenge: String, token: &'static str) -> Mock {
    Mock::given(method("POST"))
        .and(path(format!("{MOUNT}/token")))
        .and(header("origin", server.uri()))
        .and(move |request: &Request| {
            let Ok(body) = request.body_json::<Value>() else {
                return false;
            };
            !request.headers.contains_key("authorization")
                && body["code"] == CODE
                && body["codeVerifier"].as_str().is_some_and(|verifier| {
                    verifier.len() == 43
                        && URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes())) == challenge
                })
        })
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "token": token })))
}

#[tokio::test]
async fn custom_sign_in_refreshes_fetches_and_signs_out() {
    let server = MockServer::start().await;
    let store = Arc::new(MemoryTokenStore::default());
    let client = Client::new(base_url(&server))
        .unwrap()
        .with_token_store(store.clone());
    let mut start = None;
    let pending = client
        .sign_in(
            "github",
            "com.example.app://oauth/callback?flow=desktop",
            |url| {
                start = Some(url.clone());
                Ok(())
            },
        )
        .unwrap();
    let start = start.unwrap();
    assert_eq!(start.path(), format!("{MOUNT}/github"));
    let redirect = query_redirect(&start);
    assert_eq!(query(&redirect, "state").len(), 43);
    assert_eq!(query(&redirect, "flow"), "desktop");
    let url = callback(redirect);
    assert!(!pending.matches_callback(&url.as_str().replace("flow=desktop", "flow=mobile")));
    assert!(!pending.matches_callback(&url.as_str().replace("/callback", "/other")));
    assert!(!pending.matches_callback(&format!("{url}&state=duplicate")));
    assert!(!pending.matches_callback("com.example.app://oauth/callback?flow=desktop"));
    assert!(pending.matches_callback(url.as_str()));
    mount_exchange(&server, query(&start, "code_challenge"), "initial-session").await;
    assert_eq!(
        pending.complete_sign_in(url.as_str()).await.unwrap(),
        "initial-session"
    );
    assert_eq!(store.load().unwrap().as_deref(), Some("initial-session"));

    Mock::given(method("GET"))
        .and(path(format!("{MOUNT}/session")))
        .and(header("authorization", "Bearer initial-session"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("X-Refreshed-Token", "refreshed-session")
                .set_body_json(json!({
                    "user": { "id": "user-1", "emailVerified": true },
                    "session": { "sub": "user-1", "exp": 12345 },
                    "accounts": [{ "provider": "github", "providerAccountId": "gh-1" }],
                    "providers": ["github", "google"]
                })),
        )
        .expect(1)
        .mount(&server)
        .await;
    let session = client.session().await.unwrap();
    assert_eq!(session.user.unwrap().id, "user-1");
    assert_eq!(session.session.unwrap().exp, Some(12345));
    assert_eq!(session.accounts.unwrap()[0].provider_account_id, "gh-1");
    assert_eq!(session.providers, ["github", "google"]);
    assert_eq!(
        client.session_token().unwrap().as_deref(),
        Some("refreshed-session")
    );

    Mock::given(method("GET"))
        .and(path("/api/inbox"))
        .and(header("authorization", "Bearer refreshed-session"))
        .respond_with(
            ResponseTemplate::new(200).insert_header("x-refreshed-token", "rotated-session"),
        )
        .expect(1)
        .mount(&server)
        .await;
    let api_response = reqwest::Client::new()
        .get(format!("{}/api/inbox", server.uri()))
        .bearer_auth("refreshed-session")
        .send()
        .await
        .unwrap();
    client
        .apply_refreshed_token("initial-session", &api_response)
        .await
        .unwrap();
    assert_eq!(
        client.session_token().unwrap().as_deref(),
        Some("refreshed-session")
    );
    client
        .apply_refreshed_token("refreshed-session", &api_response)
        .await
        .unwrap();
    assert_eq!(
        client.session_token().unwrap().as_deref(),
        Some("rotated-session")
    );

    Mock::given(method("POST"))
        .and(path(format!("{MOUNT}/signout")))
        .and(query_param("everywhere", "true"))
        .and(header("authorization", "Bearer rotated-session"))
        .and(header("origin", server.uri()))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "message": "Signed out" })))
        .expect(1)
        .mount(&server)
        .await;
    client.sign_out(true).await.unwrap();
    assert!(client.session_token().unwrap().is_none());
    client
        .apply_refreshed_token("refreshed-session", &api_response)
        .await
        .unwrap();
    assert!(client.session_token().unwrap().is_none());
}

#[tokio::test]
async fn loopback_sign_in_waits_for_a_valid_http_callback() {
    let server = MockServer::start().await;
    let client = Client::new(base_url(&server)).unwrap();
    let challenge = Arc::new(std::sync::Mutex::new(String::new()));
    let browser_challenge = challenge.clone();
    Mock::given(method("GET"))
        .and(path(format!("{MOUNT}/github")))
        .respond_with(move |request: &Request| {
            let redirect = query_redirect(&request.url);
            assert_eq!(redirect.scheme(), "http");
            assert_eq!(redirect.host_str(), Some("127.0.0.1"));
            assert!(redirect.port().is_some());
            *browser_challenge.lock().unwrap() = query(&request.url, "code_challenge");
            // Simulate the browser's navigation from Gau after provider sign-in.
            ResponseTemplate::new(302).insert_header("location", callback(redirect).as_str())
        })
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path(format!("{MOUNT}/token")))
        .and(header("origin", server.uri()))
        .respond_with(move |request: &Request| {
            let body: Value = request.body_json().unwrap();
            let verifier = body["codeVerifier"].as_str().unwrap();
            assert_eq!(body["code"], CODE);
            assert_eq!(
                URL_SAFE_NO_PAD.encode(Sha256::digest(verifier)),
                *challenge.lock().unwrap()
            );
            ResponseTemplate::new(200).set_body_json(json!({ "token": "loopback-session" }))
        })
        .expect(1)
        .mount(&server)
        .await;
    let mut browser = None;
    let token = client
        .sign_in_loopback("github", Duration::from_secs(5), |start| {
            let start = start.clone();
            browser = Some(tokio::spawn(async move {
                let http = reqwest::Client::builder().no_proxy().build().unwrap();
                let mut wrong = query_redirect(&start);
                wrong.set_query(Some("state=wrong&code=irrelevant"));
                assert_eq!(http.get(wrong).send().await.unwrap().status(), 400);
                let response = http.get(start).send().await.unwrap();
                assert_eq!(response.status(), 200);
                assert_eq!(response.headers()["cache-control"], "no-store");
                assert!(response.text().await.unwrap().contains("return to the app"));
            }));
            Ok(())
        })
        .await
        .unwrap();
    browser.unwrap().await.unwrap();
    assert_eq!(token, "loopback-session");
    assert_eq!(
        client.session_token().unwrap().as_deref(),
        Some("loopback-session")
    );
}

#[tokio::test]
async fn cancelled_sign_in_surfaces_access_denied() {
    let server = MockServer::start().await;
    let client = Client::new(base_url(&server)).unwrap();
    Mock::given(method("POST"))
        .and(path(format!("{MOUNT}/token")))
        .respond_with(ResponseTemplate::new(500))
        .expect(0)
        .mount(&server)
        .await;

    // Custom scheme: the OS delivers the error callback to the pending sign-in.
    let mut redirect = None;
    let pending = client
        .sign_in("github", "myapp://oauth/callback", |url| {
            redirect = Some(query_redirect(url));
            Ok(())
        })
        .unwrap();
    let mut cancelled = redirect.unwrap();
    cancelled
        .query_pairs_mut()
        .append_pair("error", "access_denied");
    let (other, _) = start_custom_sign_in(&client);
    assert!(!other.matches_callback(cancelled.as_str()));
    assert!(pending.matches_callback(cancelled.as_str()));
    assert!(matches!(
        pending.complete_sign_in(cancelled.as_str()).await,
        Err(Error::OAuthCancelled)
    ));

    // Loopback: Gau sends the browser back to the listener with the error.
    Mock::given(method("GET"))
        .and(path(format!("{MOUNT}/github")))
        .respond_with(|request: &Request| {
            let mut redirect = query_redirect(&request.url);
            redirect
                .query_pairs_mut()
                .append_pair("error", "access_denied");
            ResponseTemplate::new(302).insert_header("location", redirect.as_str())
        })
        .expect(1)
        .mount(&server)
        .await;
    let mut browser = None;
    let result = client
        .sign_in_loopback("github", Duration::from_secs(5), |start| {
            let start = start.clone();
            browser = Some(tokio::spawn(async move {
                let http = reqwest::Client::builder().no_proxy().build().unwrap();
                let response = http.get(start).send().await.unwrap();
                assert_eq!(response.status(), 400);
            }));
            Ok(())
        })
        .await;
    browser.unwrap().await.unwrap();
    assert!(matches!(result, Err(Error::OAuthCancelled)));
    assert!(client.session_token().unwrap().is_none());
}

#[tokio::test]
async fn a_late_sign_in_cannot_restore_the_token_after_sign_out() {
    let server = MockServer::start().await;
    let client = Client::new(base_url(&server)).unwrap();
    let (pending, start) = start_custom_sign_in(&client);
    exchange_mock(&server, query(&start, "code_challenge"), "stale-session")
        .expect(0)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path(format!("{MOUNT}/signout")))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount(&server)
        .await;
    client.sign_out(false).await.unwrap();

    let result = pending
        .complete_sign_in(callback(query_redirect(&start)).as_str())
        .await;
    assert!(matches!(result, Err(Error::Superseded)));
    assert!(client.session_token().unwrap().is_none());
}

#[tokio::test]
async fn a_late_loopback_sign_in_cannot_replace_a_newer_sign_in() {
    let server = MockServer::start().await;
    let client = Client::new(base_url(&server)).unwrap();
    let (started, opened) = tokio::sync::oneshot::channel();
    let loopback_client = client.clone();
    let loopback = tokio::spawn(async move {
        loopback_client
            .sign_in_loopback("github", Duration::from_secs(10), |url| {
                started.send(url.clone()).unwrap();
                Ok(())
            })
            .await
    });
    let loopback_start = opened.await.unwrap();
    exchange_mock(
        &server,
        query(&loopback_start, "code_challenge"),
        "stale-session",
    )
    .expect(0)
    .mount(&server)
    .await;
    let (newer, start) = start_custom_sign_in(&client);
    mount_exchange(&server, query(&start, "code_challenge"), "newer-session").await;
    newer
        .complete_sign_in(callback(query_redirect(&start)).as_str())
        .await
        .unwrap();

    let response = reqwest::Client::builder()
        .no_proxy()
        .build()
        .unwrap()
        .get(callback(query_redirect(&loopback_start)))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert!(matches!(loopback.await.unwrap(), Err(Error::Superseded)));
    assert_eq!(
        client.session_token().unwrap().as_deref(),
        Some("newer-session")
    );
}

fn start_custom_sign_in(client: &Client) -> (gau_client::SignIn, Url) {
    let mut start = None;
    let sign_in = client
        .sign_in("github", "myapp://oauth/callback", |url| {
            start = Some(url.clone());
            Ok(())
        })
        .unwrap();
    (sign_in, start.unwrap())
}

#[tokio::test]
async fn linking_opens_a_one_time_handoff_and_keeps_the_current_session() {
    let server = MockServer::start().await;
    let store = Arc::new(MemoryTokenStore::default());
    store.save("prior-session").unwrap();
    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .build()
        .unwrap();
    let client = Client::with_http_client(base_url(&server), http)
        .unwrap()
        .with_token_store(store);
    let endpoint = format!("{MOUNT}/link/discord");
    let handoff_url = format!("{}{}?link_code=one-time-handoff", server.uri(), endpoint);
    let launch_url = handoff_url.clone();
    let parameters = Arc::new(std::sync::Mutex::new(None));
    let launch_parameters = parameters.clone();
    Mock::given(method("GET"))
        .and(path(&endpoint))
        .and(query_param("redirect", "false"))
        .and(header("authorization", "Bearer prior-session"))
        .respond_with(move |request: &Request| {
            *launch_parameters.lock().unwrap() = Some((
                query_redirect(&request.url),
                query(&request.url, "code_challenge"),
            ));
            ResponseTemplate::new(200).set_body_json(json!({ "url": launch_url }))
        })
        .expect(1)
        .mount(&server)
        .await;
    let browser_parameters = parameters.clone();
    Mock::given(method("GET"))
        .and(path(&endpoint))
        .and(query_param("link_code", "one-time-handoff"))
        .respond_with(move |request: &Request| {
            assert!(!request.headers.contains_key("authorization"));
            let params = browser_parameters.lock().unwrap();
            let redirect = &params.as_ref().unwrap().0;
            ResponseTemplate::new(302)
                .insert_header("location", linked(redirect.clone(), "discord").as_str())
        })
        .expect(1)
        .mount(&server)
        .await;
    refuse_exchange(&server).await;
    let mut browser_url = None;
    let pending = client
        .link_account("discord", "myapp://oauth/link", |url| {
            assert_eq!(url.as_str(), handoff_url);
            browser_url = Some(url.clone());
            Ok(())
        })
        .await
        .unwrap();
    let browser = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let browser_response = browser.get(browser_url.unwrap()).send().await.unwrap();
    let deep_link = browser_response.headers()["location"].to_str().unwrap();
    assert!(!pending.matches_callback("myapp://oauth/link?state=wrong&linked=discord"));
    assert!(pending.matches_callback(&deep_link.replace("linked=discord", "error=access_denied")));
    assert!(pending.matches_callback(deep_link));
    pending.complete_link(deep_link).await.unwrap();
    assert_eq!(
        client.session_token().unwrap().as_deref(),
        Some("prior-session")
    );
    Mock::given(method("POST"))
        .and(path(format!("{MOUNT}/unlink/discord")))
        .and(header("authorization", "Bearer prior-session"))
        .and(header("origin", server.uri()))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("X-Refreshed-Token", "after-unlink")
                .set_body_json(json!({ "message": "Account unlinked successfully" })),
        )
        .expect(1)
        .mount(&server)
        .await;
    client.unlink_account("discord").await.unwrap();
    assert_eq!(
        client.session_token().unwrap().as_deref(),
        Some("after-unlink")
    );
}

#[tokio::test]
async fn session_refresh_follows_the_same_rules_as_api_refresh() {
    let server = MockServer::start().await;
    let store = Arc::new(MemoryTokenStore::default());
    store.save("current").unwrap();
    let client = Client::new(base_url(&server))
        .unwrap()
        .with_token_store(store.clone());
    let session_path = format!("{MOUNT}/session");
    let replacing = store.clone();
    Mock::given(method("GET"))
        .and(path(&session_path))
        .and(header("authorization", "Bearer current"))
        .respond_with(move |_: &Request| {
            replacing.save("replacement").unwrap();
            json_response(200, GUEST_SESSION_BODY).insert_header("X-Refreshed-Token", "refreshed")
        })
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path(&session_path))
        .and(header("authorization", "Bearer replacement"))
        .respond_with(
            json_response(200, GUEST_SESSION_BODY)
                .insert_header("X-Refreshed-Token", "not a token"),
        )
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path(&session_path))
        .and(|request: &Request| !request.headers.contains_key("authorization"))
        .respond_with(
            json_response(200, GUEST_SESSION_BODY)
                .insert_header("X-Refreshed-Token", "unsolicited"),
        )
        .expect(1)
        .mount(&server)
        .await;

    // A token replaced while the request was in flight is kept.
    client.session().await.unwrap();
    assert_eq!(
        client.session_token().unwrap().as_deref(),
        Some("replacement")
    );

    assert!(matches!(
        client.session().await,
        Err(Error::Protocol("invalid refreshed token header"))
    ));
    assert_eq!(
        client.session_token().unwrap().as_deref(),
        Some("replacement")
    );

    store.clear().unwrap();
    client.session().await.unwrap();
    assert!(client.session_token().unwrap().is_none());
}

#[derive(Default)]
struct UnreadableStore {
    cleared: Arc<AtomicBool>,
}

impl TokenStore for UnreadableStore {
    fn load(&self) -> gau_client::Result<Option<String>> {
        Err(Error::TokenStore(Box::new(std::io::Error::other("locked"))))
    }

    fn save(&self, _: &str) -> gau_client::Result<()> {
        Ok(())
    }

    fn clear(&self) -> gau_client::Result<()> {
        self.cleared.store(true, Ordering::SeqCst);
        Ok(())
    }
}

#[tokio::test]
async fn sign_out_clears_a_token_it_cannot_read_and_reports_why() {
    let store = UnreadableStore::default();
    let cleared = store.cleared.clone();
    let client = Client::new("https://example.test/api/auth")
        .unwrap()
        .with_token_store(store);
    let error = client.sign_out(false).await.unwrap_err();
    assert!(matches!(error, Error::TokenStore(_)));
    assert!(cleared.load(Ordering::SeqCst));
}

#[tokio::test]
async fn sign_out_does_not_wait_for_requests_and_they_cannot_undo_it() {
    let server = MockServer::start().await;
    let store = Arc::new(MemoryTokenStore::default());
    store.save("prior").unwrap();
    let client = Client::new(base_url(&server))
        .unwrap()
        .with_token_store(store);
    let delay = Duration::from_secs(2);
    let handoff = format!("{}{MOUNT}/link/github?link_code=handoff", server.uri());
    Mock::given(path(format!("{MOUNT}/session")))
        .and(header("authorization", "Bearer prior"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_delay(delay)
                .insert_header("X-Refreshed-Token", "refreshed")
                .set_body_json(json!({
                    "user": { "id": "user-1" },
                    "session": { "sub": "user-1" },
                    "accounts": [],
                    "providers": ["github"]
                })),
        )
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(path(format!("{MOUNT}/session")))
        .and(|request: &Request| !request.headers.contains_key("authorization"))
        .respond_with(json_response(200, GUEST_SESSION_BODY))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(path(format!("{MOUNT}/link/github")))
        .respond_with(
            ResponseTemplate::new(200)
                .set_delay(delay)
                .insert_header("X-Refreshed-Token", "refreshed")
                .set_body_json(json!({ "url": handoff })),
        )
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(path(format!("{MOUNT}/signout")))
        .and(header("authorization", "Bearer prior"))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount(&server)
        .await;

    let reader = client.clone();
    let session = tokio::spawn(async move { reader.session().await });
    let linker = client.clone();
    let link = tokio::spawn(async move {
        linker
            .link_account("github", "myapp://oauth/link", |_| {
                panic!("opened the browser after signing out")
            })
            .await
            .map(|_| ())
    });
    while server.received_requests().await.unwrap().len() < 2 {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    client.sign_out(false).await.unwrap();
    assert!(!session.is_finished() && !link.is_finished());
    assert!(client.session_token().unwrap().is_none());

    assert!(session.await.unwrap().unwrap().user.is_none());
    assert!(matches!(link.await.unwrap(), Err(Error::SessionChanged)));
    assert!(client.session_token().unwrap().is_none());
}

#[tokio::test]
async fn token_store_errors_keep_their_cause() {
    let client = Client::new("https://example.test/api/auth")
        .unwrap()
        .with_token_store(UnreadableStore::default());
    let error = client.session().await.unwrap_err();
    assert!(matches!(error, Error::TokenStore(_)));
    let source = std::error::Error::source(&error).unwrap();
    assert_eq!(
        source.downcast_ref::<std::io::Error>().unwrap().to_string(),
        "locked"
    );
}

#[tokio::test]
async fn invalid_session_clears_the_token_and_fetches_the_guest_session() {
    let server = MockServer::start().await;
    let store = Arc::new(MemoryTokenStore::default());
    let client = Client::new(base_url(&server))
        .unwrap()
        .with_token_store(store.clone());
    let session_path = format!("{MOUNT}/session");
    Mock::given(method("GET"))
        .and(path(&session_path))
        .and(header("authorization", "Bearer expired"))
        .respond_with(json_response(401, SESSION_INVALID_BODY))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path(session_path))
        .and(|request: &Request| !request.headers.contains_key("authorization"))
        .respond_with(json_response(200, GUEST_SESSION_BODY))
        .expect(1)
        .mount(&server)
        .await;
    store.save("expired").unwrap();
    let session = client.session().await.unwrap();
    assert!(session.user.is_none() && session.session.is_none() && session.accounts.is_none());
    assert_eq!(session.providers, ["github"]);
    assert!(client.session_token().unwrap().is_none());
}

#[tokio::test]
async fn a_rejected_bearer_does_not_clear_a_replacement_token() {
    let server = MockServer::start().await;
    let store = Arc::new(MemoryTokenStore::default());
    store.save("expired").unwrap();
    let client = Client::new(base_url(&server))
        .unwrap()
        .with_token_store(store.clone());
    let session_path = format!("{MOUNT}/session");
    Mock::given(method("GET"))
        .and(path(&session_path))
        .and(header("authorization", "Bearer expired"))
        .respond_with(move |_: &Request| {
            store.save("replacement").unwrap();
            json_response(401, SESSION_INVALID_BODY)
        })
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(path(session_path))
        .and(|request: &Request| !request.headers.contains_key("authorization"))
        .respond_with(json_response(200, GUEST_SESSION_BODY))
        .expect(0)
        .mount(&server)
        .await;

    let error = client.session().await.unwrap_err();
    assert!(matches!(&error, Error::Api { error, .. } if matches!(**error, Error::SessionInvalid)));
    assert_eq!(error.code(), Some("SESSION_INVALID"));
    assert_eq!(error.status().unwrap(), 401);
    assert_eq!(
        client.session_token().unwrap().as_deref(),
        Some("replacement")
    );
}

#[tokio::test]
async fn unauthorized_unlink_is_typed_without_clearing_the_token() {
    let server = MockServer::start().await;
    let store = Arc::new(MemoryTokenStore::default());
    store.save("expired").unwrap();
    let client = Client::new(base_url(&server))
        .unwrap()
        .with_token_store(store);
    Mock::given(method("POST"))
        .and(path(format!("{MOUNT}/unlink/github")))
        .and(header("authorization", "Bearer expired"))
        .respond_with(json_response(401, UNAUTHORIZED_BODY))
        .expect(1)
        .mount(&server)
        .await;

    let error = client.unlink_account("github").await.unwrap_err();
    assert!(matches!(&error, Error::Api { error, .. } if matches!(**error, Error::Unauthorized)));
    assert_eq!(error.code(), Some("UNAUTHORIZED"));
    assert_eq!(error.status().unwrap(), 401);
    assert_eq!(client.session_token().unwrap().as_deref(), Some("expired"));
}

#[tokio::test]
async fn sign_out_clears_a_rejected_bearer_and_returns_the_typed_error() {
    let server = MockServer::start().await;
    let store = Arc::new(MemoryTokenStore::default());
    store.save("expired").unwrap();
    let client = Client::new(base_url(&server))
        .unwrap()
        .with_token_store(store);
    Mock::given(method("POST"))
        .and(path(format!("{MOUNT}/signout")))
        .and(header("authorization", "Bearer expired"))
        .respond_with(json_response(401, SESSION_INVALID_BODY))
        .expect(1)
        .mount(&server)
        .await;

    let error = client.sign_out(false).await.unwrap_err();
    assert_eq!(error.code(), Some("SESSION_INVALID"));
    assert_eq!(error.status().unwrap(), 401);
    assert!(client.session_token().unwrap().is_none());
}

#[tokio::test]
async fn a_failed_sign_out_request_still_clears_the_local_token() {
    let server = MockServer::start().await;
    let store = Arc::new(MemoryTokenStore::default());
    store.save("current").unwrap();
    let client = Client::new(base_url(&server))
        .unwrap()
        .with_token_store(store);
    Mock::given(method("POST"))
        .and(path(format!("{MOUNT}/signout")))
        .and(header("authorization", "Bearer current"))
        .respond_with(ResponseTemplate::new(500))
        .expect(1)
        .mount(&server)
        .await;

    let error = client.sign_out(false).await.unwrap_err();
    assert_eq!(error.status().unwrap(), 500);
    assert!(client.session_token().unwrap().is_none());

    // An unreachable server also leaves the app signed out locally.
    // wiremock keeps dropped servers listening, so use a freed local port.
    let offline_url = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        format!("http://{}{MOUNT}", listener.local_addr().unwrap())
    };
    let store = Arc::new(MemoryTokenStore::default());
    store.save("current").unwrap();
    let client = Client::new(offline_url).unwrap().with_token_store(store);
    let error = client.sign_out(false).await.unwrap_err();
    assert!(matches!(error, Error::Network(_)), "{error:?}");
    assert!(client.session_token().unwrap().is_none());
}

#[tokio::test]
async fn exchange_reports_a_typed_api_error() {
    let server = MockServer::start().await;
    let client = Client::new(base_url(&server)).unwrap();
    Mock::given(method("POST"))
        .and(path(format!("{MOUNT}/token")))
        .respond_with(json_response(400, INVALID_REQUEST_BODY))
        .expect(1)
        .mount(&server)
        .await;

    let mut redirect = None;
    let pending = client
        .sign_in("github", "myapp://oauth/callback", |url| {
            redirect = Some(query_redirect(url));
            Ok(())
        })
        .unwrap();
    let error = pending
        .complete_sign_in(callback(redirect.unwrap()).as_str())
        .await
        .unwrap_err();
    assert_eq!(error.code(), Some("INVALID_REQUEST"));
    assert_eq!(error.status().unwrap(), 400);
    assert!(client.session_token().unwrap().is_none());
}

#[tokio::test]
async fn unrecognized_api_error_preserves_its_code_and_token() {
    let server = MockServer::start().await;
    let store = Arc::new(MemoryTokenStore::default());
    store.save("other").unwrap();
    let client = Client::new(base_url(&server))
        .unwrap()
        .with_token_store(store);
    Mock::given(method("GET"))
        .and(path(format!("{MOUNT}/session")))
        .and(header("authorization", "Bearer other"))
        .respond_with(json_response(
            401,
            r#"{"error":{"code":"NEW_CODE","message":"An unknown future error"}}"#,
        ))
        .expect(1)
        .mount(&server)
        .await;

    let error = client.session().await.unwrap_err();
    assert!(
        matches!(&error, Error::Api { error, .. } if matches!(&**error, Error::Other(code) if code == "NEW_CODE"))
    );
    assert_eq!(error.code(), Some("NEW_CODE"));
    assert_eq!(error.status().unwrap(), 401);
    assert_eq!(client.session_token().unwrap().as_deref(), Some("other"));
}

#[tokio::test]
async fn a_late_link_cannot_restore_the_token_after_sign_out() {
    let server = MockServer::start().await;
    let store = Arc::new(MemoryTokenStore::default());
    store.save("prior").unwrap();
    let client = Client::new(base_url(&server))
        .unwrap()
        .with_token_store(store);
    let location = Arc::new(std::sync::Mutex::new(None));
    let redirect = location.clone();
    let handoff = format!(
        "{}{}{}",
        server.uri(),
        MOUNT,
        "/link/github?link_code=handoff"
    );
    Mock::given(method("GET"))
        .and(path(format!("{MOUNT}/link/github")))
        .respond_with(move |request: &Request| {
            *redirect.lock().unwrap() = Some(query_redirect(&request.url));
            ResponseTemplate::new(200).set_body_json(json!({ "url": handoff }))
        })
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path(format!("{MOUNT}/signout")))
        .respond_with(|request: &Request| {
            assert!(request.url.query().is_none());
            ResponseTemplate::new(200)
        })
        .expect(1)
        .mount(&server)
        .await;
    refuse_exchange(&server).await;
    let link = client
        .link_account("github", "myapp://oauth/link", |_| Ok(()))
        .await
        .unwrap();
    client.sign_out(false).await.unwrap();
    let redirect = location.lock().unwrap().take().unwrap();
    assert!(matches!(
        link.complete_link(linked(redirect, "github").as_str())
            .await,
        Err(Error::SessionChanged)
    ));
    assert!(client.session_token().unwrap().is_none());
}

#[tokio::test]
async fn link_callbacks_with_a_session_code_are_rejected() {
    let server = MockServer::start().await;
    let store = Arc::new(MemoryTokenStore::default());
    store.save("prior").unwrap();
    let client = Client::new(base_url(&server))
        .unwrap()
        .with_token_store(store);
    let location = Arc::new(std::sync::Mutex::new(None));
    let redirect = location.clone();
    let handoff = format!("{}{MOUNT}/link/github?link_code=handoff", server.uri());
    Mock::given(method("GET"))
        .and(path(format!("{MOUNT}/link/github")))
        .respond_with(move |request: &Request| {
            *redirect.lock().unwrap() = Some(query_redirect(&request.url));
            ResponseTemplate::new(200).set_body_json(json!({ "url": handoff }))
        })
        .expect(1)
        .mount(&server)
        .await;
    refuse_exchange(&server).await;
    let link = client
        .link_account("github", "myapp://oauth/link", |_| Ok(()))
        .await
        .unwrap();
    let redirect = location.lock().unwrap().take().unwrap();
    assert!(matches!(
        link.complete_link(callback(redirect).as_str()).await,
        Err(Error::InvalidCallback)
    ));
    assert_eq!(client.session_token().unwrap().as_deref(), Some("prior"));
}

#[tokio::test]
async fn loopback_link_waits_for_the_linked_provider() {
    let server = MockServer::start().await;
    let store = Arc::new(MemoryTokenStore::default());
    store.save("prior").unwrap();
    let client = Client::new(base_url(&server))
        .unwrap()
        .with_token_store(store);
    let endpoint = format!("{MOUNT}/link/github");
    let handoff = format!("{}{endpoint}?link_code=handoff", server.uri());
    let location = Arc::new(std::sync::Mutex::new(None));
    let redirect = location.clone();
    Mock::given(method("GET"))
        .and(path(&endpoint))
        .and(query_param("redirect", "false"))
        .respond_with(move |request: &Request| {
            *redirect.lock().unwrap() = Some(query_redirect(&request.url));
            ResponseTemplate::new(200).set_body_json(json!({ "url": handoff }))
        })
        .expect(2)
        .mount(&server)
        .await;
    refuse_exchange(&server).await;
    let mut browser = None;
    client
        .link_account_loopback("github", Duration::from_secs(5), |_| {
            let redirect = location.lock().unwrap().take().unwrap();
            browser = Some(tokio::spawn(async move {
                let http = reqwest::Client::builder().no_proxy().build().unwrap();
                // Another provider's result is not this link's result.
                let other = http.get(linked(redirect.clone(), "discord")).send().await;
                assert_eq!(other.unwrap().status(), 400);
            }));
            Ok(())
        })
        .await
        .map(|_| panic!("a callback for another provider must not finish the link"))
        .unwrap_or_else(|error| assert!(matches!(error, Error::InvalidCallback)));
    browser.unwrap().await.unwrap();

    let mut browser = None;
    client
        .link_account_loopback("github", Duration::from_secs(5), |_| {
            let redirect = location.lock().unwrap().take().unwrap();
            browser = Some(tokio::spawn(async move {
                let http = reqwest::Client::builder().no_proxy().build().unwrap();
                let response = http.get(linked(redirect, "github")).send().await.unwrap();
                assert_eq!(response.status(), 200);
            }));
            Ok(())
        })
        .await
        .unwrap();
    browser.unwrap().await.unwrap();
    assert_eq!(client.session_token().unwrap().as_deref(), Some("prior"));
}

#[tokio::test]
async fn an_idle_connection_does_not_delay_the_loopback_callback() {
    let client = Client::new("https://example.test/api/auth").unwrap();
    let mut browser = None;
    let result = client
        .sign_in_loopback("github", Duration::from_secs(3), |start| {
            let mut redirect = query_redirect(start);
            redirect
                .query_pairs_mut()
                .append_pair("error", "access_denied");
            browser = Some(tokio::spawn(async move {
                let address = ("127.0.0.1", redirect.port().unwrap());
                let _idle = tokio::net::TcpStream::connect(address).await.unwrap();
                tokio::time::sleep(Duration::from_millis(100)).await;
                let http = reqwest::Client::builder().no_proxy().build().unwrap();
                http.get(redirect).send().await.unwrap();
            }));
            Ok(())
        })
        .await;
    assert!(matches!(result, Err(Error::OAuthCancelled)), "{result:?}");
    browser.unwrap().await.unwrap();
}

#[tokio::test]
async fn times_out_without_a_loopback_callback() {
    let client = Client::new("https://example.test/api/auth").unwrap();
    assert!(matches!(
        client
            .sign_in_loopback("github", Duration::from_millis(20), |_| Ok(()))
            .await,
        Err(Error::Timeout)
    ));
}

#[tokio::test]
async fn token_exchange_does_not_follow_redirects() {
    let server = MockServer::start().await;
    let client = Client::new(base_url(&server)).unwrap();
    Mock::given(method("POST"))
        .and(path(format!("{MOUNT}/token")))
        .respond_with(ResponseTemplate::new(307).insert_header("location", "/elsewhere"))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(path("/elsewhere"))
        .respond_with(ResponseTemplate::new(200))
        .expect(0)
        .mount(&server)
        .await;
    let mut redirect = None;
    let sign_in = client
        .sign_in("github", "myapp://oauth/callback", |url| {
            redirect = Some(query_redirect(url));
            Ok(())
        })
        .unwrap();
    assert!(matches!(
        sign_in.complete_sign_in(callback(redirect.unwrap()).as_str()).await,
        Err(Error::HttpStatus(status)) if status == 307
    ));
    assert!(client.session_token().unwrap().is_none());
}
