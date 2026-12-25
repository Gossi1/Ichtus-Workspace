use argon2::{
    password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Duration, Utc};
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, RwLock,
    },
};

use super::ServerState;

static ID_COUNTER: AtomicU64 = AtomicU64::new(1);
const SESSION_COOKIE_NAME: &str = "ichtus_session";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AccountRecord {
    pub id: String,
    pub username: String,
    #[serde(rename = "displayName")]
    pub display_name: String,
    pub color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    pub role: String, // "admin" | "user"
    #[serde(rename = "passwordHash")]
    pub password_hash: String,
    #[serde(default = "default_empty_object")]
    pub dashboard: Value,
    #[serde(default = "default_empty_object")]
    pub preferences: Value,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct AccountPublic {
    pub id: String,
    pub username: String,
    #[serde(rename = "displayName")]
    pub display_name: String,
    pub color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    pub role: String,
    pub dashboard: Value,
    pub preferences: Value,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
}

impl From<&AccountRecord> for AccountPublic {
    fn from(r: &AccountRecord) -> Self {
        Self {
            id: r.id.clone(),
            username: r.username.clone(),
            display_name: r.display_name.clone(),
            color: r.color.clone(),
            avatar: r.avatar.clone(),
            role: r.role.clone(),
            dashboard: r.dashboard.clone(),
            preferences: r.preferences.clone(),
            created_at: r.created_at.clone(),
            updated_at: r.updated_at.clone(),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct LoginUserTile {
    pub username: String,
    #[serde(rename = "displayName")]
    pub display_name: String,
    pub color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
}

impl From<&AccountRecord> for LoginUserTile {
    fn from(r: &AccountRecord) -> Self {
        Self {
            username: r.username.clone(),
            display_name: r.display_name.clone(),
            color: r.color.clone(),
            avatar: r.avatar.clone(),
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct AccountsFile {
    #[serde(default)]
    accounts: Vec<AccountRecord>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct SessionRecord {
    pub user_id: String,
    pub expires_at: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct SessionsFile {
    #[serde(default)]
    sessions: HashMap<String, SessionRecord>,
}

fn default_empty_object() -> Value {
    json!({})
}

fn generate_user_id() -> String {
    let ts = Utc::now().timestamp_millis();
    let seq = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("usr_{}_{}", ts, seq)
}

fn generate_session_token() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

fn hash_password(password: &str) -> Result<String, String> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| format!("Wachtwoord hashen mislukt: {}", e))
}

fn verify_password(password: &str, hash: &str) -> bool {
    let Ok(parsed) = PasswordHash::new(hash) else {
        return false;
    };
    Argon2::default()
        .verify_password(password.as_bytes(), &parsed)
        .is_ok()
}

fn sanitize_color(raw: Option<&str>) -> String {
    let trimmed = raw.unwrap_or("").trim();
    if trimmed.starts_with('#')
        && (trimmed.len() == 4 || trimmed.len() == 7)
        && trimmed[1..].chars().all(|c| c.is_ascii_hexdigit())
    {
        trimmed.to_string()
    } else {
        "#f47920".to_string()
    }
}

fn validate_username(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.len() < 2 || trimmed.len() > 32 {
        return Err("Gebruikersnaam moet tussen 2 en 32 tekens zijn.");
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
    {
        return Err("Gebruikersnaam mag alleen letters, cijfers, _, - en . bevatten.");
    }
    Ok(trimmed.to_lowercase())
}

fn validate_password(raw: &str) -> Result<(), &'static str> {
    if raw.len() < 4 || raw.len() > 128 {
        return Err("Wachtwoord moet minimaal 4 tekens lang zijn.");
    }
    Ok(())
}

fn sanitize_role(raw: Option<&str>) -> String {
    match raw.unwrap_or("user").trim().to_lowercase().as_str() {
        "admin" => "admin".to_string(),
        _ => "user".to_string(),
    }
}

fn extract_token(headers: &HeaderMap) -> Option<String> {
    if let Some(auth_val) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
        if let Some(tok) = auth_val.strip_prefix("Bearer ").or_else(|| auth_val.strip_prefix("bearer ")) {
            let trimmed = tok.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    if let Some(cookie_hdr) = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()) {
        for part in cookie_hdr.split(';') {
            let part = part.trim();
            if let Some(val) = part.strip_prefix(&format!("{}=", SESSION_COOKIE_NAME)) {
                let trimmed = val.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
    }
    None
}

fn build_session_cookie(token: &str, max_age_secs: i64) -> HeaderValue {
    let cookie = format!(
        "{}={}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}",
        SESSION_COOKIE_NAME, token, max_age_secs
    );
    HeaderValue::from_str(&cookie).unwrap_or_else(|_| HeaderValue::from_static(""))
}

fn build_clear_cookie() -> HeaderValue {
    HeaderValue::from_static("ichtus_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0")
}

#[derive(Clone)]
pub struct AuthManager {
    accounts_path: PathBuf,
    sessions_path: PathBuf,
    accounts: Arc<RwLock<AccountsFile>>,
    sessions: Arc<RwLock<SessionsFile>>,
}

impl AuthManager {
    pub fn new(data_dir: PathBuf) -> Self {
        let accounts_path = data_dir.join("accounts.json");
        let sessions_path = data_dir.join("sessions.json");

        let loaded_accounts = Self::read_json::<AccountsFile>(&accounts_path).unwrap_or_default();
        let mut loaded_sessions = Self::read_json::<SessionsFile>(&sessions_path).unwrap_or_default();

        // Prune expired sessions on startup
        let now = Utc::now();
        loaded_sessions.sessions.retain(|_, s| {
            DateTime::parse_from_rfc3339(&s.expires_at)
                .map(|dt| dt.with_timezone(&Utc) > now)
                .unwrap_or(false)
        });

        Self {
            accounts_path,
            sessions_path,
            accounts: Arc::new(RwLock::new(loaded_accounts)),
            sessions: Arc::new(RwLock::new(loaded_sessions)),
        }
    }

    fn read_json<T: for<'de> Deserialize<'de>>(path: &PathBuf) -> Option<T> {
        if !path.exists() {
            return None;
        }
        let raw = fs::read_to_string(path).ok()?;
        serde_json::from_str(&raw).ok()
    }

    fn write_json_atomic<T: Serialize>(path: &PathBuf, data: &T) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let json_str = serde_json::to_string_pretty(data).map_err(|e| e.to_string())?;
        let tmp_path = path.with_extension("json.tmp");
        fs::write(&tmp_path, json_str).map_err(|e| e.to_string())?;
        fs::rename(&tmp_path, path).map_err(|e| e.to_string())?;
        Ok(())
    }

    fn create_session(&self, user_id: &str, remember_me: bool) -> Result<(String, i64), String> {
        let ttl_secs = if remember_me {
            30 * 24 * 3600 // 30 days
        } else {
            12 * 3600 // 12 hours
        };
        let token = generate_session_token();
        let expires_at = (Utc::now() + Duration::seconds(ttl_secs))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

        let mut guard = self.sessions.write().unwrap();
        guard.sessions.insert(
            token.clone(),
            SessionRecord {
                user_id: user_id.to_string(),
                expires_at,
            },
        );
        let _ = Self::write_json_atomic(&self.sessions_path, &*guard);
        Ok((token, ttl_secs))
    }

    fn revoke_session(&self, token: &str) {
        let mut guard = self.sessions.write().unwrap();
        if guard.sessions.remove(token).is_some() {
            let _ = Self::write_json_atomic(&self.sessions_path, &*guard);
        }
    }

    fn revoke_user_sessions(&self, user_id: &str) {
        let mut guard = self.sessions.write().unwrap();
        let before = guard.sessions.len();
        guard.sessions.retain(|_, s| s.user_id != user_id);
        if guard.sessions.len() != before {
            let _ = Self::write_json_atomic(&self.sessions_path, &*guard);
        }
    }

    pub fn authenticate(&self, headers: &HeaderMap) -> Option<AccountRecord> {
        let token = extract_token(headers)?;
        let user_id = {
            let mut s_guard = self.sessions.write().unwrap();
            let rec = s_guard.sessions.get(&token)?;
            let valid = DateTime::parse_from_rfc3339(&rec.expires_at)
                .map(|dt| dt.with_timezone(&Utc) > Utc::now())
                .unwrap_or(false);
            if !valid {
                s_guard.sessions.remove(&token);
                let _ = Self::write_json_atomic(&self.sessions_path, &*s_guard);
                return None;
            }
            rec.user_id.clone()
        };

        let a_guard = self.accounts.read().unwrap();
        a_guard.accounts.iter().find(|a| a.id == user_id).cloned()
    }
}

// ── Request Payloads ─────────────────────────────────────────────────────────

#[derive(Deserialize)]
pub struct SetupRequest {
    pub username: String,
    #[serde(rename = "displayName")]
    pub display_name: Option<String>,
    pub password: String,
    pub color: Option<String>,
    pub dashboard: Option<Value>,
    pub preferences: Option<Value>,
}

#[derive(Deserialize)]
pub struct LoginRequest {
    pub username: String,
    pub password: String,
    #[serde(rename = "rememberMe", default = "default_true")]
    pub remember_me: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
pub struct UpdateMeRequest {
    #[serde(rename = "displayName")]
    pub display_name: Option<String>,
    pub color: Option<String>,
    /// None = unchanged; Some("") = reset to initials; Some(val) = emoji/icon or data:image/* (max 128KB)
    pub avatar: Option<String>,
    #[serde(rename = "currentPassword")]
    pub current_password: Option<String>,
    #[serde(rename = "newPassword")]
    pub new_password: Option<String>,
    pub dashboard: Option<Value>,
    pub preferences: Option<Value>,
}

#[derive(Deserialize)]
pub struct AdminCreateUserRequest {
    pub username: String,
    #[serde(rename = "displayName")]
    pub display_name: Option<String>,
    pub password: String,
    pub role: Option<String>,
    pub color: Option<String>,
}

#[derive(Deserialize)]
pub struct AdminUpdateUserRequest {
    #[serde(rename = "displayName")]
    pub display_name: Option<String>,
    pub role: Option<String>,
    pub color: Option<String>,
    pub avatar: Option<String>,
    pub password: Option<String>,
}

// ── Handlers ─────────────────────────────────────────────────────────────────

/// `GET /api/auth/status`
pub async fn auth_status_handler(
    State(state): State<ServerState>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let setup_required = {
        let guard = state.auth_manager.accounts.read().unwrap();
        guard.accounts.is_empty()
    };

    if setup_required {
        return Json(json!({
            "success": true,
            "setupRequired": true,
            "authenticated": false,
            "user": null,
        }));
    }

    match state.auth_manager.authenticate(&headers) {
        Some(acc) => Json(json!({
            "success": true,
            "setupRequired": false,
            "authenticated": true,
            "user": AccountPublic::from(&acc),
        })),
        None => {
            let tiles: Vec<LoginUserTile> = {
                let guard = state.auth_manager.accounts.read().unwrap();
                guard.accounts.iter().map(LoginUserTile::from).collect()
            };
            Json(json!({
                "success": true,
                "setupRequired": false,
                "authenticated": false,
                "user": null,
                "loginUsers": tiles,
            }))
        }
    }
}

/// `POST /api/auth/setup` — Creates the very first Admin account when no accounts exist yet.
pub async fn auth_setup_handler(
    State(state): State<ServerState>,
    Json(body): Json<SetupRequest>,
) -> Response {
    {
        let guard = state.auth_manager.accounts.read().unwrap();
        if !guard.accounts.is_empty() {
            return (
                StatusCode::CONFLICT,
                Json(json!({
                    "success": false,
                    "error": "Er bestaat al een admin-account. Log in om door te gaan."
                })),
            )
                .into_response();
        }
    }

    let username = match validate_username(&body.username) {
        Ok(u) => u,
        Err(msg) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "success": false, "error": msg })),
            )
                .into_response();
        }
    };

    if let Err(msg) = validate_password(&body.password) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "error": msg })),
        )
            .into_response();
    }

    let display_name = body
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&username)
        .chars()
        .take(40)
        .collect::<String>();

    let password_hash = match hash_password(&body.password) {
        Ok(h) => h,
        Err(err) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "error": err })),
            )
                .into_response();
        }
    };

    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let record = AccountRecord {
        id: generate_user_id(),
        username,
        display_name,
        color: sanitize_color(body.color.as_deref()),
        avatar: None,
        role: "admin".to_string(),
        password_hash,
        dashboard: body.dashboard.filter(|v| v.is_object()).unwrap_or_else(|| json!({})),
        preferences: body.preferences.filter(|v| v.is_object()).unwrap_or_else(|| json!({})),
        created_at: now.clone(),
        updated_at: now,
    };

    let user_id = record.id.clone();
    let public_user = AccountPublic::from(&record);

    {
        let mut guard = state.auth_manager.accounts.write().unwrap();
        if !guard.accounts.is_empty() {
            return (
                StatusCode::CONFLICT,
                Json(json!({ "success": false, "error": "Setup is al voltooid." })),
            )
                .into_response();
        }
        guard.accounts.push(record);
        if let Err(err) = AuthManager::write_json_atomic(&state.auth_manager.accounts_path, &*guard) {
            guard.accounts.pop();
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "error": format!("Opslaan mislukt: {}", err) })),
            )
                .into_response();
        }
    }

    let (token, ttl) = match state.auth_manager.create_session(&user_id, true) {
        Ok(res) => res,
        Err(err) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "error": err })),
            )
                .into_response();
        }
    };

    let mut resp = (
        StatusCode::CREATED,
        Json(json!({
            "success": true,
            "token": token,
            "user": public_user,
        })),
    )
        .into_response();
    resp.headers_mut()
        .insert(header::SET_COOKIE, build_session_cookie(&token, ttl));
    resp
}

