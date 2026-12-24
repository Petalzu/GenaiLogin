use genai_gateway::auth::{AuthManager, Credentials};
use genai_gateway::autostart;
use genai_gateway::config::ConfigStore;
use serde_json::Value;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::Duration;
use tauri::Manager;

#[derive(Default)]
struct OwnedGateway(Mutex<Option<Child>>);

impl OwnedGateway {
    fn stop(&self) {
        if let Ok(mut guard) = self.0.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

impl Drop for OwnedGateway {
    fn drop(&mut self) {
        self.stop();
    }
}

fn configured_port() -> Result<u16, String> {
    ConfigStore::new()
        .and_then(|store| store.load())
        .map(|config| config.port)
        .map_err(|error| error.to_string())
}

async fn local_request(command: &str, method: reqwest::Method) -> Result<Value, String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(if command == "connect" {
            210
        } else {
            4
        }))
        .build()
        .map_err(|e| e.to_string())?;
    let port = configured_port()?;
    let url = format!("http://127.0.0.1:{port}/internal/{command}");
    let response = client
        .request(method, url)
        .header("Authorization", "Bearer local-browser-session")
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let status = response.status();
    let body = response.text().await.map_err(|error| error.to_string())?;
    let value =
        serde_json::from_str(&body).unwrap_or_else(|_| serde_json::json!({ "message": body }));
    if !status.is_success() {
        return Err(value.to_string());
    }
    if command == "status"
        && (value["service"] != "genai-login"
            || value["port"] != port
            || !value["listening"].as_bool().unwrap_or(false)
            || !value["auth"].is_object())
    {
        return Err("Gateway port already in use".into());
    }
    Ok(value)
}

#[tauri::command]
async fn gateway_status() -> Result<Value, String> {
    local_request("status", reqwest::Method::GET).await
}

#[tauri::command]
async fn connect_gateway() -> Result<Value, String> {
    local_request("connect", reqwest::Method::POST).await
}

#[tauri::command]
async fn disconnect_gateway() -> Result<Value, String> {
    local_request("disconnect", reqwest::Method::POST).await
}

#[tauri::command]
async fn save_credentials(username: String, password: String) -> Result<(), String> {
    if username.trim().is_empty() || password.is_empty() {
        return Err("用户名和密码不能为空".to_owned());
    }
    local_request("disconnect", reqwest::Method::POST).await?;
    let store = ConfigStore::new().map_err(|error| error.to_string())?;
    let config = store.load().map_err(|error| error.to_string())?;
    let client = reqwest::Client::builder()
        .build()
        .map_err(|error| error.to_string())?;
    let manager = AuthManager::new(client, store.paths, config.upstream_origin)
        .map_err(|error| error.to_string())?;
    manager
        .save_credentials(Credentials { username, password })
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn set_autostart(enabled: bool) -> Result<bool, String> {
    autostart::set_enabled(enabled).map_err(|error| error.to_string())?;
    Ok(enabled)
}

fn gateway_binary_candidates(app: &tauri::AppHandle) -> Vec<PathBuf> {
    let filename = if cfg!(windows) {
        "genai-login-gateway.exe"
    } else {
        "genai-login-gateway"
    };
    let mut candidates = Vec::new();
    if let Ok(current) = std::env::current_exe() {
        if let Some(parent) = current.parent() {
            candidates.push(parent.join(filename));
            candidates.push(parent.join("resources").join(filename));
        }
    }
    #[cfg(debug_assertions)]
    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("target")
            .join("debug")
            .join(filename),
    );
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join(filename));
    }
    candidates
}

fn show_main(app: &tauri::AppHandle) -> tauri::Result<()> {
    let window = match app.get_webview_window("main") {
        Some(window) => window,
        None => {
            tauri::WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?.build()?
        }
    };
    window.show()?;
    window.unminimize()?;
    window.set_focus()
}

fn restore_main(app: &tauri::AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Err(error) = show_main(&handle) {
            eprintln!("Unable to open gateway window: {error}");
        }
    });
}

#[tauri::command]
fn window_control(window: tauri::Window, action: &str) -> Result<(), String> {
    match action {
        "drag" => window.start_dragging(),
        "minimize" => window.minimize(),
        "maximize" if window.is_maximized().map_err(|e| e.to_string())? => window.unmaximize(),
        "maximize" => window.maximize(),
        "close" => window.close(),
        _ => return Err("Unsupported window command".into()),
    }
    .map_err(|error| error.to_string())
}

#[tauri::command]
fn quit_gateway(app: tauri::AppHandle) {
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let owned = OwnedGateway::default();
    let background = std::env::args().any(|argument| argument == "--background");
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if args.iter().any(|s| s == "--quit") {
                app.exit(0);
            } else if !args.iter().any(|s| s == "--background") {
                restore_main(app);
            }
        }))
        .setup(move |app| {
            if std::env::args().any(|s| s == "--quit") {
                app.handle().exit(0);
                return Ok(());
            }
            let open = MenuItem::with_id(app, "open", "打开 GENAI Login", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出网关", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quit])?;
            let mut tray = TrayIconBuilder::new()
                .tooltip("GENAI Login · 本地网关")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => restore_main(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        restore_main(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            let addr = configured_port().map(|port| (std::net::Ipv4Addr::LOCALHOST, port));
            if let Ok(addr) = addr {
                if std::net::TcpListener::bind(addr).is_ok() {
                    if let Some(gateway) = gateway_binary_candidates(app.handle())
                        .into_iter()
                        .find(|p| p.is_file())
                    {
                        let mut command = Command::new(gateway);
                        #[cfg(windows)]
                        {
                            use std::os::windows::process::CommandExt;
                            command.creation_flags(0x08000000);
                        }
                        command.env_remove("GENAI_LOGIN_PORT");
                        if let Ok(child) = command.args(["serve", "--background"]).spawn() {
                            *owned.0.lock().unwrap() = Some(child);
                        }
                    }
                }
            }
            app.manage(owned);
            if !background {
                show_main(app.handle())?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            gateway_status,
            connect_gateway,
            disconnect_gateway,
            save_credentials,
            set_autostart,
            quit_gateway,
            window_control
        ])
        .build(tauri::generate_context!())
        .expect("error while building GENAI Login GUI")
        .run(|app, event| {
            // Closing the last window releases the WebView. Only explicit quit stops the server.
            if let tauri::RunEvent::ExitRequested {
                code: None,
                ref api,
                ..
            } = event
            {
                api.prevent_exit();
            }
            if let tauri::RunEvent::Exit = event {
                if let Some(owned) = app.try_state::<OwnedGateway>() {
                    owned.stop();
                }
            }
        });
}
