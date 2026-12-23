use std::{net::Ipv4Addr, time::Duration};

use futures_util::{stream::FuturesUnordered, StreamExt};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};
use url::Url;

use crate::{oauth::Attempt, Error, Result};

const PATH: &str = "/gau/callback";
const MAX_HEADERS: usize = 16 * 1024;
const READ_TIMEOUT: Duration = Duration::from_secs(5);
const WRITE_TIMEOUT: Duration = Duration::from_secs(1);

pub(crate) struct Loopback {
    listener: TcpListener,
    redirect: Url,
    host: String,
}

impl Loopback {
    pub(crate) async fn bind() -> Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(Error::Listener)?;
        let host = listener.local_addr().map_err(Error::Listener)?.to_string();
        let redirect = Url::parse(&format!("http://{host}{PATH}")).expect("valid loopback address");
        Ok(Self {
            listener,
            redirect,
            host,
        })
    }

    pub(crate) fn redirect(&self) -> &Url {
        &self.redirect
    }

    pub(crate) async fn wait(self, attempt: &Attempt, limit: Duration) -> Result<String> {
        self.wait_for(limit, |url| attempt.parse_callback(url))
            .await
    }

    /// Wait for the first authentic callback and parse it with `parse`.
    pub(crate) async fn wait_for<T>(
        self,
        limit: Duration,
        parse: impl Fn(&str) -> Result<T>,
    ) -> Result<T> {
        timeout(limit, async {
            // Browsers can open connections that never send anything.
            let mut connections = FuturesUnordered::new();
            loop {
                let (mut stream, url) = tokio::select! {
                    accepted = self.listener.accept() => {
                        let (mut stream, _) = accepted.map_err(Error::Listener)?;
                        connections.push(async {
                            let url = timeout(READ_TIMEOUT, self.read_callback(&mut stream)).await;
                            (stream, url.ok().flatten())
                        });
                        continue;
                    }
                    Some(connection) = connections.next() => connection,
                };
                let Some(url) = url else {
                    respond(&mut stream, false).await;
                    continue;
                };
                let result = parse(url.as_str());
                // Do not consume the attempt on unrelated requests or a bad
                // state. An authentic callback, including an error, is single-use.
                respond(&mut stream, result.is_ok()).await;
                if !matches!(result, Err(Error::CallbackMismatch | Error::StateMismatch)) {
                    return result;
                }
            }
        })
        .await
        .map_err(|_| Error::Timeout)?
    }

    async fn read_callback(&self, stream: &mut TcpStream) -> Option<Url> {
        let mut bytes = Vec::with_capacity(1024);
        let mut chunk = [0; 1024];
        while bytes.len() < MAX_HEADERS {
            let available = chunk.len().min(MAX_HEADERS - bytes.len());
            let read = stream.read(&mut chunk[..available]).await.ok()?;
            if read == 0 {
                return None;
            }
            bytes.extend_from_slice(&chunk[..read]);
            let mut headers = [httparse::EMPTY_HEADER; 64];
            let mut request = httparse::Request::new(&mut headers);
            if request.parse(&bytes).ok()?.is_partial() {
                continue;
            }
            let path = request.path?;
            if request.method != Some("GET")
                || !valid_headers(request.headers, &self.host)
                || path.split('?').next()? != PATH
                || path.contains(['\\', '#'])
                || path.bytes().any(|byte| byte <= 32 || byte >= 127)
            {
                return None;
            }
            return self.redirect.join(path).ok();
        }
        None
    }
}

fn valid_headers(headers: &[httparse::Header<'_>], host: &str) -> bool {
    let mut hosts = headers
        .iter()
        .filter(|header| header.name.eq_ignore_ascii_case("host"));
    hosts
        .next()
        .is_some_and(|header| header.value == host.as_bytes())
        && hosts.next().is_none()
        && !headers.iter().any(|header| {
            header.name.eq_ignore_ascii_case("transfer-encoding")
                || (header.name.eq_ignore_ascii_case("content-length") && header.value != b"0")
        })
}

async fn respond(stream: &mut TcpStream, success: bool) {
    let (status, title, message) = if success {
        (
            "200 OK",
            "Return to the app",
            "You can close this window and return to the app.",
        )
    } else {
        (
            "400 Bad Request",
            "Callback not accepted",
            "This authentication callback could not be accepted.",
        )
    };
    let body = format!(
        "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>{title}</title><p>{message}</p></html>"
    );
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\
         Cache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\n\
         Content-Security-Policy: default-src 'none'; frame-ancestors 'none'\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = timeout(WRITE_TIMEOUT, stream.write_all(response.as_bytes())).await;
}
