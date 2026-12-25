use genai_gateway::stats::{request_details, UsageParser};
use std::{hint::black_box, time::Instant};

#[test]
#[ignore = "manual release benchmark"]
fn parser_cost() {
    let body = format!(
        r#"{{"messages":[{{"role":"user","content":"{}"}}],"model":"test","stream":true}}"#,
        "a".repeat(4 * 1024 * 1024)
    );
    let stream = "data: {\"choices\":[{\"delta\":{\"content\":\"hello\"}}]}\r\n\r\n".repeat(10000);
    for _ in 0..5 {
        let start = Instant::now();
        for _ in 0..32 {
            black_box(request_details(black_box(body.as_bytes())));
        }
        let elapsed = start.elapsed();
        let start = Instant::now();
        for _ in 0..10 {
            let mut p = UsageParser::new("text/event-stream");
            for chunk in stream.as_bytes().chunks(173) {
                p.consume(black_box(chunk));
            }
            black_box(p.finish());
        }
        println!("32 x 4MiB {:?}, 100k SSE {:?}", elapsed, start.elapsed());
    }
}