/// `POST /api/auth/login`
pub async fn auth_login_handler(
    State(state): State<ServerState>,
    Json(body): Json<LoginRequest>,
) -> Response {
    let uname = body.username.trim().to_lowercase();
    let account = {
        let guard = state.auth_manager.accounts.read().unwrap();
        guard
            .accounts
            .iter()
            .find(|a| a.username == uname)
            .cloned()
    };

    let Some(acc) = account else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "success": false,
                "error": "Onjuiste gebruikersnaam of wachtwoord."
            })),
        )
            .into_response();
    };

    if !verify_password(&body.password, &acc.password_hash) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "success": false,
                "error": "Onjuiste gebruikersnaam of wachtwoord."
            })),
        )
            .into_response();
    }

    let (token, ttl) = match state.auth_manager.create_session(&acc.id, body.remember_me) {
        Ok(res) => res,
        Err(err) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "error": err })),
            )
                .into_response();
        }
    };

    let mut resp = Json(json!({
        "success": true,
        "token": token,
        "user": AccountPublic::from(&acc),
    }))
    .into_response();
    resp.headers_mut()
        .insert(header::SET_COOKIE, build_session_cookie(&token, ttl));
    resp
}

/// `POST /api/auth/logout`
pub async fn auth_logout_handler(
    State(state): State<ServerState>,
    headers: HeaderMap,
) -> Response {
    if let Some(token) = extract_token(&headers) {
        state.auth_manager.revoke_session(&token);
    }
    let mut resp = Json(json!({ "success": true })).into_response();
    resp.headers_mut()
        .insert(header::SET_COOKIE, build_clear_cookie());
    resp
}

