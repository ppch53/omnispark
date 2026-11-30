//! OAuth callback handling: custom-scheme / App-Link / loopback URL parsing
//! with strict validation, deterministic intent ids, and the macOS loopback
//! redirect server.

use sha2::{Digest, Sha256};
use url::Url;

use crate::intents;
use crate::ipc::{NativeIntent, OAuthCallbackEvent};

pub const CUSTOM_SCHEME: &str = "io.qzz.ppch.omnispark";
pub const CALLBACK_PATH: &str = "/auth/callback";
pub const APP_LINK_PATH: &str = "/app/auth/callback";

/// Deterministic id: first 24 hex chars of sha256 over the significant parts,
/// so the same callback delivered twice (deep-link get_current + on_open_url,
/// or loopback + scheme) collapses into one queue entry.
pub fn oauth_intent_id(event: &OAuthCallbackEvent) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"oauth_callback|");
    match event {
        OAuthCallbackEvent::Success { code, state, .. } => {
            hasher.update(b"ok|");
            hasher.update(code.as_bytes());
            hasher.update(b"|");
            hasher.update(state.as_bytes());
        }
        OAuthCallbackEvent::Failure {
            error,
            error_description,
            state,
            ..
        } => {
            hasher.update(b"err|");
            hasher.update(error.as_bytes());
            hasher.update(b"|");
            hasher.update(error_description.as_deref().unwrap_or("").as_bytes());
            hasher.update(b"|");
            hasher.update(state.as_deref().unwrap_or("").as_bytes());
        }
    }
    let digest = hasher.finalize();
    let hex: String = digest.iter().take(12).map(|b| format!("{b:02x}")).collect();
    format!("oauth-{hex}")
}

fn bounded(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max
}

/// Parse + validate a callback URL into an OAuthCallbackEvent.
/// Returns None (and logs a warning without the query) for anything that does
/// not match the strict shape.
pub fn parse_callback_url(raw: &str, public_host: Option<&str>) -> Option<OAuthCallbackEvent> {
    let url = Url::parse(raw).ok()?;

    let scheme_ok = if url.scheme() == CUSTOM_SCHEME {
        // io.qzz.ppch.omnispark://auth/callback?...
        url.host_str() == Some("auth") && url.path() == "/callback"
    } else if url.scheme() == "https" {
        // Android App Link: https://<public host>/app/auth/callback?...
        match public_host {
            Some(host) => url.host_str() == Some(host) && url.path() == APP_LINK_PATH,
            None => false,
        }
    } else {
        false
    };
    if !scheme_ok {
        log::warn!("dropping oauth callback with unexpected scheme/host/path");
        return None;
    }

    let mut code: Option<String> = None;
    let mut state: Option<String> = None;
    let mut error: Option<String> = None;
    let mut error_description: Option<String> = None;
    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "code" => code = Some(v.into_owned()),
            "state" => state = Some(v.into_owned()),
            "error" => error = Some(v.into_owned()),
            "error_description" => error_description = Some(v.into_owned()),
            _ => {}
        }
    }

    match (code, error) {
        (Some(code), None) => {
            let state = state?;
            if !bounded(&code, 512) || !bounded(&state, 512) {
                log::warn!("dropping oauth callback with oversized code/state");
                return None;
            }
            Some(OAuthCallbackEvent::success(code, state))
        }
        (None, Some(error)) => {
            if !bounded(&error, 128) {
                log::warn!("dropping oauth callback with oversized error");
                return None;
            }
            if let Some(d) = &error_description {
                if d.len() > 512 {
                    log::warn!("dropping oauth callback with oversized description");
                    return None;
                }
            }
            if let Some(s) = &state {
                if s.is_empty() || s.len() > 512 {
                    log::warn!("dropping oauth callback with invalid state");
                    return None;
                }
            }
            Some(OAuthCallbackEvent::failure(error, error_description, state))
        }
        _ => {
            log::warn!("dropping malformed oauth callback (code/error combination)");
            None
        }
    }
}

/// Validate and enqueue the callback intent. Returns true when accepted.
pub fn handle_callback_url(raw: &str, public_host: Option<&str>) -> bool {
    match parse_callback_url(raw, public_host) {
        Some(event) => {
            let id = oauth_intent_id(&event);
            log::info!("oauth callback accepted ({id})");
            intents::global().push(NativeIntent::OAuthCallback {
                id,
                received_at: intents::now_millis(),
                payload: event,
            });
            true
        }
        None => false,
    }
}

