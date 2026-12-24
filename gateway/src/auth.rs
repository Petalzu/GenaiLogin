use anyhow::{Context, Result};
use reqwest::header::{HeaderMap, HeaderValue, CONTENT_TYPE, COOKIE};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;
use std::process::Stdio;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tracing::info;

use crate::config::AppPaths;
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
    _paths: AppPaths,
}

impl SecretStore {
    pub fn new(paths: AppPaths) -> Self {
        Self { _paths: paths }
    }

    fn entry(&self, account: &str) -> Result<keyring::Entry> {
        keyring::Entry::new(KEYRING_SERVICE, account).context("open operating-system secret store")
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
            Ok(value) => Ok(Some(value)),
            Err(error) if is_missing_secret(&error) => Ok(None),
            Err(error) => Err(error).context("read saved browser session"),
        }
    }

    pub fn save_session(&self, session: &str) -> Result<()> {
        self.entry(SESSION_ACCOUNT)?.set_password(session)?;
        Ok(())
    }

    pub fn delete_session(&self) -> Result<()> {
        let entry = self.entry(SESSION_ACCOUNT)?;
        match entry.delete_credential() {
            Ok(()) => Ok(()),
            Err(error) if is_missing_secret(&error) => Ok(()),
            Err(error) => Err(error).context("delete saved browser session"),
        }
    }
}

fn is_missing_secret(error: &keyring::Error) -> bool {
    matches!(error, keyring::Error::NoEntry)
}

pub struct AuthManager {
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
        if self.snapshot().await.state == "connected" && self.store.load_session()?.is_some() {
            return Ok(());
        }
        let _lock = self.connect_lock.lock().await;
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
        let _lock = self.connect_lock.lock().await;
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
        if result.is_err() {
            self.set_state(
                "error",
                Some("Browser login or session storage failed".into()),
            )
            .await;
        }
        result
    }

    async fn authenticate(&self, input: Value) -> Result<AuthSnapshot> {
        let helper = helper_path()?;
        let mut command = Command::new("node");
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        let mut child = command
            .kill_on_drop(true)
            .arg(helper)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .context("start browser authentication helper; Node.js is required for the transitional browser adapter")?;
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
            anyhow::bail!("Browser authentication failed. Check Edge and Duo.")
        }
        let result: Value = serde_json::from_slice(&output.stdout)
            .context("parse browser authentication result")?;
        let session = result
            .get("session")
            .and_then(Value::as_str)
            .context("browser helper returned no session")?;
        self.store.save_session(session)?;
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
            if candidate.exists() {
                return Ok(candidate.canonicalize().unwrap_or(candidate));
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
