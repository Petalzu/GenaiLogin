use anyhow::{Context, Result};
use directories::ProjectDirs;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

use crate::{DEFAULT_PORT, SERVICE_NAME, UPSTREAM_ORIGIN};

pub const DEFAULT_IDLE_MINUTES: u16 = 30;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct GatewayConfig {
    pub port: u16,
    pub upstream_origin: String,
    pub max_concurrent_requests: usize,
    pub max_queued_requests: usize,
    pub max_buffered_request_mib: usize,
    pub queue_timeout_seconds: u64,
    pub idle_timeout_seconds: u64,
    pub idle_minutes: u16,
    pub autostart: bool,
    pub silent_startup: bool,
    pub auto_connect: bool,
}

impl Default for GatewayConfig {
    fn default() -> Self {
        Self {
            port: DEFAULT_PORT,
            upstream_origin: UPSTREAM_ORIGIN.to_owned(),
            max_concurrent_requests: 32,
            max_queued_requests: 64,
            max_buffered_request_mib: 128,
            queue_timeout_seconds: 60,
            idle_timeout_seconds: 0,
            idle_minutes: DEFAULT_IDLE_MINUTES,
            autostart: false,
            silent_startup: false,
            auto_connect: false,
        }
    }
}

impl GatewayConfig {
    pub fn validate(&self) -> Result<()> {
        anyhow::ensure!(
            (1024..=65535).contains(&self.port),
            "port must be between 1024 and 65535"
        );
        anyhow::ensure!(
            self.max_concurrent_requests > 0,
            "max_concurrent_requests must be positive"
        );
        anyhow::ensure!(
            self.max_buffered_request_mib >= 40,
            "max_buffered_request_mib must be at least 40 MiB"
        );
        anyhow::ensure!(
            self.queue_timeout_seconds > 0,
            "queue_timeout_seconds must be positive"
        );
        anyhow::ensure!(
            (1..=1440).contains(&self.idle_minutes),
            "idle_minutes must be between 1 and 1440"
        );
        let origin = url::Url::parse(&self.upstream_origin).context("invalid upstream_origin")?;
        anyhow::ensure!(origin.scheme() == "https", "upstream_origin must use HTTPS");
        anyhow::ensure!(
            origin.origin() == url::Url::parse(UPSTREAM_ORIGIN)?.origin()
                && origin.username().is_empty()
                && origin.password().is_none()
                && origin.path() == "/"
                && origin.query().is_none()
                && origin.fragment().is_none(),
            "upstream_origin must match the GENAI authentication origin"
        );
        Ok(())
    }
}

#[derive(Clone, Debug)]
pub struct AppPaths {
    pub data_dir: PathBuf,
    pub config_file: PathBuf,
    pub history_dir: PathBuf,
}

impl AppPaths {
    pub fn discover() -> Result<Self> {
        let project = ProjectDirs::from("mo", "Petalzu", "GENAI Login")
            .context("could not determine an application data directory")?;
        let data_dir = project.data_dir().to_path_buf();
        Ok(Self {
            config_file: data_dir.join("config.json"),
            history_dir: data_dir.join("usage-history"),
            data_dir,
        })
    }

    pub fn ensure(&self) -> Result<()> {
        fs::create_dir_all(&self.data_dir).context("create application data directory")?;
        fs::create_dir_all(&self.history_dir).context("create usage history directory")?;
        Ok(())
    }
}

#[derive(Clone, Debug)]
pub struct ConfigStore {
    pub paths: AppPaths,
}

impl ConfigStore {
    pub fn new() -> Result<Self> {
        Ok(Self {
            paths: AppPaths::discover()?,
        })
    }

    pub fn load(&self) -> Result<GatewayConfig> {
        if !self.paths.config_file.exists() {
            return Ok(GatewayConfig::default());
        }
        let text = fs::read_to_string(&self.paths.config_file).context("read gateway config")?;
        let config: GatewayConfig = serde_json::from_str(&text).context("parse gateway config")?;
        config.validate()?;
        Ok(config)
    }

    pub fn save(&self, config: &GatewayConfig) -> Result<()> {
        config.validate()?;
        self.paths.ensure()?;
        let temporary = self
            .paths
            .config_file
            .with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
        fs::write(&temporary, serde_json::to_vec_pretty(config)?)
            .context("write temporary gateway config")?;
        fs::rename(&temporary, &self.paths.config_file).context("replace gateway config")?;
        Ok(())
    }

    pub fn service_name(&self) -> &'static str {
        SERVICE_NAME
    }
}

pub fn quote_for_desktop_exec(path: &Path) -> String {
    let value = path.to_string_lossy();
    if value.chars().all(|c| !c.is_whitespace() && c != '"') {
        value.into_owned()
    } else {
        format!("\"{}\"", value.replace('"', "\\\""))
    }
}
