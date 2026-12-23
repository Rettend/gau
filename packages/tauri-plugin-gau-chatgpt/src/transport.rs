use std::{future::Future, time::Duration};

use futures_util::StreamExt;
use reqwest::{
    header::{HeaderMap, HeaderName, HeaderValue, AUTHORIZATION},
    redirect::Policy,
    Client, ClientBuilder, Method,
};
use serde::{Deserialize, Serialize};
use tauri::ipc::InvokeResponseBody;
use tokio_util::sync::CancellationToken;
use url::Url;
use zeroize::Zeroizing;

use crate::{Error, Result};

const MAX_HEADERS: usize = 128;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
// Includes the upload.
const HEADER_TIMEOUT: Duration = Duration::from_secs(5 * 60);
// Reasoning models can stream nothing for minutes.
const UPSTREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(15 * 60);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FetchRequest {
    pub(crate) url: String,
    pub(crate) method: String,
    pub(crate) headers: Vec<(String, String)>,
    #[serde(skip)]
    pub(crate) body: Option<Vec<u8>>,
}

#[derive(Deserialize)]
struct ResponsesBody {
    store: bool,
    stream: bool,
    #[serde(rename = "input")]
    _input: Vec<serde::de::IgnoredAny>,
}

fn validate_responses_body(body: &[u8]) -> Result<()> {
    let json = std::str::from_utf8(body).map_err(|_| invalid_request())?;
    // Serde also accepts positional arrays for structs.
    if !json.trim_start().starts_with('{') {
        return Err(invalid_request());
    }
    let payload: ResponsesBody = serde_json::from_str(json).map_err(|_| invalid_request())?;
    if payload.store || !payload.stream {
        return Err(invalid_request());
    }
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum FetchEvent {
    Response {
        status: u16,
        #[serde(rename = "statusText")]
        status_text: String,
        headers: Vec<(String, String)>,
        url: String,
    },
    #[serde(skip)]
    Chunk(Vec<u8>),
    End,
}

impl FetchEvent {
    pub(crate) fn into_body(self) -> InvokeResponseBody {
        match self {
            Self::Chunk(bytes) => bytes.into(),
            event => serde_json::to_string(&event)
                .expect("strings and numbers serialize")
                .into(),
        }
    }
}

struct ValidatedRequest {
    url: Url,
    method: Method,
    headers: HeaderMap,
    body: Option<Vec<u8>>,
}

pub(crate) struct Transport {
    client: Client,
    header_timeout: Duration,
    idle_timeout: Duration,
}

impl Transport {
    pub(crate) fn new() -> Result<Self> {
        Ok(Self {
            client: client_builder(CONNECT_TIMEOUT)
                .https_only(true)
                .build()
                .map_err(|_| {
                    Error::new(
                        "transport_unavailable",
                        "Could not initialize the native HTTP transport.",
                    )
                })?,
            header_timeout: HEADER_TIMEOUT,
            idle_timeout: UPSTREAM_IDLE_TIMEOUT,
        })
    }

    pub(crate) async fn fetch<C, F, S>(
        &self,
        request: FetchRequest,
        cancel: &CancellationToken,
        credentials: C,
        send: S,
    ) -> Result<()>
    where
        C: FnOnce() -> F,
        F: Future<Output = Result<String>>,
        S: FnMut(FetchEvent) -> Result<()>,
    {
        // Neither the credential callback nor the network is touched until the
        // complete destination, method, headers and body have been validated.
        let request = validate(request)?;
        self.fetch_validated(request, cancel, credentials, send)
            .await
    }

    async fn fetch_validated<C, F, S>(
        &self,
        mut request: ValidatedRequest,
        cancel: &CancellationToken,
        credentials: C,
        mut send: S,
    ) -> Result<()>
    where
        C: FnOnce() -> F,
        F: Future<Output = Result<String>>,
        S: FnMut(FetchEvent) -> Result<()>,
    {
        check_cancelled(cancel)?;
        // Refresh-token rotation is a critical section: do not select against
        // cancellation here. The engine must finish persisting a rotated token
        // even when the webview cancels or closes while it is refreshing.
        let access_token = credentials().await.map(Zeroizing::new);
        check_cancelled(cancel)?;
        let access_token = access_token?;
        let bearer = Zeroizing::new(format!("Bearer {}", access_token.as_str()));
        let mut authorization = HeaderValue::from_str(&bearer)
            .map_err(|_| Error::new("invalid_credential", "The native access token is invalid."))?;
        authorization.set_sensitive(true);
        request.headers.insert(AUTHORIZATION, authorization);
        drop(bearer);
        drop(access_token);

        let mut outgoing = self
            .client
            .request(request.method, request.url)
            .headers(request.headers);
        if let Some(body) = request.body {
            outgoing = outgoing.body(body);
        }
        let response = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(Error::cancelled()),
            result = tokio::time::timeout(self.header_timeout, outgoing.send()) => {
                result.map_err(|_| timed_out())?.map_err(|_| network_error())?
            }
        };
        check_cancelled(cancel)?;
        let status = response.status();
        let event = FetchEvent::Response {
            status: status.as_u16(),
            status_text: status.canonical_reason().unwrap_or("").into(),
            headers: response
                .headers()
                .iter()
                .filter_map(|(name, value)| {
                    // Match browser fetch's cookie boundary; never expose native
                    // cookies or authentication headers through the response.
                    if matches!(
                        name.as_str(),
                        "set-cookie" | "authorization" | "proxy-authorization"
                    ) {
                        None
                    } else {
                        value
                            .to_str()
                            .ok()
                            .map(|value| (name.as_str().into(), value.into()))
                    }
                })
                .collect(),
            url: response.url().to_string(),
        };
        send(event)?;

        // HTTP failures are ordinary responses, including their streamed body.
        // The SDK, not this transport, decides how to handle a 4xx or 5xx.
        let mut stream = response.bytes_stream();
        loop {
            let next = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(Error::cancelled()),
                result = tokio::time::timeout(self.idle_timeout, stream.next()) => {
                    result.map_err(|_| timed_out())?
                }
            };
            let Some(bytes) = next else { break };
            let bytes = bytes.map_err(|_| network_error())?;
            send(FetchEvent::Chunk(bytes.into()))?;
        }
        send(FetchEvent::End)
    }
}

