use genai_gateway::auth::{AuthManager, Credentials};
use genai_gateway::autostart;
use genai_gateway::config::{ConfigStore, GatewayConfig};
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

#[tauri::command]
fn configured_port() -> Result<u16, String> {
    ConfigStore::new()
        .and_then(|store| store.load())
        .map(|config| config.port)
        .map_err(|error| error.to_string())
}

async fn local_request(command: &str, method: reqwest::Method) -> Result<Value, String> {
    request_at(configured_port()?, command, method).await
}

async fn request_at(port: u16, command: &str, method: reqwest::Method) -> Result<Value, String> {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    if CLIENT.get().is_none() {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .pool_max_idle_per_host(1)
            .build()
            .map_err(|e| e.to_string())?;
        let _ = CLIENT.set(client);
    }
    let client = CLIENT.get().expect("local client initialized");
    let url = format!("http://127.0.0.1:{port}/internal/{command}");
    let response = client
        .request(method, url)
        .timeout(Duration::from_secs(if command == "connect" {
            210
        } else {
            4
        }))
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
    if matches!(command, "status" | "status?usage=0")
        && (value["service"] != "genai-login"
            || value["port"] != port
            || !value["listening"].as_bool().unwrap_or(false)
            || !value["auth"].is_object())
    {
        return Err("Gateway port already in use".into());
    }
    Ok(value)
}

fn start_gateway(app: &tauri::AppHandle, port: u16, auto_connect: bool) -> Result<Child, String> {
    let gateway = gateway_binary_candidates(app)
        .into_iter()
        .find(|p| p.is_file())
        .ok_or("找不到网关程序，请完整解压。")?;
    let mut command = Command::new(gateway);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command.env_remove("GENAI_LOGIN_PORT").args([
        "--port",
        &port.to_string(),
        "serve",
        "--background",
    ]);
    if auto_connect {
        command.arg("--auto-connect");
    }
    command.spawn().map_err(|_| "无法启动网关程序。".into())
}

#[tauri::command]
async fn set_port(app: tauri::AppHandle, port: u16) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let owned = app.state::<OwnedGateway>();
        let store = ConfigStore::new().map_err(|_| "无法打开配置目录。")?;
        switch_port(&owned, &store, port, || start_gateway(&app, port, false))
    })
    .await
    .map_err(|_| "无法切换端口。")?
}

