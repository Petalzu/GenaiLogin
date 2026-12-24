use anyhow::Context;
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine;
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Instant;
use tokio::net::TcpListener;
use tokio::sync::{Mutex, OwnedSemaphorePermit, Semaphore};
use tower_http::trace::TraceLayer;
use tracing::{info, warn};

use crate::auth::AuthManager;
use crate::config::GatewayConfig;
use crate::stats::{request_model, StatsStore, UsageParser};
use crate::{COMPATIBILITY_KEY, DEFAULT_PORT};

const MAX_REQUEST_BODY: usize = 20 * 1024 * 1024;

#[derive(Clone)]
pub struct GatewayState {
    pub config: GatewayConfig,
    pub client: reqwest::Client,
    pub auth: Arc<AuthManager>,
    pub admission: Arc<Admission>,
    pub stats: Arc<StatsStore>,
    pub started_at: Instant,
}

pub struct Admission {
    active: Arc<Semaphore>,
    queued: Mutex<usize>,
    max_queued: usize,
    queue_timeout: std::time::Duration,
}

impl Admission {
    pub fn new(config: &GatewayConfig) -> Self {
        Self {
            active: Arc::new(Semaphore::new(config.max_concurrent_requests)),
            queued: Mutex::new(0),
            max_queued: config.max_queued_requests,
            queue_timeout: std::time::Duration::from_secs(config.queue_timeout_seconds),
        }
    }

    pub async fn acquire(&self) -> Result<OwnedSemaphorePermit, Response> {
        let mut queued = self.queued.lock().await;
        if self.active.available_permits() == 0 {
            if *queued >= self.max_queued {
                return Err(error_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "bridge admission queue is full",
                ));
            }
            *queued += 1;
            drop(queued);
            let result =
                tokio::time::timeout(self.queue_timeout, self.active.clone().acquire_owned()).await;
            let mut queued = self.queued.lock().await;
            *queued = queued.saturating_sub(1);
            drop(queued);
            return match result {
                Ok(Ok(permit)) => Ok(permit),
                Ok(Err(_)) => Err(error_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "bridge admission is closed",
                )),
                Err(_) => Err(error_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "bridge admission queue timed out",
                )),
            };
        }
        drop(queued);
        self.active.clone().acquire_owned().await.map_err(|_| {
            error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "bridge admission is closed",
            )
        })
    }
}

pub async fn serve(
    config: GatewayConfig,
    auth: Arc<AuthManager>,
    stats: Arc<StatsStore>,
) -> anyhow::Result<()> {
    config.validate()?;
    let mut client_builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(10))
        .user_agent(concat!("genai-login-gateway/", env!("CARGO_PKG_VERSION")));
    if config.idle_timeout_seconds > 0 {
        client_builder =
            client_builder.timeout(std::time::Duration::from_secs(config.idle_timeout_seconds));
    }
    let client = client_builder.build()?;
    let state = GatewayState {
        config: config.clone(),
        client,
        auth,
        admission: Arc::new(Admission::new(&config)),
        stats,
        started_at: Instant::now(),
    };
    let app = router(state);
    let listener = TcpListener::bind(("127.0.0.1", config.port)).await?;
    info!(
        port = config.port,
        "GENAI Rust gateway listening on loopback"
    );
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

