use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use bytes::Bytes;
use http_body_util::BodyExt;
use std::{
    collections::HashMap,
    env, fs,
    path::Path,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use tokio::sync::Semaphore;

use super::ServerState;

const PRO_REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
const THUMB_CACHE_TTL: Duration = Duration::from_secs(300);
const THUMB_CACHE_MAX_ENTRIES: usize = 400;

struct CachedThumb {
    bytes: Bytes,
    content_type: Option<HeaderValue>,
    inserted_at: Instant,
}

fn pro_api_semaphore() -> &'static Semaphore {
    static SEM: OnceLock<Semaphore> = OnceLock::new();
    SEM.get_or_init(|| Semaphore::new(4))
}

fn pro_thumb_semaphore() -> &'static Semaphore {
    static SEM: OnceLock<Semaphore> = OnceLock::new();
    SEM.get_or_init(|| Semaphore::new(2))
}

fn thumb_cache() -> &'static Mutex<HashMap<String, CachedThumb>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CachedThumb>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn is_cacheable_thumbnail(method: &Method, rewritten_path: &str) -> bool {
    *method == Method::GET
        && rewritten_path.contains("/thumbnail")
        && !rewritten_path.contains("/active/")
}

fn get_cached_thumb(key: &str) -> Option<(Bytes, Option<HeaderValue>)> {
    let mut guard = thumb_cache().lock().ok()?;
    if let Some(entry) = guard.get(key) {
        if entry.inserted_at.elapsed() < THUMB_CACHE_TTL {
            return Some((entry.bytes.clone(), entry.content_type.clone()));
        }
        guard.remove(key);
    }
    None
}

fn put_cached_thumb(key: String, bytes: Bytes, content_type: Option<HeaderValue>) {
    if let Ok(mut guard) = thumb_cache().lock() {
        if guard.len() >= THUMB_CACHE_MAX_ENTRIES {
            let now = Instant::now();
            guard.retain(|_, v| now.duration_since(v.inserted_at) < THUMB_CACHE_TTL);
            if guard.len() >= THUMB_CACHE_MAX_ENTRIES {
                if let Some(oldest_key) = guard
                    .iter()
                    .min_by_key(|(_, v)| v.inserted_at)
                    .map(|(k, _)| k.clone())
                {
                    guard.remove(&oldest_key);
                }
            }
        }
        guard.insert(
            key,
            CachedThumb {
                bytes,
                content_type,
                inserted_at: Instant::now(),
            },
        );
    }
}

/// Bepaalt `(host, port)` voor ProPresenter volgens dezelfde prioriteit als Node:
/// 1. Omgevingsvariabelen `PRO_HOST` / `PRO_PORT`
/// 2. `server-config.json` (`propresenter.host` / `propresenter.port`) in `data_dir` of `root_dir`
/// 3. Defaults: `100.113.22.22` en `51253`
pub fn resolve_propresenter_target(data_dir: &Path, root_dir: &Path) -> (String, String) {
    let mut cfg_host: Option<String> = None;
    let mut cfg_port: Option<String> = None;

    let candidates = [
        data_dir.join("server-config.json"),
        root_dir.join("server-config.json"),
    ];

    for path in candidates.iter() {
        if path.exists() {
            if let Ok(raw) = fs::read_to_string(path) {
                if let Ok(json) = serde_json::from_str::<serde_json::Value>(&raw) {
                    if let Some(pro) = json.get("propresenter") {
                        if let Some(h) = pro.get("host").and_then(|v| v.as_str()) {
                            if !h.trim().is_empty() {
                                cfg_host = Some(h.trim().to_string());
                            }
                        }
                        if let Some(p) = pro.get("port") {
                            if let Some(s) = p.as_str() {
                                if !s.trim().is_empty() {
                                    cfg_port = Some(s.trim().to_string());
                                }
                            } else if let Some(n) = p.as_u64() {
                                cfg_port = Some(n.to_string());
                            }
                        }
                    }
                    break;
                }
            }
        }
    }

    let host = env::var("PRO_HOST")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or(cfg_host)
        .unwrap_or_else(|| "100.113.22.22".to_string());

    let port = env::var("PRO_PORT")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or(cfg_port)
        .unwrap_or_else(|| "51253".to_string());

    (host, port)
}

fn is_propresenter_action(method: &Method, rewritten_path: &str) -> bool {
    if *method != Method::GET && *method != Method::HEAD {
        return true;
    }
    let path_only = rewritten_path
        .split('?')
        .next()
        .unwrap_or(rewritten_path)
        .to_ascii_lowercase();
    path_only.contains("/trigger")
        || path_only.contains("/clear/")
        || path_only.ends_with("/clear")
        || path_only.contains("/macro/")
        || path_only.contains("/capture/")
        || path_only.ends_with("/start")
        || path_only.ends_with("/stop")
        || path_only.ends_with("/reset")
        || path_only.ends_with("/next")
        || path_only.ends_with("/previous")
}