/// Validate the open_oauth_url command target: https, origin == compiled
/// PUBLIC_ORIGIN, exact start path, no userinfo/fragment.
pub fn validate_oauth_start_url(raw: &str) -> Result<(), String> {
    let compiled = option_env!("OMNISPARK_PUBLIC_ORIGIN")
        .ok_or_else(|| "PUBLIC_ORIGIN not configured at build time".to_string())?;
    let url = Url::parse(raw).map_err(|_| "url is not valid".to_string())?;
    if url.scheme() != "https" {
        return Err("url must be https".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("url must not contain userinfo".into());
    }
    if url.fragment().is_some() {
        return Err("url must not contain a fragment".into());
    }
    let origin = url.origin().ascii_serialization();
    if origin != compiled {
        return Err("url origin does not match the configured PUBLIC_ORIGIN".into());
    }
    let path = url.path();
    if path != "/api/auth/oauth/github/start" && path != "/api/auth/oauth/google/start" {
        return Err("url path is not an OAuth start endpoint".into());
    }
    Ok(())
}

/* ======================== Loopback server (macOS) ======================== */

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Mutex;
use std::time::Duration;

pub struct LoopbackServer {
    pub port: u16,
    pub redirect_uri: String,
    shutdown: Option<std::sync::mpsc::Sender<()>>,
    _thread: Option<std::thread::JoinHandle<()>>,
}

static CURRENT: Mutex<Option<LoopbackServer>> = Mutex::new(None);

const MAX_HEAD_BYTES: usize = 8 * 1024;
const READ_TIMEOUT: Duration = Duration::from_secs(5);
const LISTEN_MAX: Duration = Duration::from_secs(600);

fn respond(stream: &mut TcpStream, status: &str, body: &str) {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Security-Policy: default-src 'none'\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body.as_bytes());
    let _ = stream.flush();
}

fn respond_empty(stream: &mut TcpStream, status: &str) {
    let head = format!(
        "HTTP/1.1 {status}\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.flush();
}

/// Handle one accepted connection. Returns true when a valid callback was
/// processed (the listener then closes).
fn handle_connection(mut stream: TcpStream, port: u16, public_host: Option<&str>) -> bool {
    // accepted sockets inherit nonblocking from the listener; switch back so
    // the read timeout applies
    let _ = stream.set_nonblocking(false);
    // 5 s total deadline for reading the head (not per read)
    let deadline = std::time::Instant::now() + READ_TIMEOUT;
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    // read the request head only (≤ 8 KiB)
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
        if buf.len() >= MAX_HEAD_BYTES {
            respond_empty(&mut stream, "431 Request Header Fields Too Large");
            return false;
        }
        let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now()) else {
            return false;
        };
        if remaining.is_zero() {
            return false;
        }
        let _ = stream.set_read_timeout(Some(remaining));
        match stream.read(&mut chunk) {
            Ok(0) => return false,
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(_) => return false,
        }
    }
    let head = String::from_utf8_lossy(&buf);
    let mut lines = head.split("\r\n");
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");
    if method != "GET" {
        respond_empty(&mut stream, "405 Method Not Allowed");
        return false;
    }
    let host_ok = lines
        .filter_map(|l| l.split_once(':'))
        .any(|(k, v)| k.eq_ignore_ascii_case("host") && v.trim() == format!("127.0.0.1:{port}"));
    if !host_ok {
        respond_empty(&mut stream, "400 Bad Request");
        return false;
    }
    let path_part = target.split('?').next().unwrap_or("");
    if path_part != "/auth/callback" {
        respond_empty(&mut stream, "404 Not Found");
        return false;
    }
    let absolute = format!("http://127.0.0.1:{port}{target}");
    // the loopback URL is rewritten to the custom scheme shape so the exact
    // same parser rules apply
    let parsed = Url::parse(&absolute).ok();
    let event = parsed.and_then(|u| {
        let q = u.query().unwrap_or("");
        parse_callback_url(&format!("{CUSTOM_SCHEME}://auth/callback?{q}"), public_host)
    });
    match event {
        Some(event) => {
            let id = oauth_intent_id(&event);
            intents::global().push(NativeIntent::OAuthCallback {
                id,
                received_at: intents::now_millis(),
                payload: event,
            });
            respond(
                &mut stream,
                "200 OK",
                "<!doctype html><meta charset=\"utf-8\"><title>OmniSpark</title><body>登录完成，可返回 OmniSpark</body>",
            );
            true
        }
        None => {
            respond_empty(&mut stream, "400 Bad Request");
            false
        }
    }
}

