/* Shadowmoon Node · Rust 后端
 * 节点连通性监控：批量 TCP 探测、延迟测量、节点清单持久化。
 */

use serde::{Deserialize, Serialize};
use std::{
    fs,
    net::{TcpStream, ToSocketAddrs},
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::Window;

/* ================= 窗口控制 ================= */

#[tauri::command]
fn win_minimize(window: Window) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn win_toggle_maximize(window: Window) -> Result<bool, String> {
    let maximized = window.is_maximized().map_err(|e| e.to_string())?;
    if maximized {
        window.unmaximize().map_err(|e| e.to_string())?;
        Ok(false)
    } else {
        window.maximize().map_err(|e| e.to_string())?;
        Ok(true)
    }
}

#[tauri::command]
fn win_close(window: Window) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}
/// 主动开始拖动。
///
/// 为什么不让前端靠 `data-tauri-drag-region`：Tauri v2 只认「点中的那个元素本身」，
/// 顶栏 brand 里盖着 <i> 和 <small>，点上去 target 是子元素，属性就不生效了。
#[tauri::command]
fn win_start_drag(window: Window) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}


/* ================= 共享偏好 ================= */

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(default)]
struct Prefs {
    theme: String,
    locale: String,
}

impl Default for Prefs {
    fn default() -> Self {
        Self { theme: "dark".into(), locale: "zh".into() }
    }
}

fn prefs_path() -> PathBuf {
    let base = std::env::var("LOCALAPPDATA").unwrap_or_else(|_| ".".into());
    PathBuf::from(base).join("Shadowmoon").join("prefs.json")
}

#[tauri::command]
fn prefs_get() -> Option<Prefs> {
    let text = fs::read_to_string(prefs_path()).ok()?;
    serde_json::from_str::<Prefs>(text.trim_start_matches('\u{feff}')).ok()
}

#[tauri::command]
fn prefs_set(prefs: Prefs) -> Result<(), String> {
    let normalized = Prefs {
        theme: match prefs.theme.as_str() {
            "light" | "system" => prefs.theme.clone(),
            _ => "dark".into(),
        },
        locale: if prefs.locale == "en" { "en".into() } else { "zh".into() },
    };
    let path = prefs_path();
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(&normalized).map_err(|e| e.to_string())?;
    fs::write(path, text).map_err(|e| e.to_string())
}

/* ================= 节点清单 ================= */

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct NodeRec {
    id: String,
    name: String,
    host: String,
    port: u16,
    #[serde(default)]
    group: String,
    #[serde(default)]
    note: String,
}

#[derive(Debug, Serialize, Deserialize, Default)]
struct Store {
    #[serde(default)]
    nodes: Vec<NodeRec>,
}

fn store_path() -> PathBuf {
    let base = std::env::var("LOCALAPPDATA").unwrap_or_else(|_| ".".into());
    PathBuf::from(base).join("Shadowmoon").join("node.json")
}

#[tauri::command]
fn nodes_load() -> Vec<NodeRec> {
    let Ok(text) = fs::read_to_string(store_path()) else { return Vec::new() };
    serde_json::from_str::<Store>(text.trim_start_matches('\u{feff}'))
        .map(|s| s.nodes)
        .unwrap_or_default()
}

#[tauri::command]
fn nodes_save(nodes: Vec<NodeRec>) -> Result<(), String> {
    let path = store_path();
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(&Store { nodes }).map_err(|e| e.to_string())?;
    fs::write(path, text).map_err(|e| e.to_string())
}

/* ================= 末端解析与导入 ================= */

