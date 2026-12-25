use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use genai_gateway::auth::{AuthManager, Credentials};
use genai_gateway::autostart;
use genai_gateway::config::{ConfigStore, GatewayConfig};
use genai_gateway::server;
use genai_gateway::stats::StatsStore;
use std::io::{self, Write};
use std::sync::Arc;

#[derive(Debug, Parser)]
#[command(
    name = "genai-login",
    version,
    about = "GENAI Login cross-platform gateway"
)]
struct Cli {
    #[arg(long, global = true, env = "GENAI_LOGIN_PORT")]
    port: Option<u16>,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Debug, Subcommand)]
enum Command {
    Serve {
        #[arg(long)]
        background: bool,
        #[arg(long)]
        auto_connect: bool,
    },
    Status,
    Connect,
    Disconnect,
    Clear,
    Credentials {
        #[command(subcommand)]
        command: CredentialCommand,
    },
    Autostart {
        #[command(subcommand)]
        command: AutostartCommand,
    },
}

#[derive(Debug, Subcommand)]
enum CredentialCommand {
    Set { username: String },
    Clear,
}

#[derive(Debug, Subcommand)]
enum AutostartCommand {
    Enable,
    Disable,
    Status,
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    let mut runtime = match cli.command {
        None | Some(Command::Serve { .. }) => {
            let mut builder = tokio::runtime::Builder::new_multi_thread();
            // The gateway is primarily I/O bound. Avoid one idle worker per logical CPU.
            let cores = std::thread::available_parallelism().map_or(2, usize::from);
            builder.worker_threads(cores.clamp(2, 4));
            builder
        }
        _ => tokio::runtime::Builder::new_current_thread(),
    };
    runtime.enable_all().build()?.block_on(run(cli))
}

async fn run(cli: Cli) -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(std::env::var("RUST_LOG").unwrap_or_else(|_| "info".to_owned()))
        .init();
    let store = ConfigStore::new()?;
    let mut config = store.load()?;
    if let Some(port) = cli.port {
        config.port = port;
        config.validate()?;
    }
    match cli.command.unwrap_or(Command::Serve {
        background: false,
        auto_connect: false,
    }) {
        Command::Serve { auto_connect, .. } => {
            store.paths.ensure()?;
            let client = reqwest::Client::builder().build()?;
            let auth = Arc::new(AuthManager::new(
                client,
                store.paths.clone(),
                config.upstream_origin.clone(),
            )?);
            let stats = Arc::new(StatsStore::new(&store.paths).await?);
            server::serve(config, auth, stats, auto_connect).await
        }
        Command::Status => control_request(&config, "status").await,
        Command::Connect => control_request(&config, "connect").await,
        Command::Disconnect => control_request(&config, "disconnect").await,
        Command::Clear => control_request(&config, "clear").await,
        Command::Credentials { command } => credentials_command(&store, command),
        Command::Autostart { command } => autostart_command(&store, &mut config, command),
    }
}

fn credentials_command(store: &ConfigStore, command: CredentialCommand) -> Result<()> {
    let paths = store.paths.clone();
    let client = reqwest::Client::builder().build()?;
    let manager = AuthManager::new(client, paths, GatewayConfig::default().upstream_origin)?;
    match command {
        CredentialCommand::Set { username } => {
            print!("Password: ");
            io::stdout().flush()?;
            let password = rpassword::read_password().context("read password")?;
            manager.save_credentials(Credentials { username, password })?;
            println!("Credentials saved in the operating-system secret store.");
        }
        CredentialCommand::Clear => {
            manager.delete_all()?;
            println!("Saved credentials and browser session cleared.");
        }
    }
    Ok(())
}

fn autostart_command(
    store: &ConfigStore,
    config: &mut GatewayConfig,
    command: AutostartCommand,
) -> Result<()> {
    match command {
        AutostartCommand::Enable => {
            autostart::set_enabled(true)?;
            config.autostart = true;
            store.save(config)?;
            println!("Autostart enabled.");
        }
        AutostartCommand::Disable => {
            autostart::set_enabled(false)?;
            config.autostart = false;
            store.save(config)?;
            println!("Autostart disabled.");
        }
        AutostartCommand::Status => {
            println!(
                "{}",
                if autostart::is_enabled()? {
                    "enabled"
                } else {
                    "disabled"
                }
            );
        }
    }
    Ok(())
}

async fn control_request(config: &GatewayConfig, command: &str) -> Result<()> {
    let client = reqwest::Client::new();
    let url = format!("http://127.0.0.1:{}/internal/{command}", config.port);
    let request = if command == "status" {
        client.get(url)
    } else {
        client.post(url)
    };
    let response = request
        .header("Authorization", "Bearer local-browser-session")
        .send()
        .await?;
    let status = response.status();
    let body = response.text().await?;
    println!("{body}");
    if !status.is_success() {
        anyhow::bail!("gateway returned HTTP {status}");
    }
    Ok(())
}