pub fn router(state: GatewayState) -> Router {
    Router::new()
        .route("/v1/models", get(models))
        .route("/v1/chat/completions", post(chat_completions))
        .route("/v1/images/generations", post(image_generations))
        .route("/internal/status", get(status))
        .route("/internal/connect", post(connect))
        .route("/internal/disconnect", post(disconnect))
        .route("/internal/clear", post(clear))
        .layer(axum::extract::DefaultBodyLimit::max(MAX_REQUEST_BODY))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn models(State(state): State<GatewayState>, request: Request) -> Response {
    if let Err(response) = authorize(&request, &state.config) {
        return response;
    }
    let data = local_models();
    Json(json!({ "object": "list", "data": data })).into_response()
}

async fn chat_completions(State(state): State<GatewayState>, request: Request) -> Response {
    forward_json_or_stream(state, request, "/api/v1/chat/completions").await
}

async fn image_generations(State(state): State<GatewayState>, request: Request) -> Response {
    if let Err(response) = authorize(&request, &state.config) {
        return response;
    }
    if let Err(error) = state.auth.ensure_connected().await {
        let message = error.to_string();
        let status = if message.contains("no saved credentials") {
            StatusCode::UNAUTHORIZED
        } else {
            StatusCode::SERVICE_UNAVAILABLE
        };
        return error_response(status, &message);
    }
    let permit = match state.admission.acquire().await {
        Ok(permit) => permit,
        Err(response) => return response,
    };
    let (parts, body) = request.into_parts();
    let bytes = match axum::body::to_bytes(body, MAX_REQUEST_BODY).await {
        Ok(bytes) => bytes,
        Err(error) => {
            return error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                &format!("request body unavailable: {error}"),
            )
        }
    };
    let model = request_model(&bytes);
    state.stats.begin(model.as_deref()).await;
    let url = format!(
        "{}/api/v1/images/generations",
        state.config.upstream_origin.trim_end_matches('/')
    );
    let mut upstream = state.client.post(url).body(bytes);
    upstream = copy_request_headers(upstream, &parts.headers);
    if let Ok(Some(cookie)) = state.auth.cookie_header() {
        upstream = upstream.header(reqwest::header::COOKIE, cookie);
    }
    let response = match upstream.send().await {
        Ok(response) => response,
        Err(error) => {
            state.stats.finish(model.as_deref(), None).await;
            drop(permit);
            return error_response(
                StatusCode::BAD_GATEWAY,
                &format!("GENAI upstream request failed: {error}"),
            );
        }
    };
    if response.status() == StatusCode::UNAUTHORIZED {
        state.auth.standby().await;
    }
    if !response.status().is_success() {
        state.stats.finish(model.as_deref(), None).await;
        return response_from_upstream(response, permit);
    }
    let platform_body = match response.bytes().await {
        Ok(body) => body,
        Err(error) => {
            state.stats.finish(model.as_deref(), None).await;
            drop(permit);
            return error_response(
                StatusCode::BAD_GATEWAY,
                &format!("GENAI image response failed: {error}"),
            );
        }
    };
    let payload: Value = match serde_json::from_slice(&platform_body) {
        Ok(payload) => payload,
        Err(error) => {
            state.stats.finish(model.as_deref(), None).await;
            drop(permit);
            return error_response(
                StatusCode::BAD_GATEWAY,
                &format!("GENAI image response was not JSON: {error}"),
            );
        }
    };
    let data = match convert_image_payload(&state, &payload).await {
        Ok(data) if !data.is_empty() => data,
        Ok(_) => {
            state.stats.finish(model.as_deref(), None).await;
            drop(permit);
            return error_response(
                StatusCode::BAD_GATEWAY,
                "image generation did not return a downloadable image",
            );
        }
        Err(error) => {
            state.stats.finish(model.as_deref(), None).await;
            drop(permit);
            return error_response(StatusCode::BAD_GATEWAY, &error.to_string());
        }
    };
    state.stats.finish(model.as_deref(), None).await;
    drop(permit);
    Json(json!({ "created": chrono_like_now(), "data": data })).into_response()
}

