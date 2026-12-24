use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Mutex;

use crate::config::AppPaths;

const MAX_USAGE_BODY: usize = 20 * 1024 * 1024;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct UsageSnapshot {
    pub requests: u64,
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub usage_reports: u64,
    pub model_usage: BTreeMap<String, ModelUsage>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ModelUsage {
    pub requests: u64,
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub usage_reports: u64,
}

#[derive(Clone, Debug, Default)]
pub struct Usage {
    pub tokens_in: u64,
    pub tokens_out: u64,
}

#[derive(Clone)]
pub struct StatsStore {
    snapshot: Arc<Mutex<UsageSnapshot>>,
    persist_lock: Arc<Mutex<()>>,
    path: PathBuf,
}

impl StatsStore {
    pub async fn new(paths: &AppPaths) -> Result<Self> {
        paths.ensure()?;
        let path = paths.history_dir.join("usageHistory.window.rust.json");
        let snapshot = match tokio::fs::read(&path).await {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_default(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => UsageSnapshot::default(),
            Err(error) => return Err(error.into()),
        };
        Ok(Self {
            snapshot: Arc::new(Mutex::new(snapshot)),
            persist_lock: Arc::new(Mutex::new(())),
            path,
        })
    }

    pub async fn snapshot(&self) -> UsageSnapshot {
        self.snapshot.lock().await.clone()
    }

    pub async fn begin(&self, model: Option<&str>) {
        let mut snapshot = self.snapshot.lock().await;
        snapshot.requests += 1;
        let model = model.unwrap_or("unknown").to_owned();
        snapshot.model_usage.entry(model).or_default().requests += 1;
        drop(snapshot);
        let _ = self.persist_latest().await;
    }

    pub async fn finish(&self, model: Option<&str>, usage: Option<Usage>) {
        let mut snapshot = self.snapshot.lock().await;
        if let Some(usage) = usage {
            snapshot.tokens_in = snapshot.tokens_in.saturating_add(usage.tokens_in);
            snapshot.tokens_out = snapshot.tokens_out.saturating_add(usage.tokens_out);
            snapshot.usage_reports += 1;
            let model = model.unwrap_or("unknown").to_owned();
            let row = snapshot.model_usage.entry(model).or_default();
            row.tokens_in = row.tokens_in.saturating_add(usage.tokens_in);
            row.tokens_out = row.tokens_out.saturating_add(usage.tokens_out);
            row.usage_reports += 1;
        }
        drop(snapshot);
        let _ = self.persist_latest().await;
    }

    async fn persist_latest(&self) -> Result<()> {
        let _persist_guard = self.persist_lock.lock().await;
        let snapshot = self.snapshot.lock().await.clone();
        let temporary = self
            .path
            .with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
        tokio::fs::write(&temporary, serde_json::to_vec_pretty(&snapshot)?).await?;
        tokio::fs::rename(&temporary, &self.path).await?;
        Ok(())
    }
}

pub fn request_model(body: &[u8]) -> Option<String> {
    serde_json::from_slice::<Value>(body)
        .ok()?
        .get("model")?
        .as_str()
        .map(ToOwned::to_owned)
}

#[derive(Default)]
pub struct UsageParser {
    content_type: String,
    body: Vec<u8>,
    line: Vec<u8>,
    usage: Option<Usage>,
}

impl UsageParser {
    pub fn new(content_type: &str) -> Self {
        Self {
            content_type: content_type.to_ascii_lowercase(),
            ..Self::default()
        }
    }

    pub fn consume(&mut self, chunk: &[u8]) {
        if self.content_type.contains("text/event-stream") {
            for byte in chunk {
                if *byte == b'\n' {
                    let line = std::mem::take(&mut self.line);
                    self.consume_sse_line(&line);
                } else if self.line.len() < 128 * 1024 {
                    self.line.push(*byte);
                }
            }
        } else if self.body.len() < MAX_USAGE_BODY {
            let remaining = MAX_USAGE_BODY - self.body.len();
            self.body
                .extend_from_slice(&chunk[..chunk.len().min(remaining)]);
        }
    }

    pub fn finish(mut self) -> Option<Usage> {
        if !self.content_type.contains("text/event-stream") && self.usage.is_none() {
            self.usage = parse_usage(&self.body);
        }
        self.usage
    }

    fn consume_sse_line(&mut self, line: &[u8]) {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let Some(data) = line.strip_prefix(b"data:") else {
            return;
        };
        let data = data.strip_prefix(b" ").unwrap_or(data);
        if data == b"[DONE]" {
            return;
        }
        if let Some(usage) = parse_usage(data) {
            self.usage = Some(usage);
        }
    }
}

fn parse_usage(body: &[u8]) -> Option<Usage> {
    let value: Value = serde_json::from_slice(body).ok()?;
    let usage = value.get("usage")?;
    let tokens_in = usage.get("prompt_tokens").and_then(Value::as_u64)?;
    let tokens_out = usage
        .get("completion_tokens")
        .and_then(Value::as_u64)
        .unwrap_or_default();
    Some(Usage {
        tokens_in,
        tokens_out,
    })
}