fn switch_port(
    owned: &OwnedGateway,
    store: &ConfigStore,
    port: u16,
    launch: impl FnOnce() -> Result<Child, String>,
) -> Result<(), String> {
    let mut active = owned.0.try_lock().map_err(|_| "端口正在切换。")?;
    let mut config = store.load().map_err(|_| "无法读取网关配置。")?;
    config.port = port;
    config
        .validate()
        .map_err(|_| "请输入 1024 到 65535 之间的整数。")?;
    std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port))
        .map_err(|_| format!("端口 {port} 已占用或不可用，请换一个端口。"))?;
    let mut candidate = launch()?;
    let result = (|| {
        let deadline = std::time::Instant::now() + Duration::from_secs(6);
        while std::time::Instant::now() < deadline {
            if !matches!(candidate.try_wait(), Ok(None)) {
                break;
            }
            let status =
                tauri::async_runtime::block_on(request_at(port, "status", reqwest::Method::GET));
            if status.is_ok_and(|value| value["pid"] == candidate.id()) {
                return store
                    .save(&config)
                    .map_err(|_| "无法保存设置，原端口已保留。".to_string());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        Err("新网关未就绪，原端口已保留。".to_string())
    })();
    if let Err(error) = result {
        let _ = candidate.kill();
        let _ = candidate.wait();
        return Err(error);
    }
    if let Some(mut old) = active.replace(candidate) {
        let _ = old.kill();
        let _ = old.wait();
    }
    Ok(())
}

#[test]
#[ignore = "requires GENAI_TEST_GATEWAY pointing to the packaged sidecar"]
fn port_change_preserves_listener_on_conflict() {
    use genai_gateway::config::AppPaths;
    use std::net::TcpListener;
    let gateway = std::env::var_os("GENAI_TEST_GATEWAY")
        .expect("set GENAI_TEST_GATEWAY to the built sidecar");
    let dir = std::env::temp_dir().join(format!("genai-port-test-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let store = ConfigStore {
        paths: AppPaths {
            config_file: dir.join("config.json"),
            history_dir: dir.join("usage"),
            data_dir: dir.clone(),
        },
    };
    let owned = OwnedGateway::default();
    let occupied = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let free_port = || {
        TcpListener::bind(("127.0.0.1", 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    };
    let change = |port: u16| {
        switch_port(&owned, &store, port, || {
            Command::new(&gateway)
                .args(["--port", &port.to_string(), "serve", "--background"])
                .spawn()
                .map_err(|e| e.to_string())
        })
    };
    let first = free_port();
    change(first).unwrap();
    assert!(change(occupied.local_addr().unwrap().port()).is_err());
    assert_eq!(store.load().unwrap().port, first);
    assert!(
        tauri::async_runtime::block_on(request_at(first, "status", reqwest::Method::GET)).is_ok()
    );
    let second = free_port();
    change(second).unwrap();
    assert_eq!(store.load().unwrap().port, second);
    assert!(TcpListener::bind(("127.0.0.1", first)).is_ok());
    owned.stop();
    std::fs::remove_file(store.paths.config_file).unwrap();
    std::fs::remove_dir(store.paths.history_dir).unwrap();
    std::fs::remove_dir(dir).unwrap();
}

#[tauri::command]
async fn gateway_status(include_usage: Option<bool>) -> Result<Value, String> {
    let config = ConfigStore::new()
        .and_then(|store| store.load())
        .map_err(|_| "无法读取启动设置。")?;
    let command = if include_usage == Some(false) {
        "status?usage=0"
    } else {
        "status"
    };
    let mut status = request_at(config.port, command, reqwest::Method::GET).await?;
    status["autoConnect"] = config.auto_connect.into();
    status["silentStartup"] = config.silent_startup.into();
    Ok(status)
}

fn save_preference(
    owned: &OwnedGateway,
    update: impl FnOnce(&mut GatewayConfig),
) -> Result<u16, String> {
    let _guard = owned.0.try_lock().map_err(|_| "端口正在切换。")?;
    let store = ConfigStore::new().map_err(|_| "无法读取配置目录。")?;
    let mut config = store.load().map_err(|_| "无法读取网关配置。")?;
    update(&mut config);
    store.save(&config).map_err(|_| "无法保存设置。")?;
    Ok(config.port)
}

#[tauri::command]
fn set_auto_connect(enabled: bool, owned: tauri::State<'_, OwnedGateway>) -> Result<(), String> {
    save_preference(&owned, |config| config.auto_connect = enabled).map(|_| ())
}

#[tauri::command]
fn set_silent_startup(enabled: bool, owned: tauri::State<'_, OwnedGateway>) -> Result<(), String> {
    save_preference(&owned, |config| config.silent_startup = enabled).map(|_| ())
}

#[tauri::command]
async fn set_idle_minutes(
    minutes: u16,
    owned: tauri::State<'_, OwnedGateway>,
) -> Result<(), String> {
    let port = save_preference(&owned, |config| config.idle_minutes = minutes)?;
    match request_at(port, "reload-idle", reqwest::Method::POST).await {
        Ok(status) if status["idleMinutes"] == minutes => Ok(()),
        _ => Err("restart_required".into()),
    }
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

#[cfg(windows)]
fn portable_cache(directory: &std::path::Path, home: &std::path::Path) -> Option<PathBuf> {
    // Never create a shared WebView profile next to a system-wide installation.
    let resolved = directory.canonicalize().ok()?;
    if !resolved.starts_with(home.canonicalize().ok()?)
        || !directory.join("genai-login-gateway.exe").is_file()
    {
        return None;
    }
    let cache = directory.join("WebView2Cache");
    std::fs::create_dir_all(&cache).ok()?;
    // Reject pre-existing junctions or symlinks pointing elsewhere.
    (cache.canonicalize().ok()? == resolved.join("WebView2Cache")).then_some(cache)
}

#[cfg(windows)]
#[test]
fn portable_cache_is_scoped_to_the_users_own_copy() {
    let root = std::env::temp_dir().join(format!("genai-cache-test-{}", std::process::id()));
    let home = root.join("user");
    let gateway = root.join("genai-login-gateway.exe");
    std::fs::create_dir(&root).unwrap();
    std::fs::create_dir(&home).unwrap();
    assert_eq!(portable_cache(&root, &root), None);
    std::fs::write(&gateway, []).unwrap();
    assert_eq!(portable_cache(&root, &home), None);
    let cache = root.join("WebView2Cache");
    assert!(!cache.exists());
    let profile = Some((root.as_path(), root.as_path()));
    let normal = open_dashboard(&home, profile, Ok::<_, &str>).unwrap();
    assert_eq!(normal, home.join("dashboard"));
    assert!(!cache.exists());
    let fallback = open_dashboard(&home, profile, |path| {
        if path == normal {
            Err("busy")
        } else {
            Ok(path)
        }
    })
    .unwrap();
    assert_eq!(fallback, cache);
    let initialized = cache.join("EBWebView");
    std::fs::create_dir(&initialized).unwrap();
    // Next startup must skip the failed default profile altogether.
    assert_eq!(
        open_dashboard(&home, profile, Ok::<_, &str>),
        Ok(cache.clone())
    );
    let rejected = Some((root.as_path(), home.as_path()));
    assert_eq!(open_dashboard(&home, rejected, Ok::<_, &str>), Ok(normal));
    std::fs::remove_dir(initialized).unwrap();
    for _ in 0..2 {
        assert_eq!(portable_cache(&root, &root).as_ref(), Some(&cache));
    }
    std::fs::remove_dir(cache).unwrap();
    std::fs::remove_file(gateway).unwrap();
    std::fs::remove_dir(home).unwrap();
    std::fs::remove_dir(root).unwrap();
}

#[cfg(windows)]
fn open_dashboard<T, E: std::fmt::Display>(
    root: &std::path::Path,
    portable: Option<(&std::path::Path, &std::path::Path)>,
    mut open: impl FnMut(PathBuf) -> Result<T, E>,
) -> Result<T, E> {
    let primary = root.join("dashboard");
    let spare = root.join("dashboard-spare");
    // A previously used fallback saves an entire failed WebView2 startup.
    // Never create a portable profile on a normal first launch.
    let existing = portable
        .filter(|(dir, _)| dir.join("WebView2Cache/EBWebView").is_dir())
        .and_then(|(dir, home)| portable_cache(dir, home))
        .or_else(|| spare.join("EBWebView").is_dir().then(|| spare.clone()));
    if let Some(profile) = existing {
        return open(profile).or_else(|_| open(primary));
    }
    open(primary).or_else(|error| {
        eprintln!("Unable to open default dashboard profile: {error}");
        open(
            portable
                .and_then(|(dir, home)| portable_cache(dir, home))
                .unwrap_or(spare),
        )
    })
}

fn create_main(app: &tauri::AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    let builder = || -> tauri::Result<_> {
        // Keep both the native window and any failed creation attempt hidden.
        // Reveal on the first completed navigation without blocking on login.
        let reveal = std::sync::Once::new();
        Ok(
            tauri::WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?
                .on_page_load(move |window, page| {
                    if page.event() == tauri::webview::PageLoadEvent::Finished
                        && page.url().scheme() != "about"
                    {
                        reveal.call_once(|| {
                            if let Err(error) = window.show().and_then(|_| window.set_focus()) {
                                report_window_error(&error);
                            }
                        });
                    }
                }),
        )
    };
    #[cfg(not(windows))]
    return builder()?.build();

    #[cfg(windows)]
    {
        let root = app.path().app_local_data_dir()?;
        let exe = std::env::current_exe().ok();
        let home = app.path().home_dir().ok();
        let portable = exe.as_deref().and_then(|p| p.parent()).zip(home.as_deref());
        open_dashboard(&root, portable, |path| {
            builder()?.data_directory(path).build()
        })
    }
}

fn report_window_error(error: &tauri::Error) {
    eprintln!("Unable to open gateway window: {error}");
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
        let message: Vec<u16> = format!(
            "无法打开 GENAI Login 窗口。请确认 Microsoft Edge WebView2 已安装，应用缓存目录可写，或将便携包完整解压到个人目录后重试。\n\n{error}\0"
        ).encode_utf16().collect();
        // SAFETY: both UTF-16 strings are NUL terminated and outlive this synchronous call.
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                message.as_ptr(),
                windows_sys::core::w!("GENAI Login"),
                MB_OK | MB_ICONERROR,
            );
        }
    }
}

fn show_main(app: &tauri::AppHandle) -> tauri::Result<()> {
    let Some(window) = app.get_webview_window("main") else {
        return create_main(app).map(|_| ());
    };
    if !window.is_visible()? {
        window.show()?;
    }
    if window.is_minimized()? {
        window.unminimize()?;
    }
    window.set_focus()
}

fn restore_main(app: &tauri::AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Err(error) = show_main(&handle) {
            report_window_error(&error);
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

// Reopening shortly after close should not have to bootstrap WebView2 again.
// Release the hidden WebView after the grace period without stopping the listener.
fn close_to_tray(window: &tauri::Window) {
    use std::sync::atomic::{AtomicU64, Ordering};
    static CLOSE_COUNT: AtomicU64 = AtomicU64::new(0);
    let generation = CLOSE_COUNT.fetch_add(1, Ordering::Relaxed) + 1;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(15)).await;
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if generation == CLOSE_COUNT.load(Ordering::Relaxed) {
                if let Some(window) = handle.get_webview_window("main") {
                    if matches!(window.is_visible(), Ok(false)) {
                        let _ = window.destroy();
                    }
                }
            }
        });
    });
}

