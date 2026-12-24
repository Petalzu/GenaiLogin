use genai_gateway::config::GatewayConfig;
use genai_gateway::stats::{request_model, UsageParser};

#[test]
fn rejects_invalid_local_settings() {
    assert!(GatewayConfig::default().validate().is_ok());
    for cfg in [
        GatewayConfig {
            upstream_origin: "https://example.invalid".into(),
            ..Default::default()
        },
        GatewayConfig {
            port: 80,
            ..Default::default()
        },
        GatewayConfig {
            upstream_origin: "http://example.invalid".into(),
            ..Default::default()
        },
        GatewayConfig {
            max_concurrent_requests: 0,
            ..Default::default()
        },
    ] {
        assert!(cfg.validate().is_err());
    }
}

#[test]
fn missing_model_is_not_inferred() {
    assert_eq!(
        request_model(br#"{"model":"example"}"#).as_deref(),
        Some("example")
    );
    for invalid in ["{}", "invalid", r#"{"model":42}"#] {
        assert!(request_model(invalid.as_bytes()).is_none());
    }
}

#[test]
fn fragmented_stream_and_json_report_same_usage() {
    let payload = r#"{"usage":{"prompt_tokens":12,"completion_tokens":7}}"#;
    for (mime, body) in [
        ("application/json", payload.to_string()),
        (
            "text/event-stream",
            format!("data: {payload}\r\n\r\ndata: [DONE]\n\n"),
        ),
    ] {
        let mut parser = UsageParser::new(mime);
        for chunk in body.as_bytes().chunks(3) {
            parser.consume(chunk);
        }
        let usage = parser.finish().unwrap();
        assert_eq!((usage.tokens_in, usage.tokens_out), (12, 7));
    }
}
