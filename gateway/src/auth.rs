use anyhow::{Context, Result};
use reqwest::header::{HeaderMap, HeaderValue, CONTENT_TYPE, COOKIE};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;
use std::process::Stdio;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tracing::info;

use crate::config::{AppPaths, DEFAULT_IDLE_MINUTES};
use crate::UPSTREAM_ORIGIN;

const KEYRING_SERVICE: &str = "Petalzu.GenaiLogin";
const CREDENTIAL_ACCOUNT: &str = "credentials";
const SESSION_ACCOUNT: &str = "session";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Credentials {
    pub username: String,
    pub password: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AuthSnapshot {
    pub state: String,
    pub has_credentials: bool,
    pub has_session: bool,
    pub last_error: Option<String>,
}

pub struct SecretStore {
    paths: AppPaths,
    #[cfg(test)]
    service: String,
}

impl SecretStore {
    pub fn new(paths: AppPaths) -> Self {
        Self {
            paths,
            #[cfg(test)]
            service: format!("{}.test.{}", KEYRING_SERVICE, uuid::Uuid::new_v4()),
        }
    }

    fn entry(&self, account: &str) -> Result<keyring::Entry> {
        #[cfg(test)]
        let service = &self.service;
        #[cfg(not(test))]
        let service = KEYRING_SERVICE;
        keyring::Entry::new(service, account).context("open operating-system secret store")
    }

    pub fn load_credentials(&self) -> Result<Option<Credentials>> {
        let entry = self.entry(CREDENTIAL_ACCOUNT)?;
        match entry.get_password() {
            Ok(value) => Ok(Some(
                serde_json::from_str(&value).context("parse saved credentials")?,
            )),
            Err(error) if is_missing_secret(&error) => Ok(None),
            Err(error) => Err(error).context("read saved credentials"),
        }
    }

    pub fn save_credentials(&self, credentials: &Credentials) -> Result<()> {
        self.entry(CREDENTIAL_ACCOUNT)?
            .set_password(&serde_json::to_string(credentials)?)?;
        Ok(())
    }

    pub fn delete_credentials(&self) -> Result<()> {
        let entry = self.entry(CREDENTIAL_ACCOUNT)?;
        match entry.delete_credential() {
            Ok(()) => Ok(()),
            Err(error) if is_missing_secret(&error) => Ok(()),
            Err(error) => Err(error).context("delete saved credentials"),
        }
    }

    pub fn load_session(&self) -> Result<Option<String>> {
        let entry = self.entry(SESSION_ACCOUNT)?;
        match entry.get_password() {
            #[cfg(windows)]
            Ok(value) if value.starts_with("parts:") => {
                let mut bytes = Vec::new();
                for name in session_parts(&value)? {
                    bytes.extend(self.entry(&name)?.get_secret()?);
                }
                Ok(Some(
                    String::from_utf8(bytes).context("invalid session data")?,
                ))
            }
            Ok(value) => Ok(Some(value)),
            Err(error) if is_missing_secret(&error) => Ok(None),
            Err(error) => Err(error).context("read saved browser session"),
        }
    }

    pub fn save_session(&self, session: &str) -> Result<()> {
        let entry = self.entry(SESSION_ACCOUNT)?;
        #[cfg(not(windows))]
        entry.set_password(session)?;
        #[cfg(windows)]
        {
            let old = self.current_parts()?;
            // Credential Manager limits each blob to 2560 bytes, including UTF-16 passwords.
            if session.encode_utf16().count() <= 1280 {
                entry.set_password(session)?;
            } else {
                let chunks = session.as_bytes().chunks(2560);
                let manifest = format!("parts:{}:{}", uuid::Uuid::new_v4(), chunks.len());
                let names = session_parts(&manifest)?;
                let result = (|| -> Result<()> {
                    for (name, chunk) in names.iter().zip(chunks) {
                        self.entry(name)?.set_secret(chunk)?;
                    }
                    // Publish only once every part is stored.
                    entry.set_password(&manifest)?;
                    Ok(())
                })();
                if result.is_err() {
                    self.remove_parts(names);
                    return result;
                }
            }
            self.remove_parts(old);
        }
        Ok(())
    }

    #[cfg(windows)]
    fn current_parts(&self) -> Result<Vec<String>> {
        match self.entry(SESSION_ACCOUNT)?.get_password() {
            Ok(value) if value.starts_with("parts:") => session_parts(&value),
            Ok(_) | Err(keyring::Error::NoEntry) => Ok(vec![]),
            Err(error) => Err(error.into()),
        }
    }

    #[cfg(windows)]
    fn remove_parts(&self, names: Vec<String>) {
        for name in names {
            if let Ok(entry) = self.entry(&name) {
                let _ = entry.delete_credential();
            }
        }
    }

    pub fn delete_session(&self) -> Result<()> {
        #[cfg(windows)]
        let old = self.current_parts()?;
        let entry = self.entry(SESSION_ACCOUNT)?;
        match entry.delete_credential() {
            Ok(()) => {
                #[cfg(windows)]
                self.remove_parts(old);
                Ok(())
            }
            Err(error) if is_missing_secret(&error) => Ok(()),
            Err(error) => Err(error).context("delete saved browser session"),
        }
    }
}

#[cfg(windows)]
fn session_parts(manifest: &str) -> Result<Vec<String>> {
    let (id, count) = manifest
        .strip_prefix("parts:")
        .and_then(|s| s.split_once(':'))
        .context("invalid session manifest")?;
    let id = uuid::Uuid::parse_str(id)?;
    let count = count.parse::<usize>()?;
    anyhow::ensure!((1..=128).contains(&count), "invalid session size");
    Ok((0..count).map(|i| format!("session-{id}-{i}")).collect())
}

fn is_missing_secret(error: &keyring::Error) -> bool {
    matches!(error, keyring::Error::NoEntry)
}

#[derive(Clone, Copy)]
struct Activity {
    active: usize,
    idle_since: Option<tokio::time::Instant>,
    idle_minutes: u16,
}

impl Activity {
    fn deadline(&self) -> Option<tokio::time::Instant> {
        self.idle_since
            .map(|since| since + std::time::Duration::from_secs(u64::from(self.idle_minutes) * 60))
    }

    // Always check the current timer while holding the activity lock. Requests
    // and settings changes may have raced with a wakeup for an older deadline.
    fn expire_if_idle(&mut self, state: &mut AuthSnapshot) {
        if self.active == 0
            && self
                .deadline()
                .is_some_and(|d| d <= tokio::time::Instant::now())
        {
            self.idle_since = None;
            if state.state == "connected" {
                state.state = "standby".into();
                state.last_error = None;
            }
        }
    }
}

pub(crate) struct RequestGuard(tokio::sync::watch::Sender<Activity>);

impl Drop for RequestGuard {
    fn drop(&mut self) {
        self.0.send_modify(|activity| {
            activity.active -= 1;
            if activity.active == 0 {
                activity.idle_since = Some(tokio::time::Instant::now());
            }
        });
    }
}

pub struct AuthManager {
    activity: tokio::sync::watch::Sender<Activity>,
    client: reqwest::Client,
    store: SecretStore,
    upstream_origin: String,
    state: tokio::sync::RwLock<AuthSnapshot>,
    connect_lock: tokio::sync::Mutex<()>,
}

impl AuthManager {
    pub fn new(client: reqwest::Client, paths: AppPaths, upstream_origin: String) -> Result<Self> {
        let store = SecretStore::new(paths);
        let has_credentials = store.load_credentials()?.is_some();
        let has_session = store.load_session()?.is_some();
        Ok(Self {
            activity: tokio::sync::watch::channel(Activity {
                active: 0,
                idle_since: None,
                idle_minutes: DEFAULT_IDLE_MINUTES,
            })
            .0,
            client,
            store,
            upstream_origin,
            state: tokio::sync::RwLock::new(AuthSnapshot {
                state: "standby".to_owned(),
                has_credentials,
                has_session,
                last_error: None,
            }),
            connect_lock: tokio::sync::Mutex::new(()),
        })
    }

    pub(crate) fn request_guard(&self) -> RequestGuard {
        self.activity.send_modify(|a| {
            a.active += 1;
            a.idle_since = None;
        });
        RequestGuard(self.activity.clone())
    }

    pub(crate) fn paths(&self) -> &AppPaths {
        &self.store.paths
    }

    pub(crate) fn idle_minutes(&self) -> u16 {
        self.activity.borrow().idle_minutes
    }

    pub(crate) async fn set_idle_minutes(&self, minutes: u16) {
        let mut state = self.state.write().await;
        self.activity.send_modify(|activity| {
            activity.idle_minutes = minutes;
            // Keep elapsed idle time. A shorter limit can expire immediately.
            activity.expire_if_idle(&mut state);
        });
    }

    pub(crate) async fn idle_monitor(&self) {
        let mut changes = self.activity.subscribe();
        loop {
            let deadline = changes.borrow_and_update().deadline();
            if let Some(deadline) = deadline {
                tokio::select! {
                    _ = changes.changed() => continue,
                    _ = tokio::time::sleep_until(deadline) => {}
                }
                let mut state = self.state.write().await;
                self.activity.send_modify(|a| a.expire_if_idle(&mut state));
            } else {
                let _ = changes.changed().await;
            }
        }
    }

    pub(crate) async fn startup_connect(&self) {
        let Ok(_lock) = self.connect_lock.try_lock() else {
            return;
        };
        let state = self.snapshot().await;
        if state.state != "standby" || !(state.has_credentials || state.has_session) {
            return;
        }
        let _activity = self.request_guard();
        self.set_state("authenticating", None).await;
        if self.connect_inner(false).await.is_err()
            && self.snapshot().await.state == "authenticating"
        {
            self.set_state("retrying", Some("NETWORK".into())).await;
        }
    }

    pub async fn snapshot(&self) -> AuthSnapshot {
        self.state.read().await.clone()
    }

    pub async fn refresh_presence(&self) {
        let mut snapshot = self.state.write().await;
        snapshot.has_credentials = self.store.load_credentials().ok().flatten().is_some();
        snapshot.has_session = self.store.load_session().ok().flatten().is_some();
    }

    pub fn save_credentials(&self, credentials: Credentials) -> Result<()> {
        anyhow::ensure!(
            !credentials.username.trim().is_empty() && !credentials.password.is_empty(),
            "empty credentials"
        );
        self.store.delete_session()?;
        self.store.save_credentials(&credentials)?;
        Ok(())
    }

    pub fn delete_all(&self) -> Result<()> {
        self.store.delete_credentials()?;
        self.store.delete_session()?;
        Ok(())
    }

    pub async fn standby(&self) {
        self.set_state("standby", None).await;
    }

    pub async fn ensure_connected(&self) -> Result<()> {
        let _lock = match self.connect_lock.try_lock() {
            Ok(lock) => lock,
            Err(_) => {
                let lock = self.connect_lock.lock().await;
                anyhow::ensure!(
                    self.snapshot().await.state == "connected",
                    "concurrent login did not complete"
                );
                lock
            }
        };
        if self.snapshot().await.state == "connected" && self.store.load_session()?.is_some() {
            return Ok(());
        }
        self.connect_inner(false).await.map(|_| ())
    }

    pub async fn check_session(&self) -> Result<bool> {
        let session = match self.store.load_session()? {
            Some(value) => value,
            None => return Ok(false),
        };
        let response = self
            .client
            .get(format!(
                "{}/api/v1/auths/",
                self.upstream_origin.trim_end_matches('/')
            ))
            .headers(cookie_headers(&session)?)
            .timeout(std::time::Duration::from_secs(20))
            .send()
            .await
            .context("check GENAI session")?;
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default();
        if response.status().is_success()
            && content_type
                .to_ascii_lowercase()
                .contains("application/json")
        {
            self.set_state("connected", None).await;
            return Ok(true);
        }
        if response.status().as_u16() == 401 {
            self.set_state("needs-login", None).await;
            return Ok(false);
        }
        let status = response.status();
        self.set_state(
            "retrying",
            Some(format!("session check returned HTTP {status}")),
        )
        .await;
        anyhow::bail!("GENAI session check returned HTTP {status}")
    }

    pub async fn connect(&self, force: bool) -> Result<AuthSnapshot> {
        let _activity = self.request_guard();
        let _lock = self
            .connect_lock
            .try_lock()
            .context("connection already in progress")?;
        self.connect_inner(force).await
    }

    async fn connect_inner(&self, force: bool) -> Result<AuthSnapshot> {
        if !force && self.check_session().await? {
            return Ok(self.snapshot().await);
        }
        let credentials = self
            .store
            .load_credentials()?
            .context("no saved credentials; run credentials set first")?;
        self.set_state("authenticating", None).await;
        let input = serde_json::json!({
            "credentials": credentials,
            "saved": self.store.load_session()?,
            "origin": self.upstream_origin,
        });
        let result = self.authenticate(input).await;
        if let Err(error) = &result {
            let code = error
                .downcast_ref::<LoginFailure>()
                .map(|e| e.0)
                .unwrap_or("HELPER_FAILED");
            self.set_state("error", Some(code.into())).await;
        }
        result
    }

    async fn authenticate(&self, input: Value) -> Result<AuthSnapshot> {
        let helper = helper_path().context(LoginFailure("HELPER_MISSING"))?;
        let mut command = Command::new(node_runtime(&helper));
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        let mut child = command
            .kill_on_drop(true)
            .arg(helper)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .context(LoginFailure("NODE_START"))?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(serde_json::to_string(&input)?.as_bytes())
                .await?;
            stdin.shutdown().await?;
        }
        let output = child
            .wait_with_output()
            .await
            .context("wait for browser authentication helper")?;
        if !output.status.success() {
            let code = match output.status.code() {
                Some(10) => "EDGE_START",
                Some(11) => "CREDENTIALS_REJECTED",
                Some(12) => "MFA_TIMEOUT",
                Some(13) => "DUO_UNAVAILABLE",
                Some(14) => "NETWORK",
                Some(15) => "UPSTREAM_UNAVAILABLE",
                Some(16) => "LOGIN_TIMEOUT",
                Some(17) => "LOGIN_FAILED",
                _ => "HELPER_FAILED",
            };
            anyhow::bail!(LoginFailure(code))
        }
        let result: Value = serde_json::from_slice(&output.stdout)
            .context("parse browser authentication result")?;
        let session = result
            .get("session")
            .and_then(Value::as_str)
            .context("browser helper returned no session")?;
        self.store
            .save_session(session)
            .context(LoginFailure("SESSION_STORAGE"))?;
        self.set_state("connected", None).await;
        info!("browser authentication completed");
        Ok(self.snapshot().await)
    }

    pub fn cookie_header(&self) -> Result<Option<HeaderValue>> {
        let session = match self.store.load_session()? {
            Some(value) => value,
            None => return Ok(None),
        };
        let headers = cookie_headers(&session)?;
        Ok(headers.get(COOKIE).cloned())
    }

    async fn set_state(&self, state: &str, error: Option<String>) {
        let mut snapshot = self.state.write().await;
        snapshot.state = state.to_owned();
        snapshot.has_credentials = self.store.load_credentials().ok().flatten().is_some();
        snapshot.has_session = self.store.load_session().ok().flatten().is_some();
        snapshot.last_error = error;
    }
}

