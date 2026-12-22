use axum::{
    body::Body,
    extract::{ConnectInfo, DefaultBodyLimit, Json, State},
    http::{header, Request, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::post,
    Router,
};
use chrono::{DateTime, Utc};
use dashmap::DashMap;
use dotenvy::dotenv;
use fjall::{Config, PartitionCreateOptions, TransactionalKeyspace};
use futures::future::select_all;
use serde::{Deserialize, Serialize};
use std::{
    net::{IpAddr, SocketAddr},
    path::Path,
    sync::{Arc, Mutex, Weak},
};
use tokio::sync::Notify;
use tokio::time::{sleep, Duration, Instant};
use tower_governor::{
    governor::GovernorConfigBuilder, key_extractor::KeyExtractor, GovernorError, GovernorLayer,
};
use tracing::{error, info, instrument, warn};
use web_push::{
    ContentEncoding, IsahcWebPushClient, SubscriptionInfo, VapidSignatureBuilder, WebPushClient,
    WebPushError, WebPushMessageBuilder,
};

#[cfg(test)]
mod tests;

/// Channel IDs are unpadded base64url SHA-256 digests, which are always 43 characters.
const MESSAGE_ID_LEN: usize = 43;
/// Maximum size of any request body.
const MAX_BODY_BYTES: usize = 64 * 1024;
/// Caps on a single get-messages response; the rest is returned once these are acknowledged.
/// The count must stay low enough that acknowledging a full response fits in MAX_BODY_BYTES.
const MAX_MESSAGES_PER_RESPONSE: usize = 200;
const MAX_RESPONSE_MESSAGE_BYTES: usize = 1024 * 1024;

#[derive(Deserialize, Debug)]
struct PutMessageRequest {
    message_id: String,
    message: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct PushSubscriptionInfo {
    endpoint: String, // The push service URL
    keys: SubscriptionKeysInfo,
}

#[derive(Deserialize, Debug)]
struct GetMessagesRequest {
    message_ids: Vec<String>,
    timeout_ms: Option<u64>,
    push_subscription: Option<PushSubscriptionInfo>,
}

#[derive(Serialize, Deserialize, Debug)]
struct MessageRecord {
    message: String,
    timestamp: DateTime<Utc>,
}

#[derive(Serialize, Debug)]
struct FoundMessage {
    message_id: String,
    message: String,
    timestamp: DateTime<Utc>,
}

#[derive(Serialize, Debug)]
struct GetMessagesResponse {
    results: Vec<FoundMessage>,
}

#[derive(Deserialize, Debug)]
struct AckMessageRequest {
    message_id: String,
    timestamp: DateTime<Utc>,
}

#[derive(Deserialize, Debug)]
struct AckMessagesPayload {
    acks: Vec<AckMessageRequest>,
}

// Represents the 'keys' object within the PushSubscription
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct SubscriptionKeysInfo {
    p256dh: String,
    auth: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct NotificationPayload {
    title: String,
    body: String,
    icon: Option<String>,
    url: Option<String>, // URL to open on click
}

// Structure for the shared application state
pub struct AppState {
    keyspace: TransactionalKeyspace,
    notifier_map: DashMap<String, Weak<Notify>>, // Store Weak pointers
}

// Define the type for the shared application state
type SharedState = Arc<AppState>;

// --- Error Handling ---
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("Fjall DB error: {0}")]
    Fjall(#[from] fjall::Error),
    #[error("JSON serialization/deserialization error: {0}")]
    SerdeJson(#[from] serde_json::Error),
    #[error("Bad request: {0}")]
    BadRequest(&'static str),
    #[error("Payload too large: {0}")]
    PayloadTooLarge(String),
    #[error("Web Push error: {0}")]
    WebPush(String), // New variant for web push errors
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        error!("Error processing request: {:?}", self);
        let (status, message) = match self {
            AppError::Fjall(_) | AppError::SerdeJson(_) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Internal server error".to_string(),
            ),
            AppError::BadRequest(details) => (StatusCode::BAD_REQUEST, details.to_string()),
            AppError::PayloadTooLarge(details) => (StatusCode::PAYLOAD_TOO_LARGE, details),
            // Handle the new WebPush variant
            AppError::WebPush(details) => (StatusCode::INTERNAL_SERVER_ERROR, details),
        };
        (status, message).into_response()
    }
}

/// Rejects anything that is not a full channel ID. IDs are used as database key prefixes, so
/// accepting a shorter value would expose other channels.
fn validate_message_id(id: &str) -> Result<(), AppError> {
    let valid = id.len() == MESSAGE_ID_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if valid {
        Ok(())
    } else {
        Err(AppError::BadRequest("Invalid message_id"))
    }
}

/// Returns the current time, strictly later than any previous result in this process.
/// Clients acknowledge by (message_id, timestamp), so timestamps must be unique.
fn next_timestamp() -> DateTime<Utc> {
    static LAST_NANOS: Mutex<i64> = Mutex::new(0);
    let mut last = LAST_NANOS.lock().unwrap_or_else(|e| e.into_inner());
    *last = Utc::now().timestamp_nanos_opt().unwrap_or(0).max(*last + 1);
    DateTime::from_timestamp_nanos(*last)
}

fn message_key(message_id: &str, time: i64) -> Vec<u8> {
    let mut key = Vec::with_capacity(message_id.len() + 8);
    key.extend_from_slice(message_id.as_bytes());
    key.extend_from_slice(&time.to_be_bytes());
    key
}

/// Only known browser push services are allowed: the server sends requests to this
/// client-supplied URL, so anything else would allow requests to internal hosts.
fn is_allowed_push_endpoint(endpoint: &str) -> bool {
    const HOSTS: [&str; 1] = ["fcm.googleapis.com"];
    const HOST_SUFFIXES: [&str; 3] = [
        ".push.services.mozilla.com",
        ".push.apple.com",
        ".notify.windows.com",
    ];
    let Ok(url) = url::Url::parse(endpoint) else {
        return false;
    };
    // `port()` is None for the scheme's default port.
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return false;
    }
    url.host_str().is_some_and(|host| {
        HOSTS.contains(&host) || HOST_SUFFIXES.iter().any(|suffix| host.ends_with(suffix))
    })
}

/// Rate-limits by client IP. X-Real-IP is trusted only from a local reverse proxy, which must
/// overwrite it. X-Forwarded-For is ignored because clients control its first entry.
#[derive(Debug, Clone, Copy)]
struct ClientIpKeyExtractor;

impl KeyExtractor for ClientIpKeyExtractor {
    type Key = IpAddr;

    fn extract<T>(&self, req: &Request<T>) -> Result<Self::Key, GovernorError> {
        let peer = req
            .extensions()
            .get::<ConnectInfo<SocketAddr>>()
            .map(|info| info.0.ip())
            .ok_or(GovernorError::UnableToExtractKey)?;
        if !peer.is_loopback() {
            return Ok(peer);
        }
        Ok(req
            .headers()
            .get("x-real-ip")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse().ok())
            .unwrap_or(peer))
    }
}

