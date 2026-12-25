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
use tracing::info;

use crate::auth::AuthManager;
use crate::config::{ConfigStore, GatewayConfig};
use crate::stats::{reported_usage, request_details, RequestRecord, StatsStore, UsageParser};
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
    auto_connect: bool,
) -> anyhow::Result<()> {
    config.validate()?;
    auth.set_idle_minutes(config.idle_minutes).await;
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
    let auth = state.auth.clone();
    let app = router(state);
    let listener = TcpListener::bind(("127.0.0.1", config.port)).await?;
    let monitor = auth.clone();
    let timer = tokio::spawn(async move { monitor.idle_monitor().await });
    if auto_connect {
        tokio::spawn(async move { auth.startup_connect().await });
    }
    info!(
        port = config.port,
        "GENAI Rust gateway listening on loopback"
    );
    let result = axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await;
    timer.abort();
    result?;
    Ok(())
}

pub fn router(state: GatewayState) -> Router {
    Router::new()
        .route("/v1/models", get(models))
        .route("/v1/chat/completions", post(chat_completions))
        .route("/v1/images/generations", post(image_generations))
        .route("/internal/status", get(status))
        .route("/internal/reload-idle", post(reload_idle))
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

// The guard follows an authorized generation request through admission,
// authentication and the response body, including cancellation before first poll.
struct RequestMetrics {
    stats: Arc<StatsStore>,
    started: Instant,
    record: RequestRecord,
    parser: Option<UsageParser>,
}

impl RequestMetrics {
    fn new(stats: Arc<StatsStore>, endpoint: &'static str) -> Self {
        Self {
            stats,
            started: Instant::now(),
            record: RequestRecord {
                model: None,
                endpoint,
                status: 499,
                duration_ms: 0,
                first_byte_ms: None,
                stream: false,
                usage: None,
            },
            parser: None,
        }
    }

    fn first_byte(&mut self) {
        self.record
            .first_byte_ms
            .get_or_insert_with(|| self.started.elapsed().as_millis() as u64);
    }

    fn set_status(&mut self, status: StatusCode) {
        self.record.status = status.as_u16();
    }
}

impl Drop for RequestMetrics {
    fn drop(&mut self) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let mut record = RequestRecord {
            model: self.record.model.take(),
            endpoint: self.record.endpoint,
            status: self.record.status,
            duration_ms: self.started.elapsed().as_millis() as u64,
            first_byte_ms: self.record.first_byte_ms,
            stream: self.record.stream,
            usage: self.record.usage.take(),
        };
        if let Some(parser) = self.parser.take() {
            if parser.failed() && (record.status < 400 || record.status == 499) {
                record.status = StatusCode::BAD_GATEWAY.as_u16();
            }
            record.usage = parser.finish();
        }
        let stats = self.stats.clone();
        runtime.spawn(async move {
            stats.record(record).await;
        });
    }
}

async fn chat_completions(State(state): State<GatewayState>, request: Request) -> Response {
    forward_generation(state, request, "chat", "/api/v1/chat/completions").await
}

async fn image_generations(State(state): State<GatewayState>, request: Request) -> Response {
    forward_generation(state, request, "image", "/api/v1/images/generations").await
}