async fn forward_json_or_stream(state: GatewayState, request: Request, path: &str) -> Response {
    if let Err(response) = authorize(&request, &state.config) {
        return response;
    }
    if let Err(error) = state.auth.ensure_connected().await {
        let message = error.to_string();
        let status = if message.contains("no saved credentials") {
            StatusCode::UNAUTHORIZED
        } else {
            StatusCode::SERVICE_UNAVAILABLE
        };
        return error_response(status, &message);
    }
    let permit = match state.admission.acquire().await {
        Ok(permit) => permit,
        Err(response) => return response,
    };
    let (parts, body) = request.into_parts();
    let bytes = match axum::body::to_bytes(body, MAX_REQUEST_BODY).await {
        Ok(bytes) => bytes,
        Err(error) => {
            return error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                &format!("request body unavailable: {error}"),
            )
        }
    };
    let model = request_model(&bytes);
    state.stats.begin(model.as_deref()).await;
    let url = format!(
        "{}{}",
        state.config.upstream_origin.trim_end_matches('/'),
        path
    );
    let mut upstream = state.client.post(url).body(bytes.clone());
    upstream = copy_request_headers(upstream, &parts.headers);
    if let Ok(Some(cookie)) = state.auth.cookie_header() {
        upstream = upstream.header(reqwest::header::COOKIE, cookie);
    }
    let response = match upstream.send().await {
        Ok(response) => response,
        Err(error) => {
            state.stats.finish(model.as_deref(), None).await;
            drop(permit);
            warn!(error = %error, "upstream request failed");
            return error_response(
                StatusCode::BAD_GATEWAY,
                &format!("GENAI upstream request failed: {error}"),
            );
        }
    };
    let status = response.status();
    if status == StatusCode::UNAUTHORIZED {
        state.auth.standby().await;
    }
    let mut builder = Response::builder().status(status);
    builder = copy_response_headers(builder, response.headers());
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let mut upstream_stream = response.bytes_stream();
    let stats = state.stats.clone();
    let stream = async_stream::stream! {
        let mut parser = UsageParser::new(&content_type);
        while let Some(result) = upstream_stream.next().await {
            let chunk = match result {
                Ok(chunk) => chunk,
                Err(error) => {
                    stats.finish(model.as_deref(), parser.finish()).await;
                    yield Err::<bytes::Bytes, std::io::Error>(std::io::Error::new(
                        std::io::ErrorKind::Other,
                        error,
                    ));
                    return;
                }
            };
            parser.consume(&chunk);
            let _keep_admission_permit = &permit;
            yield Ok::<bytes::Bytes, std::io::Error>(chunk);
        }
        stats.finish(model.as_deref(), parser.finish()).await;
    };
    let body = Body::from_stream(stream);
    builder.body(body).unwrap_or_else(|error| {
        error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("build upstream response: {error}"),
        )
    })
}

async fn status(State(state): State<GatewayState>, request: Request) -> Response {
    if let Err(response) = authorize(&request, &state.config) {
        return response;
    }
    state.auth.refresh_presence().await;
    let auth = state.auth.snapshot().await;
    Json(json!({
        "service": "genai-login",
        "version": env!("CARGO_PKG_VERSION"),
        "listening": true,
        "port": state.config.port,
        "connection": auth.state,
        "auth": auth,
        "autostart": crate::autostart::is_enabled().unwrap_or(false),
        "uptimeSeconds": state.started_at.elapsed().as_secs(),
        "compatibilityKey": COMPATIBILITY_KEY,
        "usage": state.stats.snapshot().await,
    }))
    .into_response()
}

async fn connect(State(state): State<GatewayState>, request: Request) -> Response {
    if let Err(response) = authorize(&request, &state.config) {
        return response;
    }
    match state.auth.connect(false).await {
        Ok(snapshot) => Json(snapshot).into_response(),
        Err(error) => error_response(StatusCode::SERVICE_UNAVAILABLE, &error.to_string()),
    }
}

async fn disconnect(State(state): State<GatewayState>, request: Request) -> Response {
    if let Err(response) = authorize(&request, &state.config) {
        return response;
    }
    state.auth.standby().await;
    Json(json!({ "state": "standby", "message": "gateway returned to standby" })).into_response()
}

async fn clear(State(state): State<GatewayState>, request: Request) -> Response {
    if let Err(response) = authorize(&request, &state.config) {
        return response;
    }
    match state.auth.delete_all() {
        Ok(()) => {
            state.auth.standby().await;
            Json(json!({ "state": "standby", "cleared": true })).into_response()
        }
        Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, &error.to_string()),
    }
}