#[instrument(skip(state, payload))]
async fn put_message_handler(
    State(state): State<SharedState>,
    Json(payload): Json<PutMessageRequest>,
) -> Result<StatusCode, AppError> {
    validate_message_id(&payload.message_id)?;
    let timestamp = next_timestamp();
    let record = MessageRecord {
        message: payload.message,
        timestamp,
    };
    let value_bytes = serde_json::to_vec(&record)?;
    let messages_partition = state
        .keyspace
        .open_partition("messages", PartitionCreateOptions::default())?;

    let message_id_clone = payload.message_id.clone();
    let key_bytes = message_key(
        &payload.message_id,
        timestamp.timestamp_nanos_opt().unwrap_or(0),
    );

    messages_partition.insert(key_bytes, value_bytes)?;

    // Notify any waiting getters
    if let Some(weak_notifier_entry) = state.notifier_map.get(&message_id_clone) {
        // Attempt to upgrade the Weak pointer
        if let Some(notifier) = weak_notifier_entry.value().upgrade() {
            tracing::debug!(message_id = %message_id_clone, "Notifying waiters");
            notifier.notify_waiters();
        } else {
            // The Arc was dropped, no one is waiting.
            // Optionally remove the stale Weak ref here, though get_messages will handle it.
            // state.notifier_map.remove(&message_id_clone);
            tracing::trace!(message_id = %message_id_clone, "Notifier existed but was stale (no waiters).");
        }
    }

    // Spawn notification sending into a separate task
    let state_clone = state.clone();
    let message_id_for_notification = payload.message_id.clone();
    tokio::spawn(async move {
        if let Err(e) = send_notification(
            axum::extract::State(state_clone),
            message_id_for_notification,
        )
        .await
        {
            error!("Failed to send notification in background task: {:?}", e);
        }
    });

    // Optionally persist explicitly
    // state.keyspace.persist(PersistMode::BufferAsync)?;
    Ok(StatusCode::CREATED)
}

