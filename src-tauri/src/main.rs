//! The arness desktop shell.
//!
//! A native window over the cockpit that already exists. The shell owns no
//! agent logic, no session state and no transport: it starts `arness gui
//! --no-open`, reads back the loopback URL the server prints, and points a
//! frameless webview at it. Everything past that line belongs to the same
//! server the browser cockpit uses, which is why the two front-ends cannot
//! drift apart.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::OnceLock;
use std::thread;
use std::time::Duration;

use tauri::{Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// The prefix `arness gui` prints before the open URL. Parsed rather than
/// re-derived: a second way for the shell to learn the URL would be a second
/// contract with `main.ts`. If that line ever moves, the shell fails loudly
/// instead of guessing.
const URL_PREFIX: &str = "arness cockpit: ";

/// A cold start reindexes before it serves, so this is generous. It exists to
/// turn "the app never opened" into a real error, not to be tight.
const BOOT_TIMEOUT: Duration = Duration::from_secs(30);

/// Fallback opening size in logical pixels, used only when the display cannot
/// be read.
const WINDOW_W: u32 = 1280;
const WINDOW_H: u32 = 860;

/// Size the window to the display rather than to a constant.
///
/// A GTK window's device scale can differ from the compositor's -- a shell that
/// forces one for HiDPI hands that scale to everything it launches -- so a
/// fixed logical size is either over-asked or under-asked. Over-asking is the
/// worse failure: the compositor clamps the result into whatever tile it has,
/// which is how this opened at half width on a 1536-wide screen. Asking for
/// most of the monitor lands the same either way.
fn window_size(app: &tauri::App) -> tauri::PhysicalSize<u32> {
    let monitor = app.primary_monitor().unwrap_or(None);
    let (w, h) = match monitor {
        Some(mon) => {
            let size = mon.size();
            (
                (size.width as f64 * 0.9) as u32,
                (size.height as f64 * 0.9) as u32,
            )
        }
        None => (WINDOW_W, WINDOW_H),
    };
    // A floor, because a tiny monitor should still open a usable window.
    tauri::PhysicalSize::new(w.max(900), h.max(620))
}

/// A sidecar next to this executable wins; otherwise `arness` from PATH. One
/// rule covers both modes -- a release bundle puts the binary beside the app,
/// a development run finds it installed -- so the shell carries no build flag
/// that has to be kept in sync.
fn arness_binary() -> String {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sidecar = dir.join("arness");
            if sidecar.is_file() {
                return sidecar.to_string_lossy().into_owned();
            }
        }
    }
    "arness".to_string()
}

fn spawn_cockpit() -> Result<Child, String> {
    let bin = arness_binary();
    Command::new(&bin)
        .args(["gui", "--no-open", "--desktop"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("could not start {bin}: {e}"))
}

/// Read the one line that matters, without ever stopping the server from
/// talking. The reader thread owns the pipe until EOF and sends the URL at
/// most once, so dropping the receiver afterwards cannot wedge the pipe --
/// a server blocked on a full stdout is a dead app, not a quiet one.
fn read_open_url(child: &mut Child) -> Result<String, String> {
    let stdout = child
        .stdout
        .take()
        .ok_or("the cockpit's stdout was not piped")?;
    let (tx, rx) = mpsc::channel::<String>();
    thread::spawn(move || {
        let mut sent = false;
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if !sent {
                if let Some(url) = line.trim().strip_prefix(URL_PREFIX) {
                    sent = tx.send(url.trim().to_string()).is_ok();
                }
            }
        }
    });
    // The server's own diagnostics stay visible: a front-end that fails to
    // boot says why on stderr, and swallowing it would make that undebuggable.
    if let Some(err) = child.stderr.take() {
        thread::spawn(move || {
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                eprintln!("arness: {line}");
            }
        });
    }

    match rx.recv_timeout(BOOT_TIMEOUT) {
        Ok(url) => Ok(url),
        Err(RecvTimeoutError::Disconnected) => {
            Err("arness gui exited before it printed its URL".into())
        }
        Err(RecvTimeoutError::Timeout) => Err(format!(
            "arness gui did not print its URL within {}s",
            BOOT_TIMEOUT.as_secs()
        )),
    }
}

/// Frameless is the only decoration state this app ever chooses, so the shell
/// remembers it rather than asking. Tauri exposes `set_decorations` with no
/// getter, so there is nothing to read back -- and an atomic bool carries the
/// one bit through the command's shared state without a lock.
#[derive(Default)]
struct Chrome {
    decorations: AtomicBool,
}