/// `PUT /api/auth/me` — Authenticated user updates their own profile, dashboard, preferences, or password.
pub async fn auth_update_me_handler(
    State(state): State<ServerState>,
    headers: HeaderMap,
    Json(body): Json<UpdateMeRequest>,
) -> Response {
    let Some(current_user) = state.auth_manager.authenticate(&headers) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "success": false, "error": "Niet ingelogd." })),
        )
            .into_response();
    };

    // Optional password change requires currentPassword verification
    let new_hash = if let Some(ref new_pw) = body.new_password {
        if !new_pw.is_empty() {
            let cur_pw = body.current_password.as_deref().unwrap_or("");
            if !verify_password(cur_pw, &current_user.password_hash) {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "success": false, "error": "Huidig wachtwoord is onjuist." })),
                )
                    .into_response();
            }
            if let Err(msg) = validate_password(new_pw) {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "success": false, "error": msg })),
                )
                    .into_response();
            }
            match hash_password(new_pw) {
                Ok(h) => Some(h),
                Err(err) => {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({ "success": false, "error": err })),
                    )
                        .into_response();
                }
            }
        } else {
            None
        }
    } else {
        None
    };

    let updated_public = {
        let mut guard = state.auth_manager.accounts.write().unwrap();
        let Some(pos) = guard.accounts.iter().position(|a| a.id == current_user.id) else {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "success": false, "error": "Account niet gevonden." })),
            )
                .into_response();
        };

        let backup = guard.accounts[pos].clone();
        {
            let target = &mut guard.accounts[pos];
            if let Some(ref dn) = body.display_name {
                let trimmed = dn.trim();
                if !trimmed.is_empty() && trimmed.chars().count() <= 40 {
                    target.display_name = trimmed.to_string();
                }
            }
            if let Some(ref c) = body.color {
                target.color = sanitize_color(Some(c.as_str()));
            }
            if let Some(ref av) = body.avatar {
                let trimmed = av.trim();
                if trimmed.is_empty() {
                    target.avatar = None;
                } else if trimmed.len() <= 131_072
                    && (trimmed.starts_with("data:image/") || trimmed.chars().count() <= 8)
                {
                    target.avatar = Some(trimmed.to_string());
                }
            }
            if let Some(h) = new_hash {
                target.password_hash = h;
            }
            if let Some(dash) = body.dashboard {
                if dash.is_object() {
                    target.dashboard = dash;
                }
            }
            if let Some(prefs) = body.preferences {
                if prefs.is_object() {
                    target.preferences = prefs;
                }
            }
            target.updated_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        }

        if let Err(err) = AuthManager::write_json_atomic(&state.auth_manager.accounts_path, &*guard) {
            guard.accounts[pos] = backup;
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "error": format!("Opslaan mislukt: {}", err) })),
            )
                .into_response();
        }
        AccountPublic::from(&guard.accounts[pos])
    };

    Json(json!({
        "success": true,
        "user": updated_public,
    }))
    .into_response()
}