// --- Handler for Acknowledging/Deleting Messages ---
#[instrument(skip(state, payload))]
async fn ack_messages_handler(
    State(state): State<SharedState>,
    Json(payload): Json<AckMessagesPayload>,
) -> Result<StatusCode, AppError> {
    if payload.acks.is_empty() {
        return Ok(StatusCode::OK);
    }
    for ack in &payload.acks {
        validate_message_id(&ack.message_id)?;
    }

    let keyspace = state.keyspace.clone();
    let acks = payload.acks; // Move acks into the blocking task

    // Execute blocking transaction commit in a dedicated thread pool
    let result = tokio::task::spawn_blocking(move || -> Result<(), AppError> {
        let messages_partition = keyspace
            .open_partition("messages", PartitionCreateOptions::default())
            .map_err(AppError::Fjall)?;

        // Use a transaction for batch deletion efficiency
        let mut write_tx = keyspace.write_tx();

        for ack in acks {
            if let Some(nanos) = ack.timestamp.timestamp_nanos_opt() {
                write_tx.remove(&messages_partition, message_key(&ack.message_id, nanos));
            }
            // Messages stored by older versions used millisecond keys.
            let legacy_key = message_key(&ack.message_id, ack.timestamp.timestamp_millis());
            write_tx.remove(&messages_partition, legacy_key);
            // Note: Tracing inside spawn_blocking might be less ideal, but okay for now.
            // Consider passing results back if detailed tracing per ack is needed outside.
            tracing::debug!(message_id = %ack.message_id, timestamp = %ack.timestamp, "Acknowledged and marked message for deletion in transaction");
        }

        write_tx.commit().map_err(AppError::Fjall)?; // Commit the transaction
        Ok(())
    }).await;

    match result {
        Ok(Ok(())) => Ok(StatusCode::OK),
        Ok(Err(app_error)) => Err(app_error),
        Err(join_error) => {
            error!("Failed to execute ack_messages task: {}", join_error);
            // Use a more generic error type or reuse WebPush temporarily if needed
            Err(AppError::WebPush(format!(
                "Task join error during ack: {}",
                join_error
            )))
        }
    }
}