async fn forward_generation(
    state: GatewayState,
    request: Request,
    endpoint: &'static str,
    path: &str,
) -> Response {
    if let Err(response) = authorize(&request, &state.config) {
        return response;
    }
    let activity = state.auth.request_guard();
    let mut metrics = RequestMetrics::new(state.stats.clone(), endpoint);
    if let Err(error) = state.auth.ensure_connected().await {
        let message = error.to_string();
        let status = if message.contains("no saved credentials") {
            StatusCode::UNAUTHORIZED
        } else {
            StatusCode::SERVICE_UNAVAILABLE
        };
        metrics.record.status = status.as_u16();
        return error_response(status, &message);
    }
    let permit = match state.admission.acquire().await {
        Ok(permit) => permit,
        Err(response) => {
            metrics.record.status = response.status().as_u16();
            return response;
        }
    };
    let (parts, body) = request.into_parts();
    let bytes = match axum::body::to_bytes(body, MAX_REQUEST_BODY).await {
        Ok(bytes) => bytes,
        Err(error) => {
            metrics.record.status = StatusCode::PAYLOAD_TOO_LARGE.as_u16();
            return error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                &format!("request body unavailable: {error}"),
            );
        }
    };
    (metrics.record.model, metrics.record.stream) = request_details(&bytes);
    let url = format!(
        "{}{path}",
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
            metrics.record.status = StatusCode::BAD_GATEWAY.as_u16();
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
    if endpoint == "chat" || !response.status().is_success() {
        return response_from_upstream(response, permit, activity, metrics);
    }
    metrics.record.stream = false;
    let mut response = response;
    let mut platform_body = bytes::BytesMut::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if !chunk.is_empty() {
                    metrics.first_byte();
                    platform_body.extend_from_slice(&chunk);
                }
            }
            Ok(None) => break,
            Err(error) => {
                metrics.set_status(StatusCode::BAD_GATEWAY);
                return error_response(
                    StatusCode::BAD_GATEWAY,
                    &format!("GENAI image response failed: {error}"),
                );
            }
        }
    }
    let payload: Value = match serde_json::from_slice(&platform_body) {
        Ok(payload) => payload,
        Err(error) => {
            metrics.record.status = StatusCode::BAD_GATEWAY.as_u16();
            drop(permit);
            return error_response(
                StatusCode::BAD_GATEWAY,
                &format!("GENAI image response was not JSON: {error}"),
            );
        }
    };
    drop(platform_body);
    metrics.record.usage = reported_usage(&payload);
    let data = match convert_image_payload(&state, payload).await {
        Ok(data) if !data.is_empty() => data,
        Ok(_) => {
            metrics.record.status = StatusCode::BAD_GATEWAY.as_u16();
            drop(permit);
            return error_response(
                StatusCode::BAD_GATEWAY,
                "image generation did not return a downloadable image",
            );
        }
        Err(error) => {
            metrics.record.status = StatusCode::BAD_GATEWAY.as_u16();
            drop(permit);
            return error_response(StatusCode::BAD_GATEWAY, &error.to_string());
        }
    };
    metrics.record.status = StatusCode::OK.as_u16();
    drop(permit);
    Json(ImageResult {
        created: chrono_like_now(),
        data,
    })
    .into_response()
}

fn response_from_upstream(
    response: reqwest::Response,
    permit: OwnedSemaphorePermit,
    activity: crate::auth::RequestGuard,
    mut metrics: RequestMetrics,
) -> Response {
    let status = response.status();
    if !status.is_success() || response.content_length() == Some(0) {
        metrics.record.status = status.as_u16();
    }
    let mut remaining = response.content_length();
    let mut builder = Response::builder().status(status);
    builder = copy_response_headers(builder, response.headers());
    let parser = UsageParser::new(
        response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default(),
    );
    metrics.record.stream = parser.is_stream();
    metrics.parser = Some(parser);
    let mut upstream_stream = response.bytes_stream();
    let stream = async_stream::stream! {
        let _activity = activity;

        while let Some(result) = upstream_stream.next().await {
            let chunk = match result {
                Ok(chunk) => chunk,
                Err(error) => {
                    if status.is_success() { metrics.set_status(StatusCode::BAD_GATEWAY); }
                    yield Err::<bytes::Bytes, std::io::Error>(std::io::Error::new(
                        std::io::ErrorKind::Other,
                        error,
                    ));
                    return;
                }
            };
            if !chunk.is_empty() { metrics.first_byte(); }
            if let Some(left) = &mut remaining {
                *left = left.saturating_sub(chunk.len() as u64);
            }
            if let Some(parser) = metrics.parser.as_mut() {
                parser.consume(&chunk);
                // A client may stop polling at [DONE] or the last declared byte.
                if parser.done() || remaining == Some(0) {
                    metrics.record.status = status.as_u16();
                }
            }
            let _keep_admission_permit = &permit;
            yield Ok::<bytes::Bytes, std::io::Error>(chunk);
        }
        metrics.set_status(status);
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
    let mut result = json!({
        "service": "genai-login",
        "pid": std::process::id(),
        "version": env!("CARGO_PKG_VERSION"),
        "listening": true,
        "port": state.config.port,
        "connection": auth.state,
        "auth": auth,
        "autostart": crate::autostart::is_enabled().unwrap_or(false),
        "idleMinutes": state.auth.idle_minutes(),
        "uptimeSeconds": state.started_at.elapsed().as_secs(),
        "compatibilityKey": COMPATIBILITY_KEY,
    });
    // Default to the full response for existing clients.
    if request.uri().query() != Some("usage=0") {
        result["usage"] = json!(state.stats.snapshot().await);
    }
    Json(result).into_response()
}

async fn reload_idle(State(state): State<GatewayState>, request: Request) -> Response {
    if let Err(response) = authorize(&request, &state.config) {
        return response;
    }
    let store = ConfigStore {
        paths: state.auth.paths().clone(),
    };
    let Ok(Ok(config)) = tokio::task::spawn_blocking(move || store.load()).await else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "cannot load idle setting",
        );
    };
    state.auth.set_idle_minutes(config.idle_minutes).await;
    Json(json!({ "idleMinutes": config.idle_minutes })).into_response()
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

