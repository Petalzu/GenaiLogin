use genai_gateway::config::AppPaths;
use genai_gateway::stats::{
    reported_usage, request_details, RequestRecord, StatsStore, UsageParser,
};
use serde_json::{json, Value};

#[test]
fn parses_streamed_cache_usage_and_failure_signals() {
    let mut parser = UsageParser::new("text/event-stream; charset=utf-8");
    let stream = concat!(
        "data: {\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":4,\"prompt_tokens_details\":{\"cached_tokens\":3}}}\r\n\r\n",
        "data: {\"error\":{\"type\":\"server_error\"}}\n\n",
        "data: [DONE]\n\n"
    );
    for chunk in stream.as_bytes().chunks(5) {
        parser.consume(chunk);
    }
    assert!(parser.done() && parser.failed());
    let result = parser.finish().unwrap();
    assert_eq!(
        (result.tokens_in, result.tokens_out, result.cached_tokens),
        (10, 4, Some(3))
    );
    assert!(reported_usage(&json!({"usage":{}})).is_none());
    assert_eq!(
        reported_usage(&json!({"usage":{"prompt_tokens":3,"prompt_cache_hit_tokens":0}}))
            .unwrap()
            .cached_tokens,
        Some(0)
    );
    assert_eq!(
        reported_usage(&json!({"usage":{"input_tokens":3,"output_tokens":2}}))
            .unwrap()
            .cached_tokens,
        None
    );
}

#[test]
fn excludes_unstructured_model_values() {
    assert_eq!(
        request_details(br#"{"model":"vendor/test-v2.1","stream":true}"#),
        (Some("vendor/test-v2.1".into()), true)
    );
    for model in ["", "invalid value", "<b>unsafe</b>", &"a".repeat(129)] {
        assert_eq!(
            request_details(json!({"model":model}).to_string().as_bytes()).0,
            None
        );
    }
}

#[tokio::test]
async fn preserves_legacy_totals_and_bounds_private_history() {
    let dir = std::env::temp_dir().join(format!("usage-test-{}", uuid::Uuid::new_v4()));
    let paths = AppPaths {
        config_file: dir.join("config.json"),
        history_dir: dir.join("history"),
        data_dir: dir.clone(),
    };
    paths.ensure().unwrap();
    let path = paths.history_dir.join("usageHistory.window.rust.json");
    std::fs::write(
        &path,
        json!({
            "requests":7, "tokens_in":123, "tokens_out":42, "usage_reports":4,
            "model_usage":{"legacy":{"requests":7}}, "hourly":[{"timestamp":1,"requests":7}]
        })
        .to_string(),
    )
    .unwrap();
    let store = StatsStore::new(&paths).await.unwrap();
    for status in [200, 503, 499] {
        store.record(RequestRecord {
            model: Some("example".into()), endpoint: "chat", status, duration_ms: 10,
            first_byte_ms: Some(3), stream: true,
            usage: (status == 200).then(|| reported_usage(&json!({"usage":{"prompt_tokens":12,"completion_tokens":8,"prompt_cache_hit_tokens":5}})).unwrap()),
        }).await;
    }
    let snapshot = StatsStore::new(&paths).await.unwrap().snapshot().await;
    let data = serde_json::to_value(snapshot).unwrap();
    assert_eq!(data["requests"], 10);
    assert_eq!(data["tokens_in"], 135);
    assert_eq!(data["tokens_out"], 50);
    assert_eq!(data["usage_reports"], 5);
    assert_eq!(data["cached_tokens"], 5);
    assert_eq!(data["cache_reports"], 1);
    let hour = data["hourly"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["cache_reports"] == 1)
        .unwrap();
    assert_eq!(hour["cache_input_tokens"], 12);
    assert_eq!(hour["cache_hit_tokens"], 5);
    assert_eq!(data["model_usage"]["legacy"]["requests"], 7);
    for key in ["succeeded", "failed", "cancelled"] {
        assert_eq!(data[key], 1);
        assert_eq!(data["model_usage"]["example"][key], 1);
    }
    let recent = data["recent"].as_array().unwrap();
    assert_eq!(recent[0]["outcome"], "cancelled");
    assert_eq!(recent[0]["tokens_in"], Value::Null);
    assert_eq!(recent[2]["first_byte_ms"], 3);
    assert_eq!(
        data["hourly"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["requests"].as_u64().unwrap())
            .sum::<u64>(),
        3
    );
    std::fs::remove_file(path).unwrap();
    std::fs::remove_dir(paths.history_dir).unwrap();
    std::fs::remove_dir(dir).unwrap();
}

#[test]
fn metadata_obeys_object_boundaries_and_duplicate_keys() {
    assert_eq!(request_details(br#"["test",true]"#), (None, false));
    assert_eq!(
        request_details(br#"{"model":"test"} garbage"#),
        (None, false)
    );
    assert_eq!(
        request_details(br#"{"model":"a","model":"b","messages":[{"stream":true}]}"#),
        (Some("b".into()), false)
    );
    let mut parser = UsageParser::new("Text/Event-Stream");
    parser.consume(b"data: {\"choices\":[{\"error\":1}],\"error\":false,\"error\":null}\n");
    parser.consume(b"data: [{\"input_tokens\":3},true]\n");
    assert!(!parser.failed());
    assert!(parser.finish().is_none());
    for n in [1, 5, 127, 4096, 200000] {
        let mut parser = UsageParser::new("text/event-stream");
        let stream = format!(
            "data: {}\ndata: {{\"usage\":{{\"input_tokens\":12}}}}\r\ndata: [DONE]\r\n",
            "x".repeat(132000)
        );
        for part in stream.as_bytes().chunks(n) {
            parser.consume(part);
        }
        assert!(parser.done());
        assert_eq!(parser.finish().unwrap().tokens_in, 12);
    }
}

#[tokio::test]
async fn concurrent_records_are_durable_when_writers_finish() {
    let dir = std::env::temp_dir().join(format!("usage-test-{}", uuid::Uuid::new_v4()));
    let paths = AppPaths {
        config_file: dir.join("config.json"),
        history_dir: dir.join("history"),
        data_dir: dir.clone(),
    };
    let store = StatsStore::new(&paths).await.unwrap();
    futures_util::future::join_all((0..128).map(|_| {
        store.record(RequestRecord {
            model: None,
            endpoint: "chat",
            status: 200,
            duration_ms: 0,
            first_byte_ms: None,
            stream: false,
            usage: None,
        })
    }))
    .await;
    let disk = StatsStore::new(&paths).await.unwrap().snapshot().await;
    assert_eq!(disk.totals.requests, 128);
    assert_eq!(disk.recent.len(), 100);
    std::fs::remove_file(paths.history_dir.join("usageHistory.window.rust.json")).unwrap();
    std::fs::remove_dir(paths.history_dir).unwrap();
    std::fs::remove_dir(dir).unwrap();
}