fn launch_hidden(forced: bool, config: Option<&GatewayConfig>) -> bool {
    forced || config.is_some_and(|cfg| cfg.silent_startup)
}

#[test]
fn startup_options_are_independent() {
    let mut config = GatewayConfig::default();
    assert!(!launch_hidden(false, Some(&config)));
    assert!(launch_hidden(true, None));
    for autostart in [false, true] {
        for auto_connect in [false, true] {
            for silent in [false, true] {
                config.autostart = autostart;
                config.auto_connect = auto_connect;
                config.silent_startup = silent;
                assert_eq!(launch_hidden(false, Some(&config)), silent);
                assert!(launch_hidden(true, Some(&config)));
            }
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Keep a small I/O runtime even on workstations with many logical cores.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("desktop runtime");
    tauri::async_runtime::set(runtime.handle().clone());
    let owned = OwnedGateway::default();
    let background = std::env::args().any(|argument| argument == "--background");
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if args.iter().any(|s| s == "--quit") {
                app.exit(0);
            } else if !args
                .iter()
                .any(|s| s == "--background" || s == "--autostart")
            {
                restore_main(app);
            }
        }))
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" && window.hide().is_ok() {
                    api.prevent_close();
                    close_to_tray(window);
                }
            }
        })
        .setup(move |app| {
            if std::env::args().any(|s| s == "--quit") {
                app.handle().exit(0);
                return Ok(());
            }
            let open = MenuItem::with_id(app, "open", "打开 GENAI Login", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出网关", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quit])?;
            let mut tray = TrayIconBuilder::with_id("genai-login")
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
            let icon = tray.build(app)?;
            icon.set_visible(true)?;
            let config = ConfigStore::new().and_then(|store| store.load()).ok();
            let hidden = launch_hidden(background, config.as_ref());
            if let Some(config) = config {
                let port = config.port;
                if std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).is_ok() {
                    if let Ok(child) = start_gateway(app.handle(), port, config.auto_connect) {
                        *owned.0.lock().unwrap() = Some(child);
                    }
                }
            }
            if !hidden {
                if let Err(error) = show_main(app.handle()) {
                    // Propagating a setup error would panic inside Tauri. Only
                    // stop a sidecar created by this instance, never an external one.
                    owned.stop();
                    report_window_error(&error);
                    app.handle().exit(1);
                    return Ok(());
                }
            }
            app.manage(owned);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            configured_port,
            set_port,
            gateway_status,
            connect_gateway,
            disconnect_gateway,
            save_credentials,
            set_autostart,
            set_auto_connect,
            set_silent_startup,
            set_idle_minutes,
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
