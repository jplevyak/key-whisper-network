use super::*;
use axum::http::HeaderMap;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tempfile::TempDir;
use tower::ServiceExt;

const REMOTE_PEER: [u8; 4] = [203, 0, 113, 7];
const LOCAL_PEER: [u8; 4] = [127, 0, 0, 1];

struct TestApp {
    app: Router,
    state: SharedState,
    _dir: TempDir,
}

impl TestApp {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let state = open_state(dir.path()).unwrap();
        TestApp {
            app: build_app(state.clone()),
            state,
            _dir: dir,
        }
    }

    async fn send(
        &self,
        path: &str,
        body: Value,
        peer: [u8; 4],
        headers: HeaderMap,
    ) -> (StatusCode, Value) {
        let mut request = Request::post(format!("/api/{path}"))
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        request.headers_mut().extend(headers);
        request
            .extensions_mut()
            .insert(ConnectInfo(SocketAddr::from((peer, 1234))));
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    async fn post(&self, path: &str, body: Value) -> (StatusCode, Value) {
        self.send(path, body, REMOTE_PEER, HeaderMap::new()).await
    }

    async fn put(&self, id: &str, message: &str) -> StatusCode {
        self.post("put-message", json!({"message_id": id, "message": message}))
            .await
            .0
    }

    async fn get(&self, ids: &[String]) -> Vec<Value> {
        let (status, body) = self
            .post("get-messages", json!({"message_ids": ids, "timeout_ms": 0}))
            .await;
        assert_eq!(status, StatusCode::OK);
        body["results"].as_array().unwrap().clone()
    }

    async fn ack(&self, messages: &[Value]) -> StatusCode {
        let acks: Vec<Value> = messages
            .iter()
            .map(|m| json!({"message_id": m["message_id"], "timestamp": m["timestamp"]}))
            .collect();
        self.post("ack-messages", json!({ "acks": acks })).await.0
    }

    fn insert_raw(&self, partition: &str, key: &[u8], value: Value) {
        self.state
            .keyspace
            .open_partition(partition, PartitionCreateOptions::default())
            .unwrap()
            .insert(key, value.to_string())
            .unwrap();
    }

    fn has_subscription(&self, id: &str) -> bool {
        self.state
            .keyspace
            .open_partition("subscriptions", PartitionCreateOptions::default())
            .unwrap()
            .get(id)
            .unwrap()
            .is_some()
    }
}

fn channel(n: usize) -> String {
    format!("{n:0>43}")
}

fn subscription(endpoint: &str) -> Value {
    json!({"endpoint": endpoint, "keys": {"p256dh": "key", "auth": "auth"}})
}