#[cfg(test)]
impl Transport {
    pub(crate) fn for_test() -> Self {
        Self {
            client: client_builder(CONNECT_TIMEOUT).no_proxy().build().unwrap(),
            header_timeout: Duration::from_secs(2),
            idle_timeout: Duration::from_secs(2),
        }
    }

    // A crate-private, test-only seam: validate the public URL first, then use
    // a local mock. No custom authenticated origin is available in production.
    pub(crate) async fn fetch_from_test_endpoint<C, F, S>(
        &self,
        request: FetchRequest,
        endpoint: Url,
        cancel: &CancellationToken,
        credentials: C,
        send: S,
    ) -> Result<()>
    where
        C: FnOnce() -> F,
        F: Future<Output = Result<String>>,
        S: FnMut(FetchEvent) -> Result<()>,
    {
        let mut request = validate(request)?;
        request.url = endpoint;
        self.fetch_validated(request, cancel, credentials, send)
            .await
    }
}

fn client_builder(connect_timeout: Duration) -> ClientBuilder {
    // reqwest trusts the operating system's certificates and uses the system proxy by default.
    // No total request timeout: a successful SSE stream can run for hours.
    Client::builder()
        .redirect(Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(connect_timeout)
}

fn validate(request: FetchRequest) -> Result<ValidatedRequest> {
    if request.url.len() > 8192
        || request
            .url
            .bytes()
            .any(|byte| byte.is_ascii_control() || byte == b'\\')
    {
        return Err(invalid_request());
    }
    let authority = request
        .url
        .split_once("://")
        .map(|(_, rest)| rest.split(['/', '?', '#']).next().unwrap_or(""));
    let url = Url::parse(&request.url).map_err(|_| invalid_request())?;
    if url.scheme() != "https"
        || url.host_str() != Some("api.openai.com")
        || url.port_or_known_default() != Some(443)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || authority.is_none_or(|authority| authority.contains('@'))
    {
        return Err(invalid_request());
    }
    let method = Method::from_bytes(request.method.as_bytes()).map_err(|_| invalid_request())?;
    let path_allowed = match method {
        Method::POST => url.path() == "/v1/responses",
        Method::GET => {
            url.path() == "/v1/models"
                || url.path().strip_prefix("/v1/models/").is_some_and(|id| {
                    !id.is_empty()
                        && id.bytes().all(|byte| {
                            byte.is_ascii_alphanumeric()
                                || matches!(byte, b'-' | b'_' | b'.' | b':')
                        })
                })
        }
        _ => false,
    };
    if !path_allowed || (method == Method::GET && request.body.is_some()) {
        return Err(invalid_request());
    }
    if method == Method::POST {
        validate_responses_body(request.body.as_deref().ok_or_else(invalid_request)?)?;
    }
    if request.headers.len() > MAX_HEADERS
        || request
            .headers
            .iter()
            .try_fold(0_usize, |bytes, (name, value)| {
                bytes.checked_add(name.len())?.checked_add(value.len())
            })
            .is_none_or(|bytes| bytes > MAX_HEADER_BYTES)
    {
        return Err(invalid_request());
    }
    let mut headers = HeaderMap::new();
    for (name, value) in request.headers {
        let name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| invalid_request())?;
        if matches!(
            name.as_str(),
            "content-type" | "accept" | "openai-beta" | "user-agent"
        ) || name.as_str().starts_with("x-stainless-")
        {
            let value = HeaderValue::from_str(&value).map_err(|_| invalid_request())?;
            headers.append(name, value);
        }
        // Everything else is stripped, including dummy SDK Authorization,
        // Cookie, Host, proxy headers, OpenAI-Organization and OpenAI-Project.
    }
    Ok(ValidatedRequest {
        url,
        method,
        headers,
        body: request.body,
    })
}