#[instrument(skip(state, payload))]
#[axum::debug_handler]
async fn get_messages_handler(
    State(state): State<SharedState>,
    Json(payload): Json<GetMessagesRequest>,
) -> Result<Json<GetMessagesResponse>, AppError> {
    if payload.message_ids.is_empty() {
        return Err(AppError::BadRequest("message_ids must not be empty"));
    }
    for id in &payload.message_ids {
        validate_message_id(id)?;
    }

    let requested_timeout_ms = payload.timeout_ms.unwrap_or(300_000); // Default 5 minutes
    let deadline = Instant::now() + Duration::from_millis(requested_timeout_ms);
    let check_interval = Duration::from_millis(300_000); // Check DB every 5 minutes

    // Handle subscription saving asynchronously if provided
    if let Some(push_subscription) = payload.push_subscription {
        if is_allowed_push_endpoint(&push_subscription.endpoint) {
            // Clone necessary data for the async call
            let state_clone = state.clone();
            let message_ids_clone = payload.message_ids.clone();
            save_subscription_handler(
                axum::extract::State(state_clone),
                message_ids_clone,
                push_subscription,
            )
            .await?; // Await the result of the potentially blocking operation
        } else {
            // Still deliver messages: an unsupported push service must not break polling.
            warn!("Ignoring push subscription with a disallowed endpoint");
        }
    } else {
        // No subscription provided, ignore
    }

    // Get or create notifiers for the requested message IDs, handling Weak pointers
    let mut notifiers: Vec<Arc<Notify>> = Vec::with_capacity(payload.message_ids.len());
    for id in &payload.message_ids {
        let notifier_arc = loop {
            // Use entry API for atomic operations
            let entry = state.notifier_map.entry(id.clone());
            match entry {
                dashmap::mapref::entry::Entry::Occupied(o) => {
                    if let Some(arc) = o.get().upgrade() {
                        // Successfully upgraded Weak to Arc
                        break arc;
                    } else {
                        // Stale Weak pointer found, remove it and retry loop to insert new
                        tracing::trace!(message_id = %id, "Removing stale notifier entry.");
                        o.remove();
                        continue; // Retry loop to insert new entry
                    }
                }
                dashmap::mapref::entry::Entry::Vacant(v) => {
                    // No entry exists, create new Arc and insert Weak
                    let new_arc = Arc::new(Notify::new());
                    v.insert(Arc::downgrade(&new_arc));
                    tracing::trace!(message_id = %id, "Created new notifier entry.");
                    break new_arc;
                }
            }
        };
        notifiers.push(notifier_arc);
    }

    loop {
        let mut found_messages_this_iteration = Vec::new();
        let mut found_bytes = 0;

        {
            // Scope for transaction lifetime
            let messages_partition = state
                .keyspace
                .open_partition("messages", PartitionCreateOptions::default())?;
            // Use a read transaction for scanning prefixes
            let read_tx = state.keyspace.read_tx();

            'channels: for message_id_str in &payload.message_ids {
                let key_prefix = message_id_str.as_bytes();

                // Scope for the iterator borrow using the read transaction
                {
                    let iter = read_tx.prefix(&messages_partition, key_prefix);

                    // Iterate through ALL items matching the prefix
                    for result in iter {
                        match result {
                            Ok((_key_slice, value_slice)) => {
                                let value_bytes = value_slice.to_vec();

                                // Deserialize the found record
                                match serde_json::from_slice::<MessageRecord>(&value_bytes) {
                                    Ok(record) => {
                                        found_bytes += record.message.len();
                                        // Store results temporarily for this iteration
                                        found_messages_this_iteration.push(FoundMessage {
                                            message_id: message_id_str.clone(),
                                            message: record.message,
                                            timestamp: record.timestamp,
                                        });
                                        // Deletion happens on ACK
                                        if found_messages_this_iteration.len()
                                            >= MAX_MESSAGES_PER_RESPONSE
                                            || found_bytes >= MAX_RESPONSE_MESSAGE_BYTES
                                        {
                                            break 'channels;
                                        }
                                    }
                                    Err(e) => {
                                        error!(
                                            "Failed to deserialize record for key prefix {}: {}",
                                            message_id_str, e
                                        );
                                        // Error within transaction scope, return immediately
                                        return Err(AppError::SerdeJson(e));
                                    }
                                }
                            }
                            Err(e) => {
                                error!(
                                    "Database error during prefix scan for {}: {}",
                                    message_id_str, e
                                );
                                // Error within transaction scope, return immediately
                                return Err(AppError::Fjall(e));
                            }
                        }
                    } // End iteration for this prefix
                } // Iterator goes out of scope
            } // End loop through message_ids

            // Read transaction automatically closes when it goes out of scope.
            // No explicit commit or spawn_blocking needed here.
        } // Read transaction (`read_tx`) goes out of scope here

        if !found_messages_this_iteration.is_empty() {
            // We found messages. Return them. Frontend will ACK later.
            tracing::debug!(
                "Found {} messages, returning (no deletion).",
                found_messages_this_iteration.len()
            );
            return Ok(Json(GetMessagesResponse {
                results: found_messages_this_iteration,
            }));
        } else {
            // No messages were found in this iteration. Check timeout and potentially sleep.
            let now = Instant::now();
            if now >= deadline {
                tracing::debug!("Long poll timeout reached.");
                return Ok(Json(GetMessagesResponse { results: vec![] })); // Timeout, return empty
            }

            // Wait before the next check, respecting the deadline
            let remaining_time = deadline - now;
            let sleep_duration = std::cmp::min(check_interval, remaining_time);

            // Prepare notified futures
            let notified_futures = notifiers.iter().map(|n| Box::pin(n.notified()));

            tracing::trace!(
                "No messages found, waiting for notification or timeout ({:?})...",
                sleep_duration
            );

            // Wait for notification or sleep timeout
            tokio::select! {
                // Wait for any of the notifiers to trigger
                _ = select_all(notified_futures) => {
                    tracing::trace!("Notification received, re-checking for messages.");
                    // No sleep, loop immediately to check DB
                }
                // Wait for the calculated sleep duration
                _ = sleep(sleep_duration) => {
                     tracing::trace!("Slept for {:?}, checking again.", sleep_duration);
                     // Continue loop, will check deadline at the top
                }
            }
        }
    } // End loop
}

