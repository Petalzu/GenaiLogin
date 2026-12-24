pub mod auth;
pub mod autostart;
pub mod config;
pub mod server;
pub mod stats;

pub const SERVICE_NAME: &str = "genai-login";
pub const COMPATIBILITY_KEY: &str = "local-browser-session";
pub const DEFAULT_PORT: u16 = 58_379;
pub const UPSTREAM_ORIGIN: &str = "https://chat.genai.um.edu.mo";