// ── Admin-only User Management Handlers ──────────────────────────────────────

fn require_admin(state: &ServerState, headers: &HeaderMap) -> Result<AccountRecord, Response> {
    let Some(acc) = state.auth_manager.authenticate(headers) else {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "success": false, "error": "Niet ingelogd." })),
        )
            .into_response());
    };
    if acc.role != "admin" {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({ "success": false, "error": "Alleen admins mogen accounts beheren." })),
        )
            .into_response());
    }
    Ok(acc)
}

/// `GET /api/auth/users` (Admin only)
pub async fn admin_list_users_handler(
    State(state): State<ServerState>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = require_admin(&state, &headers) {
        return resp;
    }
    let guard = state.auth_manager.accounts.read().unwrap();
    let users: Vec<AccountPublic> = guard.accounts.iter().map(AccountPublic::from).collect();
    Json(json!({
        "success": true,
        "users": users,
    }))
    .into_response()
}

/// `POST /api/auth/users` (Admin only)
pub async fn admin_create_user_handler(
    State(state): State<ServerState>,
    headers: HeaderMap,
    Json(body): Json<AdminCreateUserRequest>,
) -> Response {
    if let Err(resp) = require_admin(&state, &headers) {
        return resp;
    }

    let username = match validate_username(&body.username) {
        Ok(u) => u,
        Err(msg) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "success": false, "error": msg })),
            )
                .into_response();
        }
    };

    if let Err(msg) = validate_password(&body.password) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "error": msg })),
        )
            .into_response();
    }

    let display_name = body
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&username)
        .chars()
        .take(40)
        .collect::<String>();

    let password_hash = match hash_password(&body.password) {
        Ok(h) => h,
        Err(err) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "error": err })),
            )
                .into_response();
        }
    };

    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let record = AccountRecord {
        id: generate_user_id(),
        username: username.clone(),
        display_name,
        color: sanitize_color(body.color.as_deref()),
        avatar: None,
        role: sanitize_role(body.role.as_deref()),
        password_hash,
        dashboard: json!({}),
        preferences: json!({}),
        created_at: now.clone(),
        updated_at: now,
    };

    let public_user = AccountPublic::from(&record);

    {
        let mut guard = state.auth_manager.accounts.write().unwrap();
        if guard.accounts.iter().any(|a| a.username == username) {
            return (
                StatusCode::CONFLICT,
                Json(json!({ "success": false, "error": "Deze gebruikersnaam bestaat al." })),
            )
                .into_response();
        }
        guard.accounts.push(record);
        if let Err(err) = AuthManager::write_json_atomic(&state.auth_manager.accounts_path, &*guard) {
            guard.accounts.pop();
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "error": format!("Opslaan mislukt: {}", err) })),
            )
                .into_response();
        }
    }

    (
        StatusCode::CREATED,
        Json(json!({
            "success": true,
            "user": public_user,
        })),
    )
        .into_response()
}