/// Handler to receive and store a push subscription from the client
async fn save_subscription_handler(
    State(state): State<SharedState>, // Extract shared state
    message_ids: Vec<String>,
    push_subscription: PushSubscriptionInfo,
) -> Result<StatusCode, AppError> {
    let endpoint = push_subscription.endpoint.clone(); // Clone for logging outside blocking task
    info!("Received subscription request: {:?}", endpoint);

    // Clone necessary data for the blocking task
    let keyspace = state.keyspace.clone();
    let push_subscription_bytes = serde_json::to_vec(&push_subscription)?; // Serialize outside blocking task

    // Execute blocking database operations in a dedicated thread pool
    let result = tokio::task::spawn_blocking(move || -> Result<(), AppError> {
        let subscriptions = keyspace
            .open_partition("subscriptions", PartitionCreateOptions::default())
            .map_err(AppError::Fjall)?; // Convert fjall::Error to AppError

        for key in message_ids.iter() {
            subscriptions
                .insert(key.as_bytes(), &push_subscription_bytes)
                .map_err(AppError::Fjall)?; // Convert fjall::Error to AppError
        }
        Ok(())
    })
    .await;

    match result {
        Ok(Ok(())) => {
            // Log success after blocking task completes
            info!(
                "Subscription stored successfully for endpoint: {}",
                endpoint // Use the cloned endpoint
            );
            Ok(StatusCode::CREATED)
        }
        Ok(Err(app_error)) => Err(app_error), // Propagate AppError from blocking task
        Err(join_error) => {
            error!("Failed to execute save_subscription task: {}", join_error);
            Err(AppError::WebPush(format!(
                "Task join error: {}",
                join_error
            ))) // Or a more generic internal error
        }
    }
}