/// 解析一行：支持 `host:port`、`name host:port`、`https://host:port/path`、`[::1]:80`。
fn parse_line(line: &str) -> Option<(String, String, u16)> {
    let raw = line.trim();
    if raw.is_empty() || raw.starts_with('#') {
        return None;
    }
    // 去掉协议与路径
    let cleaned = if let Some((_, rest)) = raw.split_once("://") {
        rest.split('/').next().unwrap_or(rest).to_string()
    } else {
        raw.to_string()
    };
    let (name, endpoint) = match cleaned.rsplit_once(char::is_whitespace) {
        Some((left, right)) if right.contains(':') => (left.trim().to_string(), right.trim().to_string()),
        _ => (String::new(), cleaned.clone()),
    };

    // IPv6 字面量：[::1]:8080
    let (host, port_str) = if endpoint.starts_with('[') {
        let end = endpoint.find(']')?;
        let host = endpoint[1..end].to_string();
        let rest = endpoint[end + 1..].strip_prefix(':')?;
        (host, rest.to_string())
    } else {
        let (h, p) = endpoint.rsplit_once(':')?;
        (h.trim().to_string(), p.to_string())
    };

    let port: u16 = port_str.trim().parse().ok()?;
    if host.is_empty() || port == 0 {
        return None;
    }
    let name = if name.is_empty() { host.clone() } else { name };
    Some((name, host, port))
}

/// 批量导入：逐行解析，按 host:port 去重。
fn import_nodes(text: &str, id_prefix: &str) -> Vec<NodeRec> {
    let mut out: Vec<NodeRec> = Vec::new();
    for line in text.lines() {
        let Some((name, host, port)) = parse_line(line) else { continue };
        if out.iter().any(|n| n.host.eq_ignore_ascii_case(&host) && n.port == port) {
            continue;
        }
        out.push(NodeRec {
            id: format!("{id_prefix}-{}", out.len()),
            name,
            host,
            port,
            group: String::new(),
            note: String::new(),
        });
    }
    out
}

#[tauri::command]
fn nodes_import(text: String, id_prefix: String) -> Vec<NodeRec> {
    import_nodes(&text, &id_prefix)
}

/* ================= 探测 ================= */

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProbeReq {
    id: String,
    host: String,
    port: u16,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ProbeRes {
    id: String,
    ok: bool,
    latency_ms: u64,
    error: String,
}

/// 一次 TCP 握手：成功返回毫秒数，失败带回错误原因。
fn probe_one(host: &str, port: u16, timeout: Duration) -> (bool, u64, String) {
    if host.is_empty() || port == 0 {
        return (false, 0, "地址不完整".into());
    }
    let start = Instant::now();
    let addrs = match (host, port).to_socket_addrs() {
        Ok(list) => list.collect::<Vec<_>>(),
        Err(e) => return (false, 0, format!("解析失败：{e}")),
    };
    if addrs.is_empty() {
        return (false, 0, "解析不到地址".into());
    }

    let mut last = String::new();
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, timeout) {
            Ok(_) => {
                let ms = start.elapsed().as_millis().max(1) as u64;
                return (true, ms, String::new());
            }
            Err(e) => last = e.to_string(),
        }
    }
    (false, 0, last)
}

/// 批量探测：最多 16 个并发，结果顺序与请求一致。
#[tauri::command]
fn probe_batch(items: Vec<ProbeReq>, timeout_ms: Option<u64>) -> Vec<ProbeRes> {
    if items.is_empty() {
        return Vec::new();
    }
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(2500).clamp(200, 15_000));
    let next = AtomicUsize::new(0);
    let slots: Mutex<Vec<Option<ProbeRes>>> = Mutex::new(vec![None; items.len()]);
    let workers = 16.min(items.len());

    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::SeqCst);
                if i >= items.len() {
                    break;
                }
                let it = &items[i];
                let (ok, ms, err) = probe_one(&it.host, it.port, timeout);
                if let Ok(mut guard) = slots.lock() {
                    guard[i] = Some(ProbeRes { id: it.id.clone(), ok, latency_ms: ms, error: err });
                }
            });
        }
    });

    slots
        .into_inner()
        .unwrap_or_default()
        .into_iter()
        .flatten()
        .collect()
}

#[tauri::command]
fn probe_one_cmd(host: String, port: u16, timeout_ms: Option<u64>) -> ProbeRes {
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(2500).clamp(200, 15_000));
    let (ok, ms, err) = probe_one(&host, port, timeout);
    ProbeRes { id: String::new(), ok, latency_ms: ms, error: err }
}