/// `PUT /api/auth/users/{id}` (Admin only)
pub async fn admin_update_user_handler(
    State(state): State<ServerState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<AdminUpdateUserRequest>,
) -> Response {
    if let Err(resp) = require_admin(&state, &headers) {
        return resp;
    }

    let new_hash = if let Some(ref pw) = body.password {
        if !pw.is_empty() {
            if let Err(msg) = validate_password(pw) {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "success": false, "error": msg })),
                )
                    .into_response();
            }
            match hash_password(pw) {
                Ok(h) => Some(h),
                Err(err) => {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({ "success": false, "error": err })),
                    )
                        .into_response();
                }
            }
        } else {
            None
        }
    } else {
        None
    };

    let updated_public = {
        let mut guard = state.auth_manager.accounts.write().unwrap();
        let Some(pos) = guard.accounts.iter().position(|a| a.id == id) else {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "success": false, "error": "Gebruiker niet gevonden." })),
            )
                .into_response();
        };

        // Prevent demoting the last remaining admin
        if let Some(ref new_role) = body.role {
            let sanitized = sanitize_role(Some(new_role.as_str()));
            if guard.accounts[pos].role == "admin" && sanitized != "admin" {
                let admin_count = guard.accounts.iter().filter(|a| a.role == "admin").count();
                if admin_count <= 1 {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "success": false, "error": "Er moet minimaal één admin overblijven." })),
                    )
                        .into_response();
                }
            }
        }

        let backup = guard.accounts[pos].clone();
        {
            let target = &mut guard.accounts[pos];
            if let Some(ref dn) = body.display_name {
                let trimmed = dn.trim();
                if !trimmed.is_empty() && trimmed.chars().count() <= 40 {
                    target.display_name = trimmed.to_string();
                }
            }
            if let Some(ref r) = body.role {
                target.role = sanitize_role(Some(r.as_str()));
            }
            if let Some(ref c) = body.color {
                target.color = sanitize_color(Some(c.as_str()));
            }
            if let Some(ref av) = body.avatar {
                let trimmed = av.trim();
                if trimmed.is_empty() {
                    target.avatar = None;
                } else if trimmed.len() <= 131_072
                    && (trimmed.starts_with("data:image/") || trimmed.chars().count() <= 8)
                {
                    target.avatar = Some(trimmed.to_string());
                }
            }
            if let Some(h) = new_hash {
                target.password_hash = h;
            }
            target.updated_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        }

        if let Err(err) = AuthManager::write_json_atomic(&state.auth_manager.accounts_path, &*guard) {
            guard.accounts[pos] = backup;
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "error": format!("Opslaan mislukt: {}", err) })),
            )
                .into_response();
        }
        AccountPublic::from(&guard.accounts[pos])
    };

    Json(json!({
        "success": true,
        "user": updated_public,
    }))
    .into_response()
}