/// Native Rust ProPresenter API proxy (`/api/pro/*` -> `http://{proHost}:{proPort}/v1/*`) (Fase 4.2)
pub async fn pro_proxy_handler(
    State(state): State<ServerState>,
    req: Request,
) -> Response {
    state
        .request_count
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);

    let method = req.method().clone();
    let uri = req.uri().clone();
    let path_and_query = uri
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or(uri.path());

    // Vervang het prefix `/api/pro` door `/v1`
    let rewritten_path = if let Some(rest) = path_and_query.strip_prefix("/api/pro") {
        format!("/v1{}", rest)
    } else {
        format!("/v1{}", path_and_query)
    };

    if is_propresenter_action(&method, &rewritten_path) {
        if let Err(resp) = super::auth::require_feature(&state, req.headers(), "propresenter") {
            return resp;
        }
    }

    let (pro_host, pro_port) = resolve_propresenter_target(&state.data_dir, &state.root_dir);
    let pro_url = format!("http://{}:{}{}", pro_host, pro_port, rewritten_path);

    let cacheable_thumb = is_cacheable_thumbnail(&method, &rewritten_path);
    if cacheable_thumb {
        if let Some((cached_bytes, cached_ct)) = get_cached_thumb(&pro_url) {
            let mut response = Response::new(Body::from(cached_bytes));
            *response.status_mut() = StatusCode::OK;
            if let Some(ct) = cached_ct {
                response.headers_mut().insert(header::CONTENT_TYPE, ct);
            }
            response.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=300"),
            );
            return response;
        }
    }

    let content_type_in = req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/json")
        .to_string();

    let body_bytes: Bytes = if method != Method::GET && method != Method::HEAD {
        match req.into_body().collect().await {
            Ok(collected) => collected.to_bytes(),
            Err(err) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": err.to_string() })),
                )
                    .into_response();
            }
        }
    } else {
        Bytes::new()
    };

    // Throttle concurrent upstream requests so ProPresenter's main thread is never flooded
    let is_thumb_req = rewritten_path.contains("/thumbnail");
    let _thumb_permit = if is_thumb_req {
        pro_thumb_semaphore().acquire().await.ok()
    } else {
        None
    };
    let _api_permit = pro_api_semaphore().acquire().await.ok();

    // Re-check cache after acquiring semaphore in case another request just populated it
    if cacheable_thumb {
        if let Some((cached_bytes, cached_ct)) = get_cached_thumb(&pro_url) {
            let mut response = Response::new(Body::from(cached_bytes));
            *response.status_mut() = StatusCode::OK;
            if let Some(ct) = cached_ct {
                response.headers_mut().insert(header::CONTENT_TYPE, ct);
            }
            response.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=300"),
            );
            return response;
        }
    }

    let reqwest_method = match reqwest::Method::from_bytes(method.as_str().as_bytes()) {
        Ok(m) => m,
        Err(_) => reqwest::Method::GET,
    };

    let mut builder = state
        .http_client
        .request(reqwest_method, &pro_url)
        .timeout(PRO_REQUEST_TIMEOUT);

    if !body_bytes.is_empty() {
        builder = builder
            .header(header::CONTENT_TYPE.as_str(), content_type_in)
            .body(body_bytes);
    }

    match builder.send().await {
        Ok(resp) => {
            let status = StatusCode::from_u16(resp.status().as_u16())
                .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            let content_type_out = resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| HeaderValue::from_bytes(v.as_bytes()).ok());

            let resp_bytes = match resp.bytes().await {
                Ok(b) => b,
                Err(err) => {
                    eprintln!("[PRO-PROXY] Error reading response: {}", err);
                    return (
                        StatusCode::BAD_GATEWAY,
                        Json(serde_json::json!({ "error": err.to_string() })),
                    )
                        .into_response();
                }
            };

            if cacheable_thumb && status == StatusCode::OK && !resp_bytes.is_empty() {
                put_cached_thumb(pro_url.clone(), resp_bytes.clone(), content_type_out.clone());
            }

            let mut response = Response::new(Body::from(resp_bytes));
            *response.status_mut() = status;
            if let Some(ct) = content_type_out {
                response.headers_mut().insert(header::CONTENT_TYPE, ct);
            }
            if cacheable_thumb && status == StatusCode::OK {
                response.headers_mut().insert(
                    header::CACHE_CONTROL,
                    HeaderValue::from_static("public, max-age=300"),
                );
            }
            response
        }
        Err(err) => {
            eprintln!("[PRO-PROXY] Error: {}", err);
            (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({ "error": err.to_string() })),
            )
                .into_response()
        }
    }
}