pub async fn send_notification(
    State(state): State<SharedState>,
    message_id: String,
) -> Result<StatusCode, AppError> {
    info!("Received request to send push notification.");
    let keyspace = state.keyspace.clone();
    let message_id_clone = message_id.clone(); // Clone for blocking task

    // Execute blocking database read in a dedicated thread pool
    let subscription_info_result =
        tokio::task::spawn_blocking(move || -> Result<Option<PushSubscriptionInfo>, AppError> {
            let subscriptions = keyspace
                .open_partition("subscriptions", PartitionCreateOptions::default())
                .map_err(AppError::Fjall)?;
            let key = message_id_clone.as_bytes();

            match subscriptions.get(key) {
                Ok(Some(value)) => {
                    // Deserialize the subscription info
                    match serde_json::from_slice::<PushSubscriptionInfo>(&value) {
                        Ok(sub_info) => Ok(Some(sub_info)),
                        Err(e) => {
                            error!("Failed to deserialize subscription info: {}", e);
                            Err(AppError::SerdeJson(e))
                        }
                    }
                }
                Ok(None) => Ok(None), // No subscription found
                Err(e) => {
                    error!(
                        "Database IO error reading subscription for {}: {}",
                        message_id_clone, e
                    );
                    Err(AppError::Fjall(e))
                }
            }
        })
        .await;

    let subscription_info = match subscription_info_result {
        Ok(Ok(Some(info))) => info,
        Ok(Ok(None)) => {
            info!("No subscription found for message ID: {}", message_id);
            return Ok(StatusCode::NOT_FOUND);
        }
        Ok(Err(app_error)) => return Err(app_error), // Propagate AppError from blocking task
        Err(join_error) => {
            error!("Failed to execute subscription read task: {}", join_error);
            return Err(AppError::WebPush(format!(
                "Task join error during read: {}",
                join_error
            )));
        }
    };

    // Also checked when saving, but older versions stored subscriptions unchecked.
    if !is_allowed_push_endpoint(&subscription_info.endpoint) {
        warn!("Not sending push notification to a disallowed endpoint");
        return Ok(StatusCode::FORBIDDEN);
    }

    let notification_payload = NotificationPayload {
        title: "New Message(s)".to_string(),
        body: format!("New message(s) at {}", chrono::Utc::now()),
        icon: Some("android-chrome-192x192.png".to_string()), // Match service worker expectation
        url: Some("/".to_string()),                           // URL to open on click
    };
    let payload_json_bytes = match serde_json::to_vec(&notification_payload) {
        Ok(bytes) => bytes,
        Err(e) => {
            error!("Failed to serialize notification payload: {}", e);
            return Err(AppError::SerdeJson(e));
        }
    };

    info!(
        "Attempting to send notification to: {}",
        subscription_info.endpoint
    );

    // 1. Convert our stored info to the web_push crate's format
    let push_crate_sub_info = SubscriptionInfo::new(
        subscription_info.endpoint.clone(),
        subscription_info.keys.p256dh.clone(),
        subscription_info.keys.auth.clone(),
    );

    // 2. Prepare the message builder
    let vapid_private_key = std::env::var("VAPID_PRIVATE_KEY").unwrap_or_else(|_| {
        panic!("VAPID_PRIVATE_KEY environment variable not set");
    });

    let signature = VapidSignatureBuilder::from_base64(&vapid_private_key, &push_crate_sub_info)
        .map_err(|e| {
            error!(
                "Failed to create VAPID signature builder (check private key format?): {}",
                e
            );
            AppError::WebPush(format!("Failed to create VAPID signature builder: {}", e))
        })?
        .build()
        .map_err(|e| {
            error!("Failed to build VAPID signature: {}", e);
            AppError::WebPush(format!("Failed to build VAPID signature: {}", e))
        })?;

    // Build the message
    let mut message_builder = WebPushMessageBuilder::new(&push_crate_sub_info);

    message_builder.set_payload(ContentEncoding::Aes128Gcm, &payload_json_bytes);
    message_builder.set_vapid_signature(signature);
    message_builder.set_ttl(Duration::from_secs(3600 * 48).as_secs() as u32);

    // 3. Send the message using the web_push client
    let client = IsahcWebPushClient::new().map_err(|e| {
        error!("Failed to create web push client: {}", e);
        AppError::WebPush(format!("Failed creating push client: {}", e))
    })?;

    info!("Sending push message.");

    // Execute blocking database remove in a dedicated thread pool
    let keyspace_remove = state.keyspace.clone();
    let message_id_remove = message_id.clone(); // Clone for blocking task
    let remove_result = tokio::task::spawn_blocking(move || -> Result<(), AppError> {
        let subscriptions = keyspace_remove
            .open_partition("subscriptions", PartitionCreateOptions::default())
            .map_err(AppError::Fjall)?;
        subscriptions
            .remove(message_id_remove.as_bytes())
            .map_err(AppError::Fjall)?;
        Ok(())
    })
    .await;

    match remove_result {
        Ok(Ok(())) => info!("Subscription removed for message ID: {}", message_id),
        Ok(Err(app_error)) => return Err(app_error), // Propagate AppError from blocking task
        Err(join_error) => {
            error!(
                "Failed to execute subscription removal task: {}",
                join_error
            );
            return Err(AppError::WebPush(format!(
                "Task join error during removal: {}",
                join_error
            )));
        }
    }

    match client
        .send(message_builder.build().map_err(|e| {
            error!("Failed to build web push message: {}", e);
            AppError::WebPush(format!("Failed building push message: {}", e))
        })?)
        .await
    {
        Ok(()) => {
            info!("Push message sent successfully!");
            Ok(StatusCode::OK)
        }
        Err(e) => {
            error!("Failed to send push message: {}", e);
            match e {
                WebPushError::EndpointNotValid(_) | WebPushError::EndpointNotFound(_) => {
                    warn!(
                        "Subscription endpoint invalid or not found: {}",
                        subscription_info.endpoint,
                    );
                    Err(AppError::WebPush(
                        "Subscription endpoint is gone or invalid.".to_string(),
                    ))
                }
                WebPushError::Unauthorized(_) => {
                    error!("Push service authorization failed - check VAPID keys!");
                    Err(AppError::WebPush("VAPID authorization failed.".to_string()))
                }
                _ => Err(AppError::WebPush(format!("Failed to send push: {}", e))),
            } // Closes inner `match e`
        } // Closes `Err(e)` arm
    } // Closes outer `match client.send(...).await`
}