fn authorize(request: &Request, config: &GatewayConfig) -> Result<(), Response> {
    let host = request
        .headers()
        .get("host")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    let expected = format!("127.0.0.1:{}", config.port);
    if host != expected {
        return Err(error_response(StatusCode::FORBIDDEN, "host mismatch"));
    }
    if request.headers().contains_key("origin") {
        return Err(error_response(
            StatusCode::FORBIDDEN,
            "browser origins are not accepted",
        ));
    }
    if let Some(fetch_site) = request
        .headers()
        .get("sec-fetch-site")
        .and_then(|value| value.to_str().ok())
    {
        if fetch_site != "none" {
            return Err(error_response(
                StatusCode::FORBIDDEN,
                "fetch metadata rejected",
            ));
        }
    }
    let authorization = request
        .headers()
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if authorization != format!("Bearer {COMPATIBILITY_KEY}") {
        return Err(error_response(
            StatusCode::UNAUTHORIZED,
            "authorization mismatch",
        ));
    }
    Ok(())
}

fn copy_request_headers(
    mut builder: reqwest::RequestBuilder,
    headers: &HeaderMap,
) -> reqwest::RequestBuilder {
    for (name, value) in headers {
        if matches!(
            name.as_str(),
            "host" | "content-length" | "connection" | "authorization" | "cookie"
        ) {
            continue;
        }
        builder = builder.header(name, value);
    }
    builder
}

fn copy_response_headers(
    mut builder: http::response::Builder,
    headers: &HeaderMap,
) -> http::response::Builder {
    for (name, value) in headers {
        if matches!(
            name.as_str(),
            "connection"
                | "keep-alive"
                | "set-cookie"
                | "set-cookie2"
                | "location"
                | "proxy-authenticate"
                | "proxy-authorization"
                | "te"
                | "trailer"
                | "transfer-encoding"
                | "upgrade"
        ) {
            continue;
        }
        builder = builder.header(name, value);
    }
    builder
}

fn response_from_upstream(
    response: reqwest::Response,
    permit: tokio::sync::OwnedSemaphorePermit,
) -> Response {
    let status = response.status();
    let mut builder = Response::builder().status(status);
    builder = copy_response_headers(builder, response.headers());
    let stream = response.bytes_stream().map(move |result| {
        let _keep_admission_permit = &permit;
        result.map_err(|error| std::io::Error::new(std::io::ErrorKind::Other, error))
    });
    builder
        .body(Body::from_stream(stream))
        .unwrap_or_else(|error| {
            error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                &format!("build upstream response: {error}"),
            )
        })
}

async fn convert_image_payload(
    state: &GatewayState,
    payload: &Value,
) -> anyhow::Result<Vec<Value>> {
    let entries = payload
        .as_array()
        .or_else(|| payload.get("data").and_then(Value::as_array))
        .context("image response has no data array")?;
    anyhow::ensure!(entries.len() <= 6, "too many generated images");
    let mut remaining = 20 * 1024 * 1024usize;
    let mut output = Vec::with_capacity(entries.len());
    for entry in entries {
        if let Some(encoded) = entry.get("b64_json").and_then(Value::as_str) {
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .context("invalid base64 image data")?;
            anyhow::ensure!(
                decoded.len() <= remaining,
                "generated image data exceeds 20 MiB"
            );
            remaining -= decoded.len();
            output.push(json!({ "b64_json": encoded }));
            continue;
        }
        let raw_url = entry
            .get("url")
            .and_then(Value::as_str)
            .context("image response has no file URL")?;
        let target = validate_image_url(&state.config.upstream_origin, raw_url)?;
        let mut request = state.client.get(target).header("accept", "*/*");
        if let Ok(Some(cookie)) = state.auth.cookie_header() {
            request = request.header(reqwest::header::COOKIE, cookie);
        }
        let response = request.send().await.context("download generated image")?;
        anyhow::ensure!(
            response.status().is_success(),
            "image download returned HTTP {}",
            response.status()
        );
        let bytes = response.bytes().await.context("read generated image")?;
        anyhow::ensure!(
            bytes.len() <= remaining,
            "generated image data exceeds 20 MiB"
        );
        remaining -= bytes.len();
        output.push(json!({ "b64_json": base64::engine::general_purpose::STANDARD.encode(bytes) }));
    }
    Ok(output)
}

