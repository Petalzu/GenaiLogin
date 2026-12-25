use anyhow::{Context, Result};
use std::env;
use std::fs;
use std::path::PathBuf;

#[cfg(all(unix, not(target_os = "macos")))]
use crate::config::quote_for_desktop_exec;
use crate::config::AppPaths;

#[allow(dead_code)]
const APP_ID: &str = "com.petalzu.genai-login";
const RUN_NAME: &str = "Petalzu.GenaiLogin";

pub fn set_enabled(enabled: bool) -> Result<()> {
    if enabled {
        install()
    } else {
        uninstall()
    }
}

pub fn is_enabled() -> Result<bool> {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let key = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
        return Ok(key
            .and_then(|key| key.get_value::<String, _>(RUN_NAME))
            .is_ok());
    }

    #[cfg(target_os = "macos")]
    {
        return Ok(launch_agent_path()?.exists());
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        return Ok(desktop_entry_path()?.exists());
    }

    #[allow(unreachable_code)]
    Ok(false)
}

fn executable() -> Result<PathBuf> {
    // AppImage mounts the running executable under a temporary directory.
    #[cfg(target_os = "linux")]
    if let Some(image) = env::var_os("APPIMAGE").map(PathBuf::from) {
        if image.is_absolute() && image.is_file() {
            return Ok(image);
        }
    }
    env::current_exe().context("locate gateway executable")
}

#[allow(unreachable_code)]
fn install() -> Result<()> {
    let gui = env::current_exe()?
        .file_stem()
        .is_some_and(|name| name == "genai-login-gui");
    let args = if gui {
        "--autostart"
    } else {
        "serve --background"
    };
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let (key, _) = hkcu.create_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Run")?;
        let command = format!("\"{}\" {args}", executable()?.display());
        key.set_value(RUN_NAME, &command)?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        let path = launch_agent_path()?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let exe = executable()?;
        let plist = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict><key>Label</key><string>{APP_ID}</string><key>ProgramArguments</key><array><string>{}</string>{}</array><key>RunAtLoad</key><true/><key>KeepAlive</key><false/></dict></plist>\n",
            xml_escape(&exe.to_string_lossy()), if gui { "<string>--autostart</string>" } else { "<string>serve</string><string>--background</string>" }
        );
        atomic_write(&path, plist.as_bytes())?;
        return Ok(());
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let path = desktop_entry_path()?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let exe = quote_for_desktop_exec(&executable()?);
        let desktop = format!("[Desktop Entry]\nType=Application\nName=GENAI Login\nComment=GENAI local gateway\nExec={exe} {args}\nTerminal=false\nX-GNOME-Autostart-enabled=true\n");
        atomic_write(&path, desktop.as_bytes())?;
        return Ok(());
    }

    anyhow::bail!("automatic startup is not supported on this platform")
}

fn uninstall() -> Result<()> {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        if let Ok(key) = hkcu.open_subkey_with_flags(
            "Software\\Microsoft\\Windows\\CurrentVersion\\Run",
            winreg::enums::KEY_WRITE,
        ) {
            let _ = key.delete_value(RUN_NAME);
        }
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        let path = launch_agent_path()?;
        if path.exists() {
            fs::remove_file(path)?;
        }
        return Ok(());
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let path = desktop_entry_path()?;
        if path.exists() {
            fs::remove_file(path)?;
        }
        return Ok(());
    }

    #[allow(unreachable_code)]
    Ok(())
}

#[cfg(target_os = "macos")]
fn launch_agent_path() -> Result<PathBuf> {
    let home = dirs_home()?;
    Ok(home
        .join("Library")
        .join("LaunchAgents")
        .join(format!("{APP_ID}.plist")))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn desktop_entry_path() -> Result<PathBuf> {
    let home = dirs_home()?;
    let base = env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".config"));
    Ok(base.join("autostart").join(format!("{APP_ID}.desktop")))
}

#[cfg(any(target_os = "macos", all(unix, not(target_os = "macos"))))]
fn dirs_home() -> Result<PathBuf> {
    env::var_os("HOME")
        .map(PathBuf::from)
        .context("HOME is not set")
}

#[cfg(target_os = "macos")]
fn xml_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

#[allow(dead_code)]
fn atomic_write(path: &PathBuf, bytes: &[u8]) -> Result<()> {
    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&temporary, bytes).context("write startup entry")?;
    fs::rename(&temporary, path).context("install startup entry")?;
    Ok(())
}

#[allow(dead_code)]
fn _paths_are_available() -> Result<AppPaths> {
    AppPaths::discover()
}