/// `DELETE /api/auth/users/{id}` (Admin only)
pub async fn admin_delete_user_handler(
    State(state): State<ServerState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let admin = match require_admin(&state, &headers) {
        Ok(a) => a,
        Err(resp) => return resp,
    };

    if admin.id == id {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "error": "Je kunt je eigen account niet verwijderen." })),
        )
            .into_response();
    }

    {
        let mut guard = state.auth_manager.accounts.write().unwrap();
        let Some(pos) = guard.accounts.iter().position(|a| a.id == id) else {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "success": false, "error": "Gebruiker niet gevonden." })),
            )
                .into_response();
        };

        if guard.accounts[pos].role == "admin" {
            let admin_count = guard.accounts.iter().filter(|a| a.role == "admin").count();
            if admin_count <= 1 {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "success": false, "error": "De laatste admin kan niet worden verwijderd." })),
                )
                    .into_response();
            }
        }

        let removed = guard.accounts.remove(pos);
        if let Err(err) = AuthManager::write_json_atomic(&state.auth_manager.accounts_path, &*guard) {
            guard.accounts.insert(pos, removed);
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "success": false, "error": format!("Verwijderen mislukt: {}", err) })),
            )
                .into_response();
        }
    }

    state.auth_manager.revoke_user_sessions(&id);
    Json(json!({ "success": true })).into_response()
}