/* ================= 入口 ================= */

/* ---------------- 年度整活契约 ---------------- */
// 状态存在 %LOCALAPPDATA%\Shadowmoon\covenant.json，15 个应用共用一份。
// crate 零依赖，这里用一个 view 结构补上 serde 序列化。

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CovenantView {
    launches: u32,
    answered: bool,
    accepted: bool,
    never_ask: bool,
    should_ask: bool,
    first_seen: String,
}

impl From<shadowmoon_covenant::Covenant> for CovenantView {
    fn from(c: shadowmoon_covenant::Covenant) -> Self {
        Self {
            launches: c.launches,
            answered: c.answered,
            accepted: c.accepted,
            never_ask: c.never_ask,
            should_ask: c.should_ask(),
            first_seen: c.first_seen,
        }
    }
}

#[tauri::command]
fn covenant_launch() -> CovenantView {
    shadowmoon_covenant::bump_launch().into()
}

#[tauri::command]
fn covenant_answer(accepted: bool, never: bool) -> CovenantView {
    shadowmoon_covenant::answer(accepted, never).into()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .invoke_handler(tauri::generate_handler![
            win_minimize,
            win_toggle_maximize,
            win_close,
            win_start_drag,
            prefs_get,
            prefs_set,
            nodes_load,
            nodes_save,
            nodes_import,
            probe_batch,
            probe_one_cmd,
            covenant_launch,
            covenant_answer
        
        ])
        .run(tauri::generate_context!())
        .expect("error while running Shadowmoon Node");
}

/* ================= 单元测试 ================= */

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn parses_endpoints() {
        assert_eq!(parse_line("example.com:443"), Some(("example.com".into(), "example.com".into(), 443)));
        assert_eq!(
            parse_line("香港 01  hk1.example.com:8443"),
            Some(("香港 01".into(), "hk1.example.com".into(), 8443))
        );
        assert_eq!(
            parse_line("https://api.example.com:9443/health"),
            Some(("api.example.com".into(), "api.example.com".into(), 9443))
        );
        assert_eq!(parse_line("[::1]:8080"), Some(("::1".into(), "::1".into(), 8080)));
    }

    #[test]
    fn rejects_bad_lines() {
        assert_eq!(parse_line(""), None);
        assert_eq!(parse_line("# 注释"), None);
        assert_eq!(parse_line("example.com"), None);
        assert_eq!(parse_line("example.com:0"), None);
        assert_eq!(parse_line("example.com:70000"), None);
        assert_eq!(parse_line(":443"), None);
    }

    #[test]
    fn imports_and_dedupes() {
        let text = "\
# 我的节点
香港 01 hk1.example.com:443
hk1.example.com:443
日本 jp.example.com:443
https://us.example.com:8443/api
坏行没有端口
";
        let list = import_nodes(text, "n");
        assert_eq!(list.len(), 3, "重复的 host:port 应被去掉");
        assert_eq!(list[0].name, "香港 01");
        assert_eq!(list[0].port, 443);
        assert_eq!(list[1].name, "日本");
        assert_eq!(list[2].host, "us.example.com");
        assert_eq!(list[2].port, 8443);
        assert_eq!(list[0].id, "n-0");
        assert_eq!(list[2].id, "n-2");
    }

    #[test]
    fn probes_local_listener() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((_s, _)) = listener.accept() {}
        });
        let (ok, ms, err) = probe_one("127.0.0.1", port, Duration::from_millis(1500));
        assert!(ok, "本地监听应连通：{err}");
        assert!(ms >= 1);
    }

    #[test]
    fn reports_closed_port() {
        // 取一个刚关闭的端口再探测
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let (ok, _ms, err) = probe_one("127.0.0.1", port, Duration::from_millis(400));
        assert!(!ok);
        assert!(!err.is_empty(), "失败应带回原因");
    }
}