fn toggle_maximize(window: &WebviewWindow) -> Result<(), String> {
    let maximized = window.is_maximized().unwrap_or(false);
    if maximized {
        window.unmaximize()
    } else {
        window.maximize()
    }
    .map_err(|e| e.to_string())
}

/// Every window control the app has. The front-end names an action and this is
/// the only place any of them is carried out.
#[tauri::command]
fn window_action(
    state: State<'_, Chrome>,
    window: WebviewWindow,
    action: String,
) -> Result<(), String> {
    match action.as_str() {
        "minimize" => window.minimize().map_err(|e| e.to_string()),
        "maximize" => toggle_maximize(&window),
        "close" => window.close().map_err(|e| e.to_string()),
        // The escape hatch out of frameless: a frameless window gives up the
        // compositor's own resize and snap behaviour, so this puts the real
        // titlebar back on demand.
        "decorations" => {
            let chrome = state.inner();
            let next = !chrome.decorations.load(Ordering::SeqCst);
            chrome.decorations.store(next, Ordering::SeqCst);
            window.set_decorations(next).map_err(|e| e.to_string())
        }
        other => Err(format!("unknown window action: {other}")),
    }
}

/// Printed once the webview reports its page load finished. This is the shell's
/// own proof of life: reaching it means the binary ran, the cockpit came up, the
/// window was created and the page actually rendered inside it. A headless
/// script cannot see pixels, and this is the strongest thing it can check.
const PAGE_LOADED: &str = "arness desktop: page loaded";

/// The handle the signal handler uses to ask for an ordinary exit. Set once,
/// before the event loop starts.
static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

extern "C" fn on_signal(_signal: libc::c_int) {
    // A terminal kill must run the same cleanup as a closed window. Otherwise
    // the shell dies instantly, the cockpit survives it, and the port plus the
    // session loop stay held by an orphan nobody asked for.
    if let Some(app) = APP.get() {
        app.exit(0);
    }
}

fn main() {
    let mut child = match spawn_cockpit() {
        Ok(child) => child,
        Err(err) => {
            eprintln!("arness desktop: {err}");
            std::process::exit(1);
        }
    };
    let url = match read_open_url(&mut child) {
        Ok(url) => url,
        Err(err) => {
            let _ = child.kill();
            eprintln!("arness desktop: {err}");
            std::process::exit(1);
        }
    };
    // One line, in the shell's own voice, saying where the window is pointing.
    // The URL arrives on the child's stdout, which is drained but not printed;
    // without this, neither a human nor a script watching stderr could see it.
    eprintln!("arness desktop: cockpit {url}");

    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![window_action])
        .setup(move |app| {
            app.manage(Chrome::default());
            let size = window_size(app);
            let parsed =
                tauri::Url::parse(&url).map_err(|e| format!("unusable cockpit URL {url}: {e}"))?;
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(parsed))
                .title("arness")
                .inner_size(size.width as f64, size.height as f64)
                .min_inner_size(760.0, 520.0)
                // The point of the exercise: the app draws its own chrome, so
                // the title strip belongs to the page, not the window manager.
                .decorations(false)
                .on_page_load(|_window, payload| {
                    if let tauri::webview::PageLoadEvent::Finished = payload.event() {
                        eprintln!("{PAGE_LOADED}");
                    }
                })
                .build()?;
            // The builder's size is applied before the window is realized, and
            // GTK under Wayland does not always honour it there. Setting it once
            // on the live window is what actually sticks.
            window.set_size(size)?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("could not start the arness desktop shell");

    let _ = APP.set(app.handle().clone());
    // SAFETY: both handlers only forward to Tauri's own exit, which is what the
    // OS would have done to us anyway, just with our cleanup running first.
    // The double cast is how a function item reaches `sighandler_t`; casting it
    // straight to the integer is a warning, not a call.
    let handler = on_signal as *const () as libc::sighandler_t;
    unsafe {
        libc::signal(libc::SIGTERM, handler);
        libc::signal(libc::SIGINT, handler);
    }

    // `RunEvent::Exit` is the one point the cockpit is guaranteed to still be
    // ours to stop, however we got here: a closed window, a quit, or a signal
    // turned into an ordinary exit above. The session log on disk stays the
    // authoritative record; this only ends the process.
    app.run(move |_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            let _ = child.kill();
            let _ = child.wait();
        }
    });
}
