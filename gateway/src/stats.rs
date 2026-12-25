use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;

use crate::config::AppPaths;

const MAX_USAGE_BODY: usize = 20 * 1024 * 1024;
const HISTORY_HOURS: u64 = 7 * 24;
const RECENT_LIMIT: usize = 100;
const MAX_MODELS: usize = 256;

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct UsageSnapshot {
    #[serde(flatten)]
    pub totals: ModelUsage,
    pub model_usage: BTreeMap<String, ModelUsage>,
    pub hourly: Vec<Hour>,
    pub recent: Vec<RequestSummary>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Hour {
    pub timestamp: u64,
    // Only requests with a cache report contribute to this denominator.
    #[serde(default)]
    pub cache_input_tokens: Option<u64>,
    #[serde(default)]
    pub cache_hit_tokens: u64,
    #[serde(flatten)]
    pub totals: ModelUsage,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RequestSummary {
    pub timestamp: u64,
    pub model: String,
    pub kind: String,
    pub stream: bool,
    pub status: u16,
    pub outcome: String,
    pub duration_ms: u64,
    pub first_byte_ms: Option<u64>,
    pub tokens_in: Option<u64>,
    pub tokens_out: Option<u64>,
    pub cached_tokens: Option<u64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ModelUsage {
    pub requests: u64,
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub usage_reports: u64,
    pub succeeded: u64,
    pub failed: u64,
    pub cancelled: u64,
    pub duration_ms: u64,
    pub cached_tokens: u64,
    pub cache_reports: u64,
}

#[derive(Clone, Debug, Default)]
pub struct Usage {
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub cached_tokens: Option<u64>,
}

pub struct RequestRecord {
    pub model: Option<String>,
    pub endpoint: &'static str,
    pub status: u16,
    pub duration_ms: u64,
    pub first_byte_ms: Option<u64>,
    pub stream: bool,
    pub usage: Option<Usage>,
}

impl ModelUsage {
    fn add(&mut self, record: &RequestRecord) {
        self.requests = self.requests.saturating_add(1);
        self.duration_ms = self.duration_ms.saturating_add(record.duration_ms);
        let count = match record.status {
            200..=299 => &mut self.succeeded,
            499 => &mut self.cancelled,
            _ => &mut self.failed,
        };
        *count = count.saturating_add(1);
        if let Some(usage) = &record.usage {
            self.usage_reports = self.usage_reports.saturating_add(1);
            self.tokens_in = self.tokens_in.saturating_add(usage.tokens_in);
            self.tokens_out = self.tokens_out.saturating_add(usage.tokens_out);
            if let Some(cached) = usage.cached_tokens {
                self.cache_reports = self.cache_reports.saturating_add(1);
                self.cached_tokens = self.cached_tokens.saturating_add(cached);
            }
        }
    }
}

impl UsageSnapshot {
    fn trim(&mut self, timestamp: u64) {
        let hour = timestamp / 3600;
        self.hourly.retain(|row| {
            (row.timestamp / 3600).abs_diff(hour) < HISTORY_HOURS && row.timestamp / 3600 <= hour
        });
        self.recent.truncate(RECENT_LIMIT);
    }

    fn add(&mut self, record: RequestRecord, timestamp: u64) {
        self.totals.add(&record);
        let model = record
            .model
            .as_deref()
            .filter(|name| valid_model(name))
            .unwrap_or("unknown");
        // Keep arbitrary new client-supplied identifiers from growing the store indefinitely.
        let model =
            if self.model_usage.len() >= MAX_MODELS && !self.model_usage.contains_key(model) {
                "unknown"
            } else {
                model
            }
            .to_owned();
        self.model_usage
            .entry(model.clone())
            .or_default()
            .add(&record);
        let hour = timestamp - timestamp % 3600;
        if self.hourly.last().is_none_or(|row| row.timestamp != hour) {
            self.trim(timestamp);
            if self.hourly.last().is_none_or(|row| row.timestamp != hour) {
                self.hourly.push(Hour {
                    timestamp: hour,
                    cache_input_tokens: None,
                    cache_hit_tokens: 0,
                    totals: ModelUsage::default(),
                });
            }
        }
        let bucket = self.hourly.last_mut().unwrap();
        // Older hours can be reconstructed only if every usage report included cache data.
        if bucket.cache_input_tokens.is_none() {
            if bucket.totals.cache_reports == bucket.totals.usage_reports {
                bucket.cache_input_tokens = Some(bucket.totals.tokens_in);
                bucket.cache_hit_tokens = bucket.totals.cached_tokens;
            } else {
                bucket.cache_input_tokens = Some(0);
            }
        }
        if let Some(usage) = &record.usage {
            if let Some(hits) = usage.cached_tokens.filter(|&v| v <= usage.tokens_in) {
                let input = bucket.cache_input_tokens.get_or_insert(0);
                *input = input.saturating_add(usage.tokens_in);
                bucket.cache_hit_tokens = bucket.cache_hit_tokens.saturating_add(hits);
            }
        }
        bucket.totals.add(&record);
        let usage = record.usage.as_ref();
        self.recent.insert(
            0,
            RequestSummary {
                timestamp,
                model,
                stream: record.stream,
                status: record.status,
                kind: if record.endpoint == "image" {
                    "image"
                } else {
                    "chat"
                }
                .into(),
                outcome: match record.status {
                    200..=299 => "success",
                    499 => "cancelled",
                    _ => "failed",
                }
                .into(),
                duration_ms: record.duration_ms,
                first_byte_ms: record.first_byte_ms,
                tokens_in: usage.map(|u| u.tokens_in),
                tokens_out: usage.map(|u| u.tokens_out),
                cached_tokens: usage.and_then(|u| u.cached_tokens),
            },
        );
        self.recent.truncate(RECENT_LIMIT);
    }
}

#[derive(Clone)]
pub struct StatsStore {
    snapshot: Arc<Mutex<(UsageSnapshot, u64)>>,
    persist_lock: Arc<Mutex<u64>>,
    path: Option<PathBuf>,
}

impl StatsStore {
    #[cfg(test)]
    pub(crate) fn in_memory() -> Self {
        Self {
            snapshot: Default::default(),
            persist_lock: Default::default(),
            path: None,
        }
    }

    pub async fn new(paths: &AppPaths) -> Result<Self> {
        paths.ensure()?;
        let path = paths.history_dir.join("usageHistory.window.rust.json");
        let (mut snapshot, path) = match tokio::fs::read(&path).await {
            Ok(bytes) => match serde_json::from_slice::<UsageSnapshot>(&bytes) {
                Ok(data) => (data, Some(path)),
                Err(_) => {
                    tracing::warn!(
                        "Unreadable usage history retained. New counters are in memory only."
                    );
                    (UsageSnapshot::default(), None)
                }
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                (UsageSnapshot::default(), Some(path))
            }
            Err(error) => return Err(error.into()),
        };
        snapshot.trim(now());
        Ok(Self {
            snapshot: Arc::new(Mutex::new((snapshot, 0))),
            persist_lock: Default::default(),
            path,
        })
    }

    pub async fn snapshot(&self) -> UsageSnapshot {
        let mut snapshot = self.snapshot.lock().await.0.clone();
        snapshot.trim(now());
        snapshot
    }

    pub async fn record(&self, record: RequestRecord) {
        {
            let mut snapshot = self.snapshot.lock().await;
            snapshot.0.add(record, now());
            snapshot.1 = snapshot.1.wrapping_add(1);
        }
        if let Some(path) = &self.path {
            if let Err(error) = self.persist_latest(path).await {
                tracing::warn!("Could not persist usage counters: {error}");
            }
        }
    }

    async fn persist_latest(&self, path: &std::path::Path) -> Result<()> {
        let mut saved_revision = self.persist_lock.lock().await;
        // A writer ahead of us may already have included this request.
        let (snapshot, revision) = {
            let snapshot = self.snapshot.lock().await;
            if snapshot.1 == *saved_revision {
                return Ok(());
            }
            snapshot.clone()
        };
        let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
        tokio::fs::write(&temporary, serde_json::to_vec(&snapshot)?).await?;
        if let Err(error) = tokio::fs::rename(&temporary, path).await {
            let _ = tokio::fs::remove_file(&temporary).await;
            return Err(error.into());
        }
        *saved_revision = revision;
        Ok(())
    }
}

pub fn request_model(body: &[u8]) -> Option<String> {
    request_details(body).0
}

fn valid_model(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-:/".contains(&c))
}

// Only deserialize top-level metadata. Ignore nested messages, tool calls and
// image data without building a JSON tree. Repeated keys retain the last value.
#[derive(Default)]
struct Metadata {
    model: Value,
    stream: Value,
    usage: Value,
    failed: bool,
}

#[derive(Deserialize)]
#[serde(field_identifier, rename_all = "lowercase")]
enum Field {
    Model,
    Stream,
    Usage,
    Error,
    #[serde(other)]
    Other,
}

struct MetadataVisitor {
    request: bool,
}

impl<'de> serde::de::Visitor<'de> for MetadataVisitor {
    type Value = Metadata;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("a JSON object")
    }

    fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Metadata, A::Error> {
        let mut result = Metadata::default();
        while let Some(key) = map.next_key::<Field>()? {
            match key {
                Field::Model if self.request => result.model = map.next_value()?,
                Field::Stream if self.request => result.stream = map.next_value()?,
                Field::Usage if !self.request => result.usage = map.next_value()?,
                Field::Error if !self.request => {
                    result.failed = map.next_value::<Option<serde::de::IgnoredAny>>()?.is_some()
                }
                _ => {
                    map.next_value::<serde::de::IgnoredAny>()?;
                }
            }
        }
        Ok(result)
    }
}

fn metadata(bytes: &[u8], request: bool) -> Option<Metadata> {
    use serde::Deserializer;
    let mut parser = serde_json::Deserializer::from_slice(bytes);
    let result = parser.deserialize_map(MetadataVisitor { request }).ok()?;
    parser.end().ok()?;
    Some(result)
}

pub fn request_details(body: &[u8]) -> (Option<String>, bool) {
    let Some(details) = metadata(body, true) else {
        return (None, false);
    };
    let model = match details.model {
        Value::String(name) if valid_model(&name) => Some(name),
        _ => None,
    };
    (model, details.stream.as_bool().unwrap_or(false))
}

#[derive(Default)]
pub struct UsageParser {
    sse: bool,
    body: Vec<u8>,
    line: Vec<u8>,
    usage: Option<Usage>,
    done: bool,
    failed: bool,
}

impl UsageParser {
    pub fn new(content_type: &str) -> Self {
        Self {
            sse: content_type
                .to_ascii_lowercase()
                .contains("text/event-stream"),
            ..Self::default()
        }
    }

    pub fn consume(&mut self, chunk: &[u8]) {
        if self.sse {
            const LIMIT: usize = 128 * 1024;
            for part in chunk.split_inclusive(|&byte| byte == b'\n') {
                let complete = part.ends_with(b"\n");
                let line = &part[..part.len() - usize::from(complete)];
                if complete && self.line.is_empty() {
                    self.consume_sse_line(&line[..line.len().min(LIMIT)]);
                    continue;
                }
                self.line
                    .extend_from_slice(&line[..line.len().min(LIMIT - self.line.len())]);
                if complete {
                    let mut buffer = std::mem::take(&mut self.line);
                    self.consume_sse_line(&buffer);
                    buffer.clear();
                    self.line = buffer;
                }
            }
        } else if self.body.len() < MAX_USAGE_BODY {
            let remaining = MAX_USAGE_BODY - self.body.len();
            self.body
                .extend_from_slice(&chunk[..chunk.len().min(remaining)]);
        }
    }

    pub fn finish(mut self) -> Option<Usage> {
        if !self.line.is_empty() {
            let line = std::mem::take(&mut self.line);
            self.consume_sse_line(&line);
        }
        if !self.sse && self.usage.is_none() {
            self.usage = parse_usage(&self.body);
        }
        self.usage
    }

    pub fn is_stream(&self) -> bool {
        self.sse
    }

    pub fn done(&self) -> bool {
        self.done
    }
    pub fn failed(&self) -> bool {
        self.failed
    }

    fn consume_sse_line(&mut self, line: &[u8]) {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let Some(data) = line.strip_prefix(b"data:") else {
            return;
        };
        let data = data.strip_prefix(b" ").unwrap_or(data);
        if data == b"[DONE]" {
            self.done = true;
            return;
        }
        if let Some(event) = metadata(data, false) {
            self.failed |= event.failed;
            if let Some(usage) = usage_fields(&event.usage) {
                self.usage = Some(usage);
            }
        }
    }
}

fn parse_usage(body: &[u8]) -> Option<Usage> {
    let event = metadata(body, false)?;
    usage_fields(&event.usage)
}

pub fn reported_usage(value: &Value) -> Option<Usage> {
    usage_fields(value.get("usage")?)
}

fn usage_fields(usage: &Value) -> Option<Usage> {
    let tokens_in = usage["prompt_tokens"]
        .as_u64()
        .or_else(|| usage["input_tokens"].as_u64())?;
    let tokens_out = usage
        .get("completion_tokens")
        .and_then(Value::as_u64)
        .or_else(|| usage["output_tokens"].as_u64())
        .unwrap_or_default();
    let cached_tokens = usage["prompt_tokens_details"]["cached_tokens"]
        .as_u64()
        .or_else(|| usage["input_tokens_details"]["cached_tokens"].as_u64())
        .or_else(|| usage["prompt_cache_hit_tokens"].as_u64());
    Some(Usage {
        tokens_in,
        tokens_out,
        cached_tokens,
    })
}