#[tokio::test]
async fn partial_or_malformed_ids_are_rejected_everywhere() {
    let t = TestApp::new();
    assert_eq!(t.put(&channel(1), "secret").await, StatusCode::CREATED);

    let bad_ids = [
        String::new(),
        "0".to_string(),
        channel(1)[..42].to_string(),
        format!("{}0", channel(1)),
        format!("{}+", &channel(1)[..42]),
    ];
    for id in &bad_ids {
        // One bad ID must fail the request even alongside a valid one.
        let get = json!({"message_ids": [channel(1), id], "timeout_ms": 0});
        let ack = json!({"acks": [{"message_id": id, "timestamp": Utc::now()}]});
        assert_eq!(t.post("get-messages", get).await.0, StatusCode::BAD_REQUEST);
        assert_eq!(t.post("ack-messages", ack).await.0, StatusCode::BAD_REQUEST);
        assert_eq!(t.put(id, "x").await, StatusCode::BAD_REQUEST);
    }
    let empty = json!({"message_ids": [], "timeout_ms": 0});
    assert_eq!(
        t.post("get-messages", empty).await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(t.get(&[channel(1)]).await.len(), 1);
}

#[tokio::test]
async fn channels_are_isolated() {
    let t = TestApp::new();
    t.put(&channel(1), "one").await;
    t.put(&channel(2), "two").await;
    let found = t.get(&[channel(2)]).await;
    assert_eq!(found.len(), 1);
    assert_eq!(found[0]["message"], "two");
}

#[tokio::test]
async fn concurrent_messages_are_all_stored_and_acknowledged_individually() {
    let t = TestApp::new();
    let id = channel(1);
    let messages: Vec<String> = (0..60).map(|n| n.to_string()).collect();
    let statuses = futures::future::join_all(messages.iter().map(|m| t.put(&id, m))).await;
    assert!(statuses.iter().all(|s| *s == StatusCode::CREATED));

    let found = t.get(&[id.clone()]).await;
    assert_eq!(found.len(), 60);
    assert_eq!(t.ack(&found[..1]).await, StatusCode::OK);
    assert_eq!(t.get(&[id]).await, found[1..]);
}

#[test]
fn timestamps_are_unique_across_threads() {
    let threads: Vec<_> = (0..8)
        .map(|_| std::thread::spawn(|| (0..5000).map(|_| next_timestamp()).collect::<Vec<_>>()))
        .collect();
    let all: std::collections::HashSet<_> = threads
        .into_iter()
        .flat_map(|t| t.join().unwrap())
        .collect();
    assert_eq!(all.len(), 40_000);
}

#[tokio::test]
async fn messages_stored_with_legacy_keys_can_be_read_and_acknowledged() {
    let t = TestApp::new();
    let id = channel(1);
    let timestamp = Utc::now();
    t.insert_raw(
        "messages",
        &message_key(&id, timestamp.timestamp_millis()),
        json!({"message": "old", "timestamp": timestamp}),
    );
    let found = t.get(&[id.clone()]).await;
    assert_eq!(found.len(), 1);
    t.ack(&found).await;
    assert!(t.get(&[id]).await.is_empty());
}

#[test]
fn push_endpoint_allowlist() {
    for endpoint in [
        "https://fcm.googleapis.com/fcm/send/abc",
        "https://updates.push.services.mozilla.com/wpush/v2/abc",
        "https://web.push.apple.com/abc",
        "https://wns2-by3p.notify.windows.com/w/?token=abc",
    ] {
        assert!(is_allowed_push_endpoint(endpoint), "{endpoint}");
    }
    for endpoint in [
        "http://fcm.googleapis.com/fcm/send/abc",
        "http://127.0.0.1:4555/internal/admin",
        "https://169.254.169.254/latest/meta-data",
        "https://localhost/",
        "https://fcm.googleapis.com:8443/",
        "https://fcm.googleapis.com@127.0.0.1/",
        "https://user@fcm.googleapis.com/",
        "https://fcm.googleapis.com.evil.example/",
        "https://evilpush.apple.com/",
        "https://evil.example/?.push.apple.com",
        "not a url",
    ] {
        assert!(!is_allowed_push_endpoint(endpoint), "{endpoint}");
    }
}

#[tokio::test]
async fn disallowed_subscription_is_not_stored_but_messages_are_delivered() {
    let t = TestApp::new();
    for (n, endpoint, stored) in [
        (1, "http://127.0.0.1:4555/internal", false),
        (2, "https://fcm.googleapis.com/fcm/send/abc", true),
    ] {
        t.put(&channel(n), "hello").await;
        let (status, body) = t
            .post(
                "get-messages",
                json!({
                    "message_ids": [channel(n)],
                    "timeout_ms": 0,
                    "push_subscription": subscription(endpoint),
                }),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["results"].as_array().unwrap().len(), 1);
        assert_eq!(t.has_subscription(&channel(n)), stored);
    }
}

#[tokio::test]
async fn previously_stored_disallowed_subscription_is_never_contacted() {
    let t = TestApp::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/internal", listener.local_addr().unwrap());
    t.insert_raw(
        "subscriptions",
        channel(1).as_bytes(),
        subscription(&endpoint),
    );
    let status = send_notification(State(t.state.clone()), channel(1))
        .await
        .unwrap();
    assert_eq!(status, StatusCode::FORBIDDEN);
    let accepted = tokio::time::timeout(Duration::from_millis(100), listener.accept()).await;
    assert!(accepted.is_err(), "server connected to the endpoint");
}

#[tokio::test]
async fn large_messages_and_contact_lists_fit_but_oversized_bodies_do_not() {
    let t = TestApp::new();
    let ids: Vec<String> = (0..500).map(channel).collect();
    assert_eq!(
        t.put(&ids[0], &"A".repeat(20_000)).await,
        StatusCode::CREATED
    );
    assert_eq!(t.get(&ids).await.len(), 1);

    let body = json!({"message_id": ids[0], "message": "A".repeat(MAX_BODY_BYTES)});
    let (status, body) = t.post("put-message", body).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(body["error_code"], "PAYLOAD_TOO_LARGE");
}

#[tokio::test]
async fn a_backlog_drains_when_each_response_is_acknowledged_in_one_request() {
    let t = TestApp::new();
    let id = channel(1);
    let total = MAX_MESSAGES_PER_RESPONSE * 2 + 50;
    for _ in 0..total {
        let time = next_timestamp();
        t.insert_raw(
            "messages",
            &message_key(&id, time.timestamp_nanos_opt().unwrap()),
            json!({"message": "m", "timestamp": time}),
        );
    }
    let mut batches = Vec::new();
    loop {
        let found = t.get(&[id.clone()]).await;
        if found.is_empty() {
            break;
        }
        assert_eq!(t.ack(&found).await, StatusCode::OK);
        batches.push(found.len());
    }
    assert_eq!(batches, [200, 200, 50]);
}

#[tokio::test]
async fn responses_are_capped_by_size() {
    let t = TestApp::new();
    let id = channel(1);
    for _ in 0..30 {
        assert_eq!(t.put(&id, &"A".repeat(60_000)).await, StatusCode::CREATED);
    }
    // 18 * 60,000 is the first total to reach 1 MiB.
    assert_eq!(t.get(&[id]).await.len(), 18);
}

/// Sends 400 requests with a different `header` value each time and counts the 429s.
async fn rate_limited(peer: [u8; 4], header: &'static str) -> usize {
    let t = TestApp::new();
    let requests = (0..400).map(|n| {
        let mut headers = HeaderMap::new();
        headers.insert(
            header,
            format!("10.0.{}.{}", n / 256, n % 256).parse().unwrap(),
        );
        t.send("ack-messages", json!({"acks": []}), peer, headers)
    });
    futures::future::join_all(requests)
        .await
        .iter()
        .filter(|(status, _)| *status == StatusCode::TOO_MANY_REQUESTS)
        .count()
}

#[tokio::test]
async fn rate_limit_cannot_be_bypassed_with_client_headers() {
    assert!(rate_limited(REMOTE_PEER, "x-forwarded-for").await > 0);
    assert!(rate_limited(REMOTE_PEER, "x-real-ip").await > 0);
    assert!(rate_limited(LOCAL_PEER, "x-forwarded-for").await > 0);
}

#[tokio::test]
async fn clients_behind_the_local_proxy_are_limited_separately() {
    assert_eq!(rate_limited(LOCAL_PEER, "x-real-ip").await, 0);
}