/// Start (or restart) the loopback listener. A new start closes the previous
/// listener. One thread accepts connections for at most 10 minutes and the
/// listener closes after the first valid callback.
pub fn start_loopback() -> Result<(u16, String), String> {
    // close the previous listener
    {
        let mut guard = CURRENT
            .lock()
            .map_err(|_| "loopback state poisoned".to_string())?;
        if let Some(mut old) = guard.take() {
            if let Some(tx) = old.shutdown.take() {
                let _ = tx.send(());
            }
        }
    }

    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| format!("bind failed: {e}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("nonblocking failed: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("local addr failed: {e}"))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}/auth/callback");

    let (tx, rx) = std::sync::mpsc::channel::<()>();
    let public_host = crate::public_host();
    let thread = std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + LISTEN_MAX;
        loop {
            if rx.try_recv().is_ok() {
                break;
            }
            if std::time::Instant::now() > deadline {
                break;
            }
            match listener.accept() {
                Ok((stream, _)) => {
                    let port = port;
                    let host = public_host.clone();
                    let done = handle_connection(stream, port, host.as_deref());
                    if done {
                        break;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(15));
                }
                Err(_) => break,
            }
        }
    });

    let server = LoopbackServer {
        port,
        redirect_uri: redirect_uri.clone(),
        shutdown: Some(tx),
        _thread: Some(thread),
    };
    let mut guard = CURRENT
        .lock()
        .map_err(|_| "loopback state poisoned".to_string())?;
    *guard = Some(server);
    Ok((port, redirect_uri))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_scheme_success() {
        let ev = parse_callback_url(
            "io.qzz.ppch.omnispark://auth/callback?code=abc123&state=xyz",
            Some("chat.example.com"),
        );
        match ev {
            Some(OAuthCallbackEvent::Success { ok, code, state }) => {
                assert!(ok);
                assert_eq!(code, "abc123");
                assert_eq!(state, "xyz");
            }
            other => panic!("expected success, got {other:?}"),
        }
    }

    #[test]
    fn custom_scheme_error() {
        let ev = parse_callback_url(
            "io.qzz.ppch.omnispark://auth/callback?error=access_denied&error_description=nope&state=s1",
            None,
        );
        match ev {
            Some(OAuthCallbackEvent::Failure {
                ok,
                error,
                error_description,
                state,
            }) => {
                assert!(!ok);
                assert_eq!(error, "access_denied");
                assert_eq!(error_description.as_deref(), Some("nope"));
                assert_eq!(state.as_deref(), Some("s1"));
            }
            other => panic!("expected failure, got {other:?}"),
        }
    }

    #[test]
    fn rejects_wrong_host_path_scheme() {
        assert!(
            parse_callback_url("io.qzz.ppch.omnispark://evil/callback?code=a&state=b", None)
                .is_none()
        );
        assert!(
            parse_callback_url("io.qzz.ppch.omnispark://auth/other?code=a&state=b", None).is_none()
        );
        assert!(parse_callback_url(
            "https://evil.example.com/app/auth/callback?code=a&state=b",
            Some("chat.example.com")
        )
        .is_none());
        assert!(parse_callback_url("http://auth/callback?code=a&state=b", None).is_none());
    }

    #[test]
    fn app_link_requires_matching_public_host() {
        assert!(parse_callback_url(
            "https://chat.example.com/app/auth/callback?code=c&state=d",
            Some("chat.example.com")
        )
        .is_some());
        assert!(parse_callback_url(
            "https://chat.example.com/app/auth/callback?code=c&state=d",
            Some("other.example.com")
        )
        .is_none());
        assert!(parse_callback_url(
            "https://chat.example.com/app/auth/callback?code=c&state=d",
            None
        )
        .is_none());
    }

    #[test]
    fn rejects_bad_combinations_and_sizes() {
        assert!(parse_callback_url("io.qzz.ppch.omnispark://auth/callback?code=a", None).is_none());
        assert!(parse_callback_url(
            "io.qzz.ppch.omnispark://auth/callback?code=a&state=b&error=e",
            None
        )
        .is_none());
        assert!(parse_callback_url("io.qzz.ppch.omnispark://auth/callback?error=", None).is_none());
        let long = "x".repeat(513);
        assert!(parse_callback_url(
            &format!("io.qzz.ppch.omnispark://auth/callback?code={long}&state=b"),
            None
        )
        .is_none());
        let long_err = "e".repeat(129);
        assert!(parse_callback_url(
            &format!("io.qzz.ppch.omnispark://auth/callback?error={long_err}"),
            None
        )
        .is_none());
    }

    #[test]
    fn deterministic_ids_collapse_duplicates() {
        let a = parse_callback_url(
            "io.qzz.ppch.omnispark://auth/callback?code=same&state=st",
            None,
        )
        .unwrap();
        let b = parse_callback_url(
            "io.qzz.ppch.omnispark://auth/callback?code=same&state=st",
            None,
        )
        .unwrap();
        let c = parse_callback_url(
            "io.qzz.ppch.omnispark://auth/callback?code=diff&state=st",
            None,
        )
        .unwrap();
        assert_eq!(oauth_intent_id(&a), oauth_intent_id(&b));
        assert_ne!(oauth_intent_id(&a), oauth_intent_id(&c));
        assert!(oauth_intent_id(&a).starts_with("oauth-"));
        assert_eq!(oauth_intent_id(&a).len(), "oauth-".len() + 24);
    }

    #[test]
    fn oauth_start_url_validation() {
        // without a compiled PUBLIC_ORIGIN the validation always fails
        if option_env!("OMNISPARK_PUBLIC_ORIGIN").is_none() {
            assert!(validate_oauth_start_url(
                "https://chat.example.com/api/auth/oauth/github/start?x=1"
            )
            .is_err());
        }
    }

    /// loopback tests share the global listener singleton — serialize them
    static LOOPBACK_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn loopback_rejects_callback_suffix_path() {
        let _serial = LOOPBACK_TEST_LOCK.lock().unwrap();
        let _ = crate::intents::global().drain();
        let (port, _) = start_loopback().expect("loopback starts");
        let resp = ureq_get(&format!(
            "http://127.0.0.1:{port}/auth/callbackXYZ?code=abc&state=def"
        ));
        assert_eq!(resp.0, 404, "suffix path must not be treated as a callback");
        std::thread::sleep(Duration::from_millis(30));
        assert!(
            !crate::intents::global()
                .drain()
                .iter()
                .any(|i| matches!(i, NativeIntent::OAuthCallback { .. })),
            "no oauth intent from a rejected path"
        );
    }

    #[test]
    fn loopback_connection_deadline_is_total() {
        let _serial = LOOPBACK_TEST_LOCK.lock().unwrap();
        // trickle one byte every 2 s: per-read timeouts never fire, so only
        // the 5 s total deadline can end the connection
        let (port, _) = start_loopback().expect("loopback starts");
        let start = std::time::Instant::now();
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let mut closed_at = None;
        for _ in 0..8 {
            if std::io::Write::write_all(&mut s, b"G").is_err() {
                closed_at = Some(start.elapsed());
                break;
            }
            std::thread::sleep(Duration::from_secs(1));
            let mut buf = [0u8; 16];
            // a nonblocking-ish probe: once the server closed, reads return 0
            if std::io::Read::read(&mut s, &mut buf)
                .map(|n| n == 0)
                .unwrap_or(true)
            {
                closed_at = Some(start.elapsed());
                break;
            }
        }
        let elapsed = closed_at.expect("server must close the trickling connection");
        assert!(
            elapsed < Duration::from_secs(9),
            "total deadline did not apply ({elapsed:?})"
        );
    }

    #[test]
    fn loopback_end_to_end_real_sockets() {
        let _serial = LOOPBACK_TEST_LOCK.lock().unwrap();
        // use a fresh queue guard: drain anything buffered from other tests first
        let _ = crate::intents::global().drain();
        let (port, redirect) = start_loopback().expect("loopback starts");
        assert!(redirect.ends_with("/auth/callback"));
        assert!(redirect.contains(&port.to_string()));

        // valid callback → 200 and enqueued intent
        let url = format!("http://127.0.0.1:{port}/auth/callback?code=loopcode&state=loopstate");
        let resp = ureq_get(&url);
        assert_eq!(resp.0, 200, "body: {}", resp.1);
        assert!(resp.1.contains("OmniSpark"));
        // wait briefly for the enqueue
        std::thread::sleep(Duration::from_millis(50));
        let drained = crate::intents::global().drain();
        assert!(
            drained
                .iter()
                .any(|i| matches!(i, NativeIntent::OAuthCallback { .. })),
            "oauth intent was enqueued"
        );

        // second server instance: 404 for unknown path, 405 for POST
        let (port2, _) = start_loopback().expect("restarts");
        let bad = ureq_get(&format!("http://127.0.0.1:{port2}/nope"));
        assert_eq!(bad.0, 404);
        let post = ureq_post(&format!(
            "http://127.0.0.1:{port2}/auth/callback?code=a&state=b"
        ));
        assert_eq!(post.0, 405);
    }

    /// minimal HTTP/1.1 client over a raw socket — no extra dev-dependencies
    fn ureq_get(url: &str) -> (u16, String) {
        raw_request(url, "GET")
    }
    fn ureq_post(url: &str) -> (u16, String) {
        raw_request(url, "POST")
    }
    fn raw_request(url: &str, method: &str) -> (u16, String) {
        let u = Url::parse(url).unwrap();
        let host = u.host_str().unwrap();
        let port = u.port().unwrap_or(80);
        let mut stream = TcpStream::connect((host, port)).unwrap();
        let path = if u.query().is_some() {
            format!("{}?{}", u.path(), u.query().unwrap())
        } else {
            u.path().to_string()
        };
        let req = format!(
            "{method} {path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).unwrap();
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).unwrap();
        let text = String::from_utf8_lossy(&buf).to_string();
        let status: u16 = text
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let body = text.split("\r\n\r\n").nth(1).unwrap_or("").to_string();
        (status, body)
    }
}