fn check_cancelled(cancel: &CancellationToken) -> Result<()> {
    if cancel.is_cancelled() {
        Err(Error::cancelled())
    } else {
        Ok(())
    }
}

fn invalid_request() -> Error {
    Error::new(
        "unsupported_request",
        "Only supported HTTPS OpenAI API requests are allowed.",
    )
}

fn network_error() -> Error {
    Error::new("network_error", "The native OpenAI request failed.")
}

fn timed_out() -> Error {
    Error::new("timeout", "The native OpenAI request or stream timed out.")
}

#[cfg(test)]
pub(crate) fn responses_request() -> FetchRequest {
    FetchRequest {
        url: "https://api.openai.com/v1/responses".into(),
        method: "POST".into(),
        headers: Vec::new(),
        body: Some(
            br#"{"model":"gpt-test","input":[{"role":"user","content":"Hello"}],"store":false,"stream":true}"#.to_vec(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    };
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
        sync::oneshot,
        task::JoinHandle,
    };

    fn request(url: &str, method: &str) -> FetchRequest {
        FetchRequest {
            url: url.into(),
            method: method.into(),
            headers: Vec::new(),
            body: None,
        }
    }

    fn test_transport() -> Transport {
        Transport::for_test()
    }

    // This seam exists only in unit tests. It still validates the public URL
    // first, and cannot add a custom authenticated host to the plugin API.
    async fn local_fetch<C, F, S>(
        transport: &Transport,
        request: FetchRequest,
        endpoint: Url,
        cancel: &CancellationToken,
        credentials: C,
        send: S,
    ) -> Result<()>
    where
        C: FnOnce() -> F,
        F: Future<Output = Result<String>>,
        S: FnMut(FetchEvent) -> Result<()>,
    {
        transport
            .fetch_from_test_endpoint(request, endpoint, cancel, credentials, send)
            .await
    }

    async fn read_request(stream: &mut TcpStream) -> String {
        let mut bytes = Vec::new();
        let mut chunk = [0_u8; 4096];
        let header_end = loop {
            let count = stream.read(&mut chunk).await.unwrap();
            assert_ne!(count, 0);
            bytes.extend_from_slice(&chunk[..count]);
            if let Some(index) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
                break index + 4;
            }
        };
        let content_length = String::from_utf8_lossy(&bytes[..header_end])
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().unwrap())
            })
            .unwrap_or(0);
        while bytes.len() - header_end < content_length {
            let count = stream.read(&mut chunk).await.unwrap();
            assert_ne!(count, 0);
            bytes.extend_from_slice(&chunk[..count]);
        }
        String::from_utf8(bytes).unwrap()
    }

    async fn server(status: &str, headers: &str, body: Vec<u8>) -> (Url, JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = Url::parse(&format!(
            "http://{}/v1/responses",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let mut response = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n",
            body.len()
        )
        .into_bytes();
        response.extend_from_slice(&body);
        let task = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let request = read_request(&mut stream).await;
            // Cancellation can close the peer while this write is pending.
            let _ = stream.write_all(&response).await;
            let _ = stream.shutdown().await;
            request
        });
        (endpoint, task)
    }

    #[test]
    fn destination_boundary_accepts_only_supported_openai_routes() {
        assert!(validate(responses_request()).is_ok());
        for (url, method) in [
            ("https://api.openai.com/v1/models", "GET"),
            ("https://api.openai.com:443/v1/models", "GET"),
            ("https://api.openai.com/v1/models/gpt-4.1", "GET"),
        ] {
            assert!(validate(request(url, method)).is_ok(), "{url} {method}");
        }
        for (url, method) in [
            ("http://api.openai.com/v1/models", "GET"),
            ("https://example.com/v1/responses", "POST"),
            ("https://api.openai.com.example.com/v1/models", "GET"),
            ("https://api.openai.com./v1/models", "GET"),
            ("https://api.openai.com:444/v1/models", "GET"),
            ("https://user:pass@api.openai.com/v1/models", "GET"),
            ("https://@api.openai.com/v1/models", "GET"),
            ("https://api.openai.com/v1/models#fragment", "GET"),
            ("file:///v1/models", "GET"),
            ("https://api.openai.com/v1/chat/completions", "POST"),
            ("https://api.openai.com/v1/responses", "GET"),
            ("https://api.openai.com/v1/models", "POST"),
            ("https://api.openai.com/v1/models/one/more", "GET"),
            ("https://api.openai.com/v1/models/id%2fmore", "GET"),
            ("https://api.openai.com/v1/responses/", "POST"),
            ("https://api.openai.com/v1/models", "DELETE"),
            ("https://api.openai.com\\v1\\models", "GET"),
            ("https://api.openai.com/v1/\nmodels", "GET"),
        ] {
            let mut input = request(url, method);
            if method == "POST" {
                input.body = responses_request().body;
            }
            assert!(validate(input).is_err(), "{url} {method}");
        }
    }

    #[test]
    fn only_sdk_headers_survive_and_headers_are_bounded() {
        let mut input = responses_request();
        input.headers = [
            ("Authorization", "Bearer dummy"),
            ("Cookie", "session=secret"),
            ("Host", "evil.example"),
            ("Proxy-Authorization", "Basic secret"),
            ("Proxy-Connection", "keep-alive"),
            ("OpenAI-Organization", "org-evil"),
            ("OpenAI-Project", "proj-evil"),
            ("Content-Length", "999"),
            ("Content-Type", "application/json"),
            ("Accept", "text/event-stream"),
            ("OpenAI-Beta", "responses=v1"),
            ("User-Agent", "OpenAI/JS"),
            ("X-Stainless-Lang", "js"),
            ("x-stainless-retry-count", "0"),
        ]
        .into_iter()
        .map(|(name, value)| (name.into(), value.into()))
        .collect();
        let validated = validate(input).unwrap();
        assert_eq!(validated.headers.len(), 6);
        assert_eq!(validated.headers["content-type"], "application/json");
        assert_eq!(validated.headers["x-stainless-lang"], "js");
        assert!(!validated.headers.contains_key(AUTHORIZATION));
        let mut input = responses_request();
        input
            .headers
            .push(("accept".into(), "ok\r\nx-header: injected".into()));
        assert!(validate(input).is_err());
        let mut input = responses_request();
        input
            .headers
            .push(("accept".into(), "a".repeat(MAX_HEADER_BYTES)));
        assert!(validate(input).is_err());
        let mut input = responses_request();
        input.headers = vec![("accept".into(), "ok".into()); MAX_HEADERS + 1];
        assert!(validate(input).is_err());
        let mut input = request("https://api.openai.com/v1/models", "GET");
        input.body = Some(Vec::new());
        assert!(validate(input).is_err());
    }

    #[tokio::test]
    async fn invalid_responses_bodies_never_retrieve_credentials() {
        let transport = test_transport();
        for body in [
            None,
            Some(""),
            Some("{"),
            Some("[false,true,[]]"),
            Some(r#"{"stream":true,"input":[]}"#),
            Some(r#"{"store":true,"stream":true,"input":[]}"#),
            Some(r#"{"store":"false","stream":true,"input":[]}"#),
            Some(r#"{"store":true,"store":false,"stream":true,"input":[]}"#),
            Some(r#"{"store":false,"input":[]}"#),
            Some(r#"{"store":false,"stream":false,"input":[]}"#),
            Some(r#"{"store":false,"stream":"true","input":[]}"#),
            Some(r#"{"store":false,"stream":true}"#),
            Some(r#"{"store":false,"stream":true,"input":"hello"}"#),
            Some(r#"{"store":false,"stream":true,"input":null}"#),
            Some(r#"{"store":false,"stream":true,"input":{}}"#),
        ] {
            let mut input = responses_request();
            input.body = body.map(|json| json.as_bytes().to_vec());
            let error = transport
                .fetch(
                    input,
                    &CancellationToken::new(),
                    || async { panic!("retrieved credentials for {body:?}") },
                    |_| panic!("emitted an event for {body:?}"),
                )
                .await
                .unwrap_err();
            assert_eq!(error.code, "unsupported_request", "{body:?}");
        }
    }

    #[tokio::test]
    async fn invalid_destinations_never_retrieve_credentials() {
        let calls = AtomicUsize::new(0);
        let cancel = CancellationToken::new();
        let result = test_transport()
            .fetch(
                FetchRequest {
                    url: "https://evil.example/v1/responses".into(),
                    ..responses_request()
                },
                &cancel,
                || async {
                    calls.fetch_add(1, Ordering::SeqCst);
                    Ok("native-secret".into())
                },
                |_| panic!("an invalid request must not emit events"),
            )
            .await;
        assert!(matches!(result, Err(error) if error.code == "unsupported_request"));
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn http_errors_are_streamed_and_native_authorization_replaces_dummy_headers() {
        let body = br#"{"error":{"message":"ordinary API error"}}"#.to_vec();
        let (endpoint, server) = server("401 Unauthorized", "Content-Type: application/json\r\nX-Request-Id: req-test\r\nSet-Cookie: hidden=native\r\n", body.clone()).await;
        let transport = test_transport();
        let cancel = CancellationToken::new();
        let mut input = responses_request();
        input.headers = vec![
            ("Authorization".into(), "Bearer dummy".into()),
            ("Cookie".into(), "secret=hidden".into()),
            ("OpenAI-Project".into(), "wrong-project".into()),
        ];
        let mut events = Vec::new();
        local_fetch(
            &transport,
            input,
            endpoint,
            &cancel,
            || async { Ok("native-secret".into()) },
            |event| {
                events.push(event);
                Ok(())
            },
        )
        .await
        .unwrap();
        assert!(
            matches!(&events[0], FetchEvent::Response { status: 401, status_text, headers, .. }
            if status_text == "Unauthorized" && headers.iter().any(|(name, value)| name == "x-request-id" && value == "req-test") && !headers.iter().any(|(name, _)| name == "set-cookie"))
        );
        let chunks = events
            .iter()
            .filter_map(|event| match event {
                FetchEvent::Chunk(data) => Some(data.as_slice()),
                _ => None,
            })
            .flatten()
            .copied()
            .collect::<Vec<_>>();
        assert_eq!(chunks, body);
        assert!(matches!(events.last(), Some(FetchEvent::End)));
        let sent = server.await.unwrap();
        assert!(sent
            .as_bytes()
            .ends_with(&responses_request().body.unwrap()));
        let sent = sent.to_ascii_lowercase();
        assert!(sent.contains("authorization: bearer native-secret\r\n"));
        assert!(!sent.contains("dummy"));
        assert!(!sent.contains("cookie:"));
        assert!(!sent.contains("openai-project:"));
    }

    #[tokio::test]
    async fn cancellation_during_refresh_waits_for_credential_persistence() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = Url::parse(&format!(
            "http://{}/v1/responses",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let transport = test_transport();
        let cancel = CancellationToken::new();
        let worker_cancel = cancel.clone();
        let persisted = Arc::new(AtomicBool::new(false));
        let worker_persisted = persisted.clone();
        let (started, started_receiver) = oneshot::channel();
        let (finish, finish_receiver) = oneshot::channel();
        let worker = tokio::spawn(async move {
            local_fetch(
                &transport,
                responses_request(),
                endpoint,
                &worker_cancel,
                || async move {
                    started.send(()).unwrap();
                    finish_receiver.await.unwrap();
                    worker_persisted.store(true, Ordering::SeqCst);
                    Ok("rotated-native-secret".into())
                },
                |_| panic!("a cancelled refresh must not send a request"),
            )
            .await
        });
        started_receiver.await.unwrap();
        cancel.cancel();
        assert!(!worker.is_finished());
        assert!(!persisted.load(Ordering::SeqCst));
        finish.send(()).unwrap();
        let result = worker.await.unwrap();
        assert!(matches!(result, Err(error) if error.code == "cancelled"));
        assert!(persisted.load(Ordering::SeqCst));
        assert!(
            tokio::time::timeout(Duration::from_millis(40), listener.accept())
                .await
                .is_err()
        );
    }

    #[test]
    fn production_transport_waits_minutes_for_a_quiet_upstream() {
        let transport = Transport::new().unwrap();
        assert_eq!(transport.header_timeout, Duration::from_secs(5 * 60));
        assert_eq!(transport.idle_timeout, Duration::from_secs(15 * 60));
    }

    #[tokio::test]
    async fn headers_can_arrive_after_the_connect_limit() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = Url::parse(&format!(
            "http://{}/v1/responses",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            read_request(&mut stream).await;
            tokio::time::sleep(Duration::from_millis(600)).await;
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
                .await
                .unwrap();
        });
        let transport = Transport {
            client: client_builder(Duration::from_millis(200))
                .no_proxy()
                .build()
                .unwrap(),
            ..test_transport()
        };
        let mut status = None;
        local_fetch(
            &transport,
            responses_request(),
            endpoint,
            &CancellationToken::new(),
            || async { Ok("native-secret".into()) },
            |event| {
                if let FetchEvent::Response { status: value, .. } = event {
                    status = Some(value);
                }
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(status, Some(200));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn channel_failure_ends_the_request() {
        let (endpoint, server) = server("200 OK", "", vec![b'x'; 10]).await;
        let cancel = CancellationToken::new();
        let result = local_fetch(
            &test_transport(),
            responses_request(),
            endpoint,
            &cancel,
            || async { Ok("native-secret".into()) },
            |_| {
                Err(Error::new(
                    "channel_closed",
                    "The response stream was closed.",
                ))
            },
        )
        .await;
        assert!(matches!(result, Err(error) if error.code == "channel_closed"));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn redirects_are_returned_without_following_them() {
        let destination = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let location = format!(
            "Location: http://{}/redirected\r\n",
            destination.local_addr().unwrap()
        );
        let (endpoint, server) = server("307 Temporary Redirect", &location, Vec::new()).await;
        let mut statuses = Vec::new();
        local_fetch(
            &test_transport(),
            responses_request(),
            endpoint,
            &CancellationToken::new(),
            || async { Ok("native-secret".into()) },
            |event| {
                if let FetchEvent::Response { status, .. } = event {
                    statuses.push(status);
                }
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(statuses, [307]);
        assert!(
            tokio::time::timeout(Duration::from_millis(40), destination.accept())
                .await
                .is_err()
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn header_and_body_idle_timeouts_do_not_become_a_total_stream_deadline() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = Url::parse(&format!(
            "http://{}/v1/responses",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            read_request(&mut stream).await;
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n")
                .await
                .unwrap();
            tokio::time::sleep(Duration::from_millis(200)).await;
            stream.write_all(b"a").await.unwrap();
            tokio::time::sleep(Duration::from_millis(200)).await;
            stream.write_all(b"b").await.unwrap();
        });
        let mut transport = test_transport();
        transport.header_timeout = Duration::from_millis(300);
        transport.idle_timeout = Duration::from_secs(1);
        let cancel = CancellationToken::new();
        let mut received = Vec::new();
        local_fetch(
            &transport,
            responses_request(),
            endpoint,
            &cancel,
            || async { Ok("native-secret".into()) },
            |event| {
                if let FetchEvent::Chunk(data) = event {
                    received.extend(data);
                }
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(received, b"ab");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn stalled_headers_and_body_reads_have_idle_deadlines() {
        for send_headers in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let endpoint = Url::parse(&format!(
                "http://{}/v1/responses",
                listener.local_addr().unwrap()
            ))
            .unwrap();
            let (stop, stopped) = oneshot::channel();
            let server = tokio::spawn(async move {
                let (mut stream, _) = listener.accept().await.unwrap();
                read_request(&mut stream).await;
                if send_headers {
                    stream
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\n")
                        .await
                        .unwrap();
                }
                stopped.await.unwrap();
            });
            let mut transport = test_transport();
            transport.header_timeout = Duration::from_millis(200);
            transport.idle_timeout = Duration::from_millis(100);
            let mut response_seen = false;
            let result = local_fetch(
                &transport,
                responses_request(),
                endpoint,
                &CancellationToken::new(),
                || async { Ok("native-secret".into()) },
                |event| {
                    response_seen |= matches!(event, FetchEvent::Response { .. });
                    Ok(())
                },
            )
            .await;
            assert!(matches!(result, Err(error) if error.code == "timeout"));
            assert_eq!(response_seen, send_headers);
            stop.send(()).unwrap();
            server.await.unwrap();
        }
    }

    #[tokio::test]
    async fn cancellation_interrupts_the_network_header_wait() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = Url::parse(&format!(
            "http://{}/v1/responses",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let (started, started_receiver) = oneshot::channel();
        let (stop, stopped) = oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            read_request(&mut stream).await;
            started.send(()).unwrap();
            stopped.await.unwrap();
        });
        let transport = test_transport();
        let cancel = CancellationToken::new();
        let worker_cancel = cancel.clone();
        let worker = tokio::spawn(async move {
            local_fetch(
                &transport,
                responses_request(),
                endpoint,
                &worker_cancel,
                || async { Ok("native-secret".into()) },
                |_| panic!("a stalled response must not emit events"),
            )
            .await
        });
        started_receiver.await.unwrap();
        cancel.cancel();
        let result = tokio::time::timeout(Duration::from_secs(1), worker)
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(result, Err(error) if error.code == "cancelled"));
        stop.send(()).unwrap();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn post_connection_failure_is_not_retried_or_exposed_verbatim() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = Url::parse(&format!(
            "http://{}/v1/responses",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            read_request(&mut stream).await;
            drop(stream);
            tokio::time::timeout(Duration::from_millis(100), listener.accept())
                .await
                .is_ok()
        });
        let result = local_fetch(
            &test_transport(),
            responses_request(),
            endpoint,
            &CancellationToken::new(),
            || async { Ok("native-secret".into()) },
            |_| panic!("a broken connection must not emit events"),
        )
        .await;
        let error = result.unwrap_err();
        assert_eq!(error.code, "network_error");
        assert_eq!(error.message, "The native OpenAI request failed.");
        assert!(!server.await.unwrap());
    }

    #[test]
    fn events_match_the_ipc_contract() {
        let json = |event: FetchEvent| match event.into_body() {
            InvokeResponseBody::Json(json) => serde_json::from_str::<serde_json::Value>(&json),
            InvokeResponseBody::Raw(_) => panic!("expected JSON"),
        };
        let response = json(FetchEvent::Response {
            status: 200,
            status_text: "OK".into(),
            headers: vec![("content-type".into(), "application/json".into())],
            url: "https://api.openai.com/v1/responses".into(),
        })
        .unwrap();
        assert_eq!(
            response,
            serde_json::json!({
                "type": "response",
                "status": 200,
                "statusText": "OK",
                "headers": [["content-type", "application/json"]],
                "url": "https://api.openai.com/v1/responses",
            })
        );
        assert_eq!(
            json(FetchEvent::End).unwrap(),
            serde_json::json!({ "type": "end" })
        );
        assert!(matches!(
            FetchEvent::Chunk(vec![0, 255]).into_body(),
            InvokeResponseBody::Raw(bytes) if bytes == [0, 255]
        ));
    }
}