fn validate_image_url(origin: &str, raw_url: &str) -> anyhow::Result<url::Url> {
    let target = url::Url::parse(raw_url)
        .or_else(|_| url::Url::parse(&format!("{}{}", origin.trim_end_matches('/'), raw_url)))?;
    let base = url::Url::parse(origin)?;
    anyhow::ensure!(
        target.origin() == base.origin(),
        "untrusted image file reference"
    );
    anyhow::ensure!(
        target.path().starts_with("/api/v1/files/") && target.path().ends_with("/content"),
        "untrusted image file reference"
    );
    anyhow::ensure!(
        target.username().is_empty() && target.password().is_none(),
        "untrusted image file reference"
    );
    Ok(target)
}

fn chrono_like_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or_default()
}

fn local_models() -> Vec<Value> {
    let source = include_str!("../models.json");
    let parsed: Value = serde_json::from_str(source).unwrap_or_else(|_| json!({ "models": [] }));
    parsed
        .get("models")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|model| {
            let id = model.get("id")?.as_str()?;
            Some(json!({ "id": id, "object": "model", "owned_by": "genai" }))
        })
        .collect()
}

fn error_response(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "error": { "message": message, "type": "gateway_error", "code": status.as_u16() } }))).into_response()
}

async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c().await.ok();
    };
    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .ok()
            .and_then(|mut signal| signal.recv())
            .await;
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = terminate => {} }
}

#[allow(dead_code)]
fn _default_port_is_current() -> bool {
    DEFAULT_PORT == 58_379
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_access_requires_all_guards() {
        let config = GatewayConfig {
            port: 49177,
            ..Default::default()
        };
        let host = format!("127.0.0.1:{}", config.port);
        let mut req = Request::builder()
            .uri("/v1/models")
            .header("host", host)
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            authorize(&req, &config).unwrap_err().status(),
            StatusCode::UNAUTHORIZED
        );
        req.headers_mut().insert(
            "authorization",
            format!("Bearer {COMPATIBILITY_KEY}").parse().unwrap(),
        );
        assert!(authorize(&req, &config).is_ok());
        for (key, value) in [
            ("origin", "https://example.invalid"),
            ("sec-fetch-site", "cross-site"),
            ("host", "invalid"),
        ] {
            req.headers_mut().insert(key, value.parse().unwrap());
            assert_eq!(
                authorize(&req, &config).unwrap_err().status(),
                StatusCode::FORBIDDEN
            );
            req.headers_mut().remove(key);
        }
    }

    #[test]
    fn response_filters_cookies_and_redirects_but_keeps_stream_type() {
        let mut headers = HeaderMap::new();
        headers.insert("set-cookie", "fixture=mock".parse().unwrap());
        headers.insert("location", "/auth".parse().unwrap());
        headers.insert("content-type", "text/event-stream".parse().unwrap());
        let response = copy_response_headers(Response::builder(), &headers)
            .body(Body::empty())
            .unwrap();
        assert!(!response.headers().contains_key("set-cookie"));
        assert!(!response.headers().contains_key("location"));
        assert_eq!(response.headers()["content-type"], "text/event-stream");
    }

    #[test]
    fn catalog_is_nonempty_and_unique() {
        let entries = local_models();
        let ids: std::collections::HashSet<_> =
            entries.iter().map(|m| m["id"].as_str().unwrap()).collect();
        assert!(!ids.is_empty() && !ids.contains(""));
        assert_eq!(entries.len(), ids.len());
    }
}