#[derive(Debug)]
struct LoginFailure(&'static str);

impl std::fmt::Display for LoginFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for LoginFailure {}

fn node_runtime(helper: &std::path::Path) -> PathBuf {
    // Finder and desktop launchers often have no developer tools on PATH.
    // Keep source checkouts and standalone CLI installs working with system Node.
    if let Some(auth) = helper.parent() {
        let runtime = auth.join("runtime");
        if runtime.is_dir() {
            return runtime.join(if cfg!(windows) { "node.exe" } else { "node" });
        }
    }
    PathBuf::from("node")
}

#[test]
fn packaged_helper_prefers_private_node_even_when_incomplete() {
    let dir = std::env::temp_dir().join(format!("genai-runtime-{}", uuid::Uuid::new_v4()));
    let helper = dir.join("auth-helper.cjs");
    let runtime = dir.join("runtime");
    assert_eq!(node_runtime(&helper), PathBuf::from("node"));
    std::fs::create_dir_all(&runtime).unwrap();
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    assert_eq!(node_runtime(&helper), runtime.join(name));
    std::fs::remove_dir(runtime).unwrap();
    std::fs::remove_dir(dir).unwrap();
}

fn helper_path() -> Result<PathBuf> {
    if let Some(path) = std::env::var_os("GENAI_LOGIN_AUTH_HELPER").map(PathBuf::from) {
        if path.exists() {
            return Ok(path);
        }
    }
    let current = std::env::current_exe().context("locate gateway executable")?;
    if let Some(parent) = current.parent() {
        for candidate in [
            parent.join("auth/auth-helper.cjs"),
            parent.join("../Resources/auth/auth-helper.cjs"),
        ] {
            if candidate.is_file() {
                // current_exe is already absolute. Windows canonicalize adds a
                // verbatim prefix which Node can reject with EISDIR at startup.
                return Ok(candidate);
            }
        }
    }
    #[cfg(debug_assertions)]
    let source_candidate = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("auth/auth-helper.cjs");
    #[cfg(debug_assertions)]
    if source_candidate.exists() {
        return Ok(source_candidate);
    }
    anyhow::bail!("could not locate auth-helper.cjs")
}

fn cookie_headers(session: &str) -> Result<HeaderMap> {
    let value: Value = serde_json::from_str(session).context("parse browser session cookies")?;
    let cookies = value
        .get("cookies")
        .and_then(Value::as_array)
        .context("browser session has no cookie list")?;
    let mut pairs = Vec::new();
    for cookie in cookies {
        let domain = cookie
            .get("domain")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim_start_matches('.');
        if domain == "chat.genai.um.edu.mo"
            || (domain == "um.edu.mo"
                && cookie.get("hostOnly").and_then(Value::as_bool) == Some(false))
        {
            if let (Some(key), Some(value)) = (
                cookie.get("key").and_then(Value::as_str),
                cookie.get("value").and_then(Value::as_str),
            ) {
                pairs.push(format!("{key}={value}"));
            }
        }
    }
    let mut headers = HeaderMap::new();
    if !pairs.is_empty() {
        headers.insert(COOKIE, HeaderValue::from_str(&pairs.join("; "))?);
    }
    Ok(headers)
}

#[allow(dead_code)]
fn _default_origin_is_current() -> bool {
    UPSTREAM_ORIGIN.starts_with("https://")
}

#[cfg(all(test, windows))]
#[test]
fn windows_session_round_trip() {
    let store = SecretStore::new(AppPaths::discover().unwrap());
    let sample = "模拟".repeat(3000);
    store.save_session(&sample).unwrap();
    assert!(store.load_session().unwrap().as_deref() == Some(&sample));
    let names = store.current_parts().unwrap();
    assert!(names.len() > 1);
    store.save_session("{}").unwrap();
    assert_eq!(store.load_session().unwrap().as_deref(), Some("{}"));
    store.delete_session().unwrap();
    for name in names {
        assert!(matches!(
            store.entry(&name).unwrap().get_secret(),
            Err(keyring::Error::NoEntry)
        ));
    }
}

#[cfg(all(test, windows))]
#[tokio::test(start_paused = true)]
async fn idle_deadline_respects_streams_cancellation_and_polling() {
    use std::sync::Arc;
    use tokio::time::{advance, Duration};
    let auth = Arc::new(
        AuthManager::new(
            reqwest::Client::new(),
            AppPaths::discover().unwrap(),
            UPSTREAM_ORIGIN.into(),
        )
        .unwrap(),
    );
    auth.startup_connect().await;
    assert_eq!(auth.snapshot().await.state, "standby");
    auth.set_state("connected", None).await;
    let timer = auth.clone();
    let task = tokio::spawn(async move { timer.idle_monitor().await });
    let stream = auth.request_guard();
    let queued = auth.request_guard();
    drop(queued);
    advance(Duration::from_secs(3600)).await;
    assert_eq!(auth.snapshot().await.state, "connected");
    drop(stream);
    tokio::task::yield_now().await;
    advance(Duration::from_secs(1799)).await;
    let next = auth.request_guard();
    advance(Duration::from_secs(10)).await;
    assert_eq!(auth.snapshot().await.state, "connected");
    drop(next);
    tokio::task::yield_now().await;
    advance(Duration::from_secs(1799)).await;
    auth.refresh_presence().await;
    assert_eq!(auth.snapshot().await.state, "connected");
    advance(Duration::from_secs(1)).await;
    tokio::task::yield_now().await;
    assert_eq!(auth.snapshot().await.state, "standby");
    task.abort();
}

#[cfg(all(test, windows))]
#[tokio::test(start_paused = true)]
async fn idle_changes_preserve_active_work_and_elapsed_time() {
    use std::sync::Arc;
    use tokio::time::{advance, Duration};
    let auth = Arc::new(
        AuthManager::new(
            reqwest::Client::new(),
            AppPaths::discover().unwrap(),
            UPSTREAM_ORIGIN.into(),
        )
        .unwrap(),
    );
    let monitor = auth.clone();
    let task = tokio::spawn(async move { monitor.idle_monitor().await });
    auth.set_state("connected", None).await;
    let stream = auth.request_guard();
    auth.set_idle_minutes(1).await;
    advance(Duration::from_secs(3600)).await;
    assert_eq!(auth.snapshot().await.state, "connected");
    drop(stream);
    tokio::task::yield_now().await;
    advance(Duration::from_secs(55)).await;
    auth.set_idle_minutes(2).await;
    tokio::task::yield_now().await;
    advance(Duration::from_secs(64)).await;
    tokio::task::yield_now().await;
    assert_eq!(auth.snapshot().await.state, "connected");
    advance(Duration::from_secs(1)).await;
    tokio::task::yield_now().await;
    assert_eq!(auth.snapshot().await.state, "standby");

    auth.set_state("connected", None).await;
    drop(auth.request_guard());
    advance(Duration::from_secs(70)).await;
    auth.set_idle_minutes(1).await;
    assert_eq!(auth.snapshot().await.state, "standby");
    task.abort();
}

#[cfg(all(test, windows))]
#[tokio::test]
async fn startup_reuses_session_once_and_demand_wakes_standby() {
    use tokio::io::AsyncReadExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let mock = tokio::spawn(async move {
        for _ in 0..2 {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = [0; 2048];
            let n = stream.read(&mut request).await.unwrap();
            assert!(request[..n].starts_with(b"GET /api/v1/auths/"));
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}").await.unwrap();
        }
    });
    let auth = AuthManager::new(
        reqwest::Client::builder().no_proxy().build().unwrap(),
        AppPaths::discover().unwrap(),
        origin,
    )
    .unwrap();
    auth.store.save_session(r#"{"cookies":[]}"#).unwrap();
    auth.refresh_presence().await;
    auth.startup_connect().await;
    assert_eq!(auth.snapshot().await.state, "connected");
    auth.startup_connect().await;
    auth.standby().await;
    auth.ensure_connected().await.unwrap();
    auth.store.delete_session().unwrap();
    mock.await.unwrap();
    assert_eq!(auth.snapshot().await.state, "connected");
}