#[derive(Serialize, Clone, Debug)]
struct CustomErrorResponse {
    message: &'static str,
    error_code: &'static str,
}

const PAYLOAD_TOO_LARGE_CUSTOM_ERROR: CustomErrorResponse = CustomErrorResponse {
    message: "The request payload is too large.",
    error_code: "PAYLOAD_TOO_LARGE",
};

async fn payload_too_large_response(req: Request<Body>, next: Next) -> Response {
    let response = next.run(req).await;

    if response.status() == StatusCode::PAYLOAD_TOO_LARGE {
        let is_likely_default_rejection = response
            .headers()
            .get(header::CONTENT_TYPE)
            .map_or(false, |value| {
                value.to_str().unwrap_or("").starts_with("text/plain")
            });

        if is_likely_default_rejection {
            return (
                StatusCode::PAYLOAD_TOO_LARGE,
                Json(PAYLOAD_TOO_LARGE_CUSTOM_ERROR.clone()),
            )
                .into_response();
        }
    }

    response
}

fn open_state(db_path: &Path) -> Result<SharedState, Box<dyn std::error::Error>> {
    std::fs::create_dir_all(db_path)?;
    Ok(Arc::new(AppState {
        keyspace: Config::new(db_path).open_transactional()?,
        notifier_map: DashMap::new(),
    }))
}

fn build_app(app_state: SharedState) -> Router {
    let governor_config = Arc::new(
        GovernorConfigBuilder::default()
            .key_extractor(ClientIpKeyExtractor)
            .per_millisecond(10) // 10ms period = 100 requests per second
            .burst_size(100)
            .finish()
            .unwrap(),
    );

    // Weak, so the cleanup thread exits once the app has been dropped.
    let weak_config = Arc::downgrade(&governor_config);
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(60));
        let Some(config) = weak_config.upgrade() else {
            break;
        };
        tracing::info!("rate limiting storage size: {}", config.limiter().len());
        config.limiter().retain_recent();
    });

    Router::new()
        .route("/api/put-message", post(put_message_handler))
        .route("/api/get-messages", post(get_messages_handler))
        .route("/api/ack-messages", post(ack_messages_handler))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .layer(middleware::from_fn(payload_too_large_response))
        .with_state(app_state)
        .layer(GovernorLayer {
            config: governor_config,
        })
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .init();

    dotenv().ok();

    let app = build_app(open_state(Path::new("./message_db"))?);

    let port = std::env::var("PORT")
        .unwrap_or_else(|_| "3000".to_string())
        .parse::<u16>()
        .unwrap_or(3000);
    // Local only by default: the reverse proxy is the public entry point.
    let addr = match std::env::var("LISTEN_ADDR") {
        Ok(value) => value.parse::<SocketAddr>()?,
        Err(_) => SocketAddr::from(([127, 0, 0, 1], port)),
    };
    tracing::info!("Listening on {}", addr);

    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;

    Ok(())
}