#[derive(serde::Serialize)]
struct ImageResult {
    created: u64,
    data: Vec<ImageData>,
}

#[derive(serde::Serialize)]
struct ImageData {
    b64_json: String,
}

async fn convert_image_payload(
    state: &GatewayState,
    mut payload: Value,
) -> anyhow::Result<Vec<ImageData>> {
    let entries = match &mut payload {
        Value::Array(entries) => entries,
        other => other
            .get_mut("data")
            .and_then(Value::as_array_mut)
            .context("image response has no data array")?,
    };
    anyhow::ensure!(entries.len() <= 6, "too many generated images");
    let mut remaining = 20 * 1024 * 1024usize;
    let mut output = Vec::with_capacity(entries.len());
    for entry in entries {
        if let Some(Value::String(encoded)) = entry.get_mut("b64_json") {
            anyhow::ensure!(
                encoded.len() <= remaining.div_ceil(3) * 4,
                "generated image data exceeds 20 MiB"
            );
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(encoded.as_bytes())
                .context("invalid base64 image data")?;
            anyhow::ensure!(
                decoded.len() <= remaining,
                "generated image data exceeds 20 MiB"
            );
            remaining -= decoded.len();
            output.push(ImageData {
                b64_json: std::mem::take(encoded),
            });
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
        let mut response = request.send().await.context("download generated image")?;
        anyhow::ensure!(
            response.status().is_success(),
            "image download returned HTTP {}",
            response.status()
        );
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.context("read generated image")? {
            anyhow::ensure!(
                chunk.len() <= remaining,
                "generated image data exceeds 20 MiB"
            );
            remaining -= chunk.len();
            bytes.extend_from_slice(&chunk);
        }
        output.push(ImageData {
            b64_json: base64::engine::general_purpose::STANDARD.encode(bytes),
        });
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
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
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

    #[cfg(windows)]
    #[tokio::test]
    async fn reload_idle_checks_access_and_only_applies_valid_disk_settings() {
        let dir = std::env::temp_dir().join(format!("idle-test-{}", uuid::Uuid::new_v4()));
        let store = ConfigStore {
            paths: crate::config::AppPaths {
                config_file: dir.join("config.json"),
                history_dir: dir.join("history"),
                data_dir: dir.clone(),
            },
        };
        let config = GatewayConfig::default();
        let client = reqwest::Client::new();
        let auth = Arc::new(
            AuthManager::new(
                client.clone(),
                store.paths.clone(),
                config.upstream_origin.clone(),
            )
            .unwrap(),
        );
        let state = GatewayState {
            admission: Arc::new(Admission::new(&config)),
            config,
            client,
            auth,
            stats: Arc::new(StatsStore::in_memory()),
            started_at: Instant::now(),
        };
        store
            .save(&GatewayConfig {
                idle_minutes: 11,
                ..Default::default()
            })
            .unwrap();
        let request = |token: &str| {
            Request::builder()
                .method("POST")
                .uri("/internal/reload-idle")
                .header("host", format!("127.0.0.1:{}", state.config.port))
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap()
        };
        let denied = reload_idle(State(state.clone()), request("invalid")).await;
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(state.auth.idle_minutes(), 30);
        let accepted = reload_idle(State(state.clone()), request(COMPATIBILITY_KEY)).await;
        assert_eq!(accepted.status(), StatusCode::OK);
        assert_eq!(state.auth.idle_minutes(), 11);
        std::fs::write(&store.paths.config_file, br#"{"idle_minutes":0}"#).unwrap();
        let bad = reload_idle(State(state.clone()), request(COMPATIBILITY_KEY)).await;
        assert_eq!(bad.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(state.auth.idle_minutes(), 11);
        std::fs::remove_file(&store.paths.config_file).unwrap();
        std::fs::remove_dir(&store.paths.history_dir).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn compact_status_and_inline_images_preserve_contracts() {
        let config = GatewayConfig::default();
        let client = reqwest::Client::new();
        let auth = Arc::new(
            AuthManager::new(
                client.clone(),
                crate::config::AppPaths::discover().unwrap(),
                config.upstream_origin.clone(),
            )
            .unwrap(),
        );
        let state = GatewayState {
            admission: Arc::new(Admission::new(&config)),
            config,
            client,
            auth,
            stats: Arc::new(StatsStore::in_memory()),
            started_at: Instant::now(),
        };
        for (query, full) in [("", true), ("?usage=0", false)] {
            let req = Request::builder()
                .uri(format!("/internal/status{query}"))
                .header("host", format!("127.0.0.1:{}", state.config.port))
                .header("authorization", format!("Bearer {COMPATIBILITY_KEY}"))
                .body(Body::empty())
                .unwrap();
            let response = status(State(state.clone()), req).await;
            assert_eq!(response.status(), StatusCode::OK);
            let bytes = axum::body::to_bytes(response.into_body(), 65536)
                .await
                .unwrap();
            let data: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(data["auth"]["state"], "standby");
            assert_eq!(data["idleMinutes"], 30);
            assert_eq!(data.get("usage").is_some(), full);
        }
        let images = json!([{"b64_json":"AQID","extra":1}]);
        for payload in [images.clone(), json!({"data":images})] {
            let data = convert_image_payload(&state, payload).await.unwrap();
            assert_eq!(
                serde_json::to_value(data).unwrap(),
                json!([{"b64_json":"AQID"}])
            );
        }
        assert!(convert_image_payload(&state, json!([{"b64_json":"!"}]))
            .await
            .is_err());
    }

    #[tokio::test]
    async fn request_metrics_count_success_sse_error_and_cancellation_once() {
        let stats = Arc::new(StatsStore::in_memory());
        {
            let mut m = RequestMetrics::new(stats.clone(), "chat");
            (m.record.model, m.record.stream) =
                request_details(br#"{"model":"demo","messages":["private-body"],"stream":true}"#);
            let mut parser = UsageParser::new("text/event-stream");
            parser.consume(b"data: {\"usage\":{\"prompt_tokens\":8,\"completion_tokens\":3}}\n");
            m.first_byte();
            parser.consume(b"data: [DONE]\n");
            assert!(parser.done());
            m.parser = Some(parser);
            m.set_status(StatusCode::OK);
        }
        {
            let mut m = RequestMetrics::new(stats.clone(), "chat");
            let mut parser = UsageParser::new("text/event-stream");
            parser.consume(b"data: {\"error\":{\"message\":\"private-error\"}}\n");
            m.parser = Some(parser);
            m.set_status(StatusCode::OK);
        }
        drop(RequestMetrics::new(stats.clone(), "image"));
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while stats.snapshot().await.totals.requests < 3 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let snapshot = stats.snapshot().await;
        assert_eq!(snapshot.totals.requests, 3);
        assert_eq!(snapshot.totals.succeeded, 1);
        assert_eq!(snapshot.totals.failed, 1);
        assert_eq!(snapshot.totals.cancelled, 1);
        assert_eq!(snapshot.totals.usage_reports, 1);
        assert_eq!(snapshot.totals.tokens_in, 8);
        assert_eq!(snapshot.totals.tokens_out, 3);
        let row = snapshot.recent.iter().find(|r| r.status == 200).unwrap();
        assert_eq!(row.model, "demo");
        assert!(row.stream && row.first_byte_ms.is_some());
        assert!(snapshot
            .recent
            .iter()
            .any(|r| r.kind == "image" && r.status == 499));
        assert!(!serde_json::to_string(&snapshot)
            .unwrap()
            .contains("private-"));
    }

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
