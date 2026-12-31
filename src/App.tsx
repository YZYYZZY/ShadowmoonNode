import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { PreferenceControls, useI18n } from "./lib/i18n";
import SpeedPanel from "./SpeedPanel";
import { isShell } from "./lib/format";
import { CloseIcon, FolderOpenIcon, MaxIcon, MinIcon } from "./components/icons";

interface NodeRec {
  id: string;
  name: string;
  host: string;
  port: number;
  group: string;
  note: string;
}

interface ProbeRes {
  id: string;
  ok: boolean;
  latencyMs: number;
  error: string;
}

interface Result {
  ok: boolean;
  latencyMs: number;
  error: string;
  at: number;
}

type Toast = { kind: "ok" | "bad"; text: string } | null;
type Filter = "all" | "online" | "offline" | `g:${string}`;

const OPT_KEY = "shadowmoon.node.opts";
const HISTORY_LEN = 24;

const DEMO_NODES: NodeRec[] = [
  { id: "d1", name: "香港 01", host: "hk1.example.com", port: 443, group: "亚太", note: "" },
  { id: "d2", name: "东京 02", host: "jp2.example.com", port: 8443, group: "亚太", note: "" },
  { id: "d3", name: "法兰克福", host: "de1.example.com", port: 443, group: "欧洲", note: "" },
  { id: "d4", name: "自建 NAS", host: "192.168.1.20", port: 5000, group: "内网", note: "" },
  { id: "d5", name: "旧机房", host: "legacy.example.com", port: 8080, group: "已下线", note: "" },
];

const DEMO_RESULTS: Record<string, Result> = {
  d1: { ok: true, latencyMs: 42, error: "", at: Date.now() },
  d2: { ok: true, latencyMs: 88, error: "", at: Date.now() },
  d3: { ok: true, latencyMs: 196, error: "", at: Date.now() },
  d4: { ok: true, latencyMs: 3, error: "", at: Date.now() },
  d5: { ok: false, latencyMs: 0, error: "连接超时", at: Date.now() },
};

function demoHistory(id: string): number[] {
  const base = id === "d5" ? 0 : id === "d4" ? 3 : id === "d1" ? 42 : id === "d2" ? 88 : 196;
  return Array.from({ length: 18 }, (_, i) => (base === 0 ? 0 : Math.max(1, base + Math.round(Math.sin(i) * base * 0.18))));
}

function loadOpts(): { interval: number; timeout: number } {
  try {
    const raw = JSON.parse(localStorage.getItem(OPT_KEY) ?? "{}");
    return {
      interval: Number(raw.interval) >= 0 ? Number(raw.interval) : 60,
      timeout: Number(raw.timeout) > 0 ? Number(raw.timeout) : 2500,
    };
  } catch {
    return { interval: 60, timeout: 2500 };
  }
}

export default function App() {
  const { t, td } = useI18n();
  const demo = !isShell();
  const boot = useMemo(loadOpts, []);

  const [nodes, setNodes] = useState<NodeRec[]>(() => (demo ? DEMO_NODES : []));
  const [results, setResults] = useState<Record<string, Result>>(() => (demo ? DEMO_RESULTS : {}));
  const [history, setHistory] = useState<Record<string, number[]>>(() => {
    if (!demo) return {};
    const map: Record<string, number[]> = {};
    DEMO_NODES.forEach((n) => (map[n.id] = demoHistory(n.id)));
    return map;
  });

  const [input, setInput] = useState("");
  const [interval, setIntervalSec] = useState(boot.interval);
  const [timeout, setTimeoutMs] = useState(boot.timeout);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [lastAt, setLastAt] = useState<number>(demo ? Date.now() : 0);
  const [toast, setToast] = useState<Toast>(null);
  const loadedRef = useRef(false);

  const notify = useCallback((kind: "ok" | "bad", text: string) => setToast({ kind, text }), []);

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(id);
  }, [toast]);

  /* ---------- 载入与保存 ---------- */
  useEffect(() => {
    if (!isShell()) {
      loadedRef.current = true;
      return;
    }
    void invoke<NodeRec[]>("nodes_load")
      .then((list) => {
        setNodes(list);
        loadedRef.current = true;
      })
      .catch(() => {
        loadedRef.current = true;
      });
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(OPT_KEY, JSON.stringify({ interval, timeout }));
    } catch {
      /* 忽略 */
    }
  }, [interval, timeout]);

  useEffect(() => {
    if (!isShell() || !loadedRef.current) return;
    const timer = window.setTimeout(() => {
      void invoke("nodes_save", { nodes }).catch(() => undefined);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [nodes]);

  /* ---------- 探测 ---------- */
  const probeAll = useCallback(async () => {
    if (demo) {
      notify("bad", t("预览模式：探测需要桌面外壳"));
      return;
    }
    if (nodes.length === 0) return;
    setBusy(true);
    try {
      const payload = nodes.map((n) => ({ id: n.id, host: n.host, port: n.port }));
      const res = await invoke<ProbeRes[]>("probe_batch", { items: payload, timeoutMs: timeout });
      const at = Date.now();
      setResults((prev) => {
        const next = { ...prev };
        for (const r of res) {
          next[r.id] = { ok: r.ok, latencyMs: r.latencyMs, error: r.error, at };
        }
        return next;
      });
      setHistory((prev) => {
        const next = { ...prev };
        for (const r of res) {
          const list = [...(next[r.id] ?? []), r.ok ? r.latencyMs : 0];
          next[r.id] = list.slice(-HISTORY_LEN);
        }
        return next;
      });
      setLastAt(at);
    } catch (e) {
      notify("bad", t("探测失败：{msg}", { msg: td(String(e)) }));
    } finally {
      setBusy(false);
    }
  }, [demo, nodes, notify, t, td, timeout]);

  /* 定时巡检 */
  useEffect(() => {
    if (demo || interval <= 0 || nodes.length === 0) return;
    const timer = window.setInterval(() => void probeAll(), interval * 1000);
    return () => window.clearInterval(timer);
  }, [demo, interval, nodes.length, probeAll]);

  /* ---------- 增删改 ---------- */
  const addFromInput = useCallback(async () => {
    if (!input.trim()) {
      notify("bad", t("没有识别到节点"));
      return;
    }
    if (demo) {
      notify("bad", t("预览模式：探测需要桌面外壳"));
      return;
    }
    const parsed = await invoke<NodeRec[]>("nodes_import", {
      text: input,
      idPrefix: `n${Date.now().toString(36)}`,
    }).catch(() => [] as NodeRec[]);
    if (parsed.length === 0) {
      notify("bad", t("没有识别到节点"));
      return;
    }
    setNodes((prev) => {
      const seen = new Set(prev.map((n) => `${n.host.toLowerCase()}:${n.port}`));
      const fresh = parsed.filter((n) => !seen.has(`${n.host.toLowerCase()}:${n.port}`));
      return [...prev, ...fresh];
    });
    setInput("");
    notify("ok", t("导入 {n} 个节点", { n: parsed.length }));
  }, [demo, input, notify, t]);

  const patch = useCallback((id: string, field: "name" | "group", value: string) => {
    setNodes((prev) => prev.map((n) => (n.id === id ? { ...n, [field]: value } : n)));
  }, []);

  const remove = useCallback((id: string) => {
    setNodes((prev) => prev.filter((n) => n.id !== id));
    setResults((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setHistory((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, []);

  const copy = useCallback(
    async (node: NodeRec) => {
      try {
        await navigator.clipboard.writeText(`${node.host}:${node.port}`);
        notify("ok", t("已复制"));
      } catch {
        notify("bad", t("失败"));
      }
    },
    [notify, t]
  );

  const winAction = useCallback(
    async (action: "minimize" | "maximize" | "close") => {
      if (!isShell()) return;
      try {
        if (action === "minimize") await invoke("win_minimize");
        else if (action === "close") await invoke("win_close");
        else await invoke("win_toggle_maximize");
      } catch (e) {
        notify("bad", t("窗口操作失败：{msg}", { msg: td(String(e)) }));
      }
    },
    [notify, t, td]
  );

  /* ---------- 派生 ---------- */
  const groups = useMemo(() => {
    const set = new Set<string>();
    nodes.forEach((n) => {
      if (n.group.trim()) set.add(n.group.trim());
    });
    return [...set].sort();
  }, [nodes]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return nodes.filter((n) => {
      if (q && !`${n.name} ${n.host} ${n.port} ${n.group}`.toLowerCase().includes(q)) return false;
      if (filter === "all") return true;
      if (filter === "online") return results[n.id]?.ok === true;
      if (filter === "offline") return results[n.id]?.ok === false;
      return (n.group.trim() || "") === filter.slice(2);
    });
  }, [filter, nodes, query, results]);

  const online = nodes.filter((n) => results[n.id]?.ok).length;
  const latencies = nodes.map((n) => results[n.id]).filter((r): r is Result => !!r && r.ok);
  const avg = latencies.length > 0 ? Math.round(latencies.reduce((s, r) => s + r.latencyMs, 0) / latencies.length) : 0;
  const maxLatency = Math.max(120, ...latencies.map((r) => r.latencyMs));

  const dot = (ok: boolean | undefined) =>
    ok === true ? "ok" : ok === false ? "bad" : "idle";

  const fmtClock = (ms: number) => {
    if (!ms) return t("从未");
    const d = new Date(ms);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };

  return (
    <div className="app">
      <header className="topbar"
        onMouseDown={(e) => {
          if (e.button !== 0) return;
          const el = e.target as HTMLElement;
          if (el.closest("button, input, a, select, .pref-group")) return;
          void import("@tauri-apps/api/core")
            .then(({ invoke }) => invoke("win_start_drag"))
            .catch(() => {});
        }}
        >
        <div className="brand"><i />SHADOWMOON <small>NODE</small></div>
        <div className="now mono">
          {t("在线 {ok} / {total}", { ok: online, total: nodes.length })}
        </div>
        <div className="spacer" data-tauri-drag-region />
        <button className={`btn${busy ? "" : " primary"}`} onClick={() => void probeAll()} disabled={busy || nodes.length === 0}>
          {busy ? t("探测中…") : t("全量探测")}
        </button>
        <PreferenceControls />
        <div className="win-controls">
          <button className="wc" aria-label={t("最小化")} onClick={() => void winAction("minimize")}><MinIcon /></button>
          <button className="wc" aria-label={t("最大化")} onClick={() => void winAction("maximize")}><MaxIcon /></button>
          <button className="wc close" aria-label={t("关闭")} onClick={() => void winAction("close")}><CloseIcon /></button>
        </div>
      </header>

      <section className="toolbar">
        <textarea
          className="editor mono"
          value={input}
          spellCheck={false}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void addFromInput();
            }
          }}
          placeholder={t("每行一个：名称 host:port")}
        />
        <div className="toolbar-side">
          <button className="btn primary" onClick={() => void addFromInput()}>{t("导入")}</button>
          <div className="opt">
            <span className="label">{t("巡检")}</span>
            <select className="sel" value={interval} onChange={(e) => setIntervalSec(Number(e.target.value))}>
              <option value={0}>{t("关")}</option>
              <option value={30}>30s</option>
              <option value={60}>60s</option>
              <option value={300}>5m</option>
            </select>
          </div>
          <div className="opt">
            <span className="label">{t("超时")}</span>
            <select className="sel" value={timeout} onChange={(e) => setTimeoutMs(Number(e.target.value))}>
              <option value={1000}>1s</option>
              <option value={2500}>2.5s</option>
              <option value={5000}>5s</option>
            </select>
          </div>
        </div>
      </section>

      <SpeedPanel />

      <div className="filters">
        <button className={`chip${filter === "all" ? " on" : ""}`} onClick={() => setFilter("all")}>
          {t("全部")} <b className="mono">{nodes.length}</b>
        </button>
        <button className={`chip${filter === "online" ? " on" : ""}`} onClick={() => setFilter("online")}>
          {t("在线")} <b className="mono">{online}</b>
        </button>
        <button className={`chip${filter === "offline" ? " on" : ""}`} onClick={() => setFilter("offline")}>
          {t("离线")} <b className="mono">{nodes.length - online}</b>
        </button>
        {groups.map((g) => (
          <button
            key={g}
            className={`chip${filter === `g:${g}` ? " on" : ""}`}
            onClick={() => setFilter(`g:${g}` as Filter)}
          >
            {g}
          </button>
        ))}
        <div className="spacer" />
        <input
          className="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("搜索")}
          spellCheck={false}
        />
      </div>

      <section className="list">
        {nodes.length === 0 ? (
          <div className="empty">
            <div className="empty-ico"><FolderOpenIcon /></div>
            <div className="dz-title">{t("没有节点")}</div>
            <div className="dz-sub">{t("把 host:port 粘到上面就能开始")}</div>
          </div>
        ) : (
          <>
            <div className="rows">
              <div className="row head">
                <span />
                <span>{t("节点")}</span>
                <span />
                <span>{t("分组")}</span>
                <span>{t("延迟")}</span>
                <span className="spark-head">{t("趋势")}</span>
                <span />
              </div>
              {visible.map((n) => {
                const r = results[n.id];
                const hist = history[n.id] ?? [];
                return (
                  <div key={n.id} className={`row ${dot(r?.ok)}`}>
                    <span className={`dot ${dot(r?.ok)}`} title={r?.error || ""} />
                    <input
                      className="nm"
                      value={n.name}
                      onChange={(e) => patch(n.id, "name", e.target.value)}
                      spellCheck={false}
                    />
                    <span className="addr mono" title={r?.error || `${n.host}:${n.port}`}>
                      {n.host}:{n.port}
                    </span>
                    <input
                      className="grp"
                      value={n.group}
                      onChange={(e) => patch(n.id, "group", e.target.value)}
                      placeholder={t("未分组")}
                      spellCheck={false}
                    />
                    <span className={`lat mono${r?.ok ? (r.latencyMs <= 100 ? " fast" : r.latencyMs <= 300 ? " mid" : " slow") : ""}`}>
                      {r?.ok ? `${r.latencyMs} ms` : r ? "—" : ""}
                    </span>
                    <div className="spark" title={r?.error || ""}>
                      {hist.map((v, i) => (
                        <i
                          key={i}
                          className={v > 0 ? "ok" : "bad"}
                          style={{ height: v > 0 ? `${Math.max(12, (v / maxLatency) * 100)}%` : "12%" }}
                        />
                      ))}
                    </div>
                    <span className="acts">
                      <button className="mini" onClick={() => void copy(n)}>{t("复制")}</button>
                      <button className="mini danger" onClick={() => remove(n.id)} aria-label={t("删除")}>×</button>
                    </span>
                  </div>
                );
              })}
              {visible.length === 0 && <div className="none">{t("没有节点")}</div>}
            </div>
          </>
        )}
      </section>

      <footer className="statusbar">
        <span className="mono">{t("在线 {ok} / {total}", { ok: online, total: nodes.length })}</span>
        <span className="mono">{t("平均延迟")} {avg > 0 ? `${avg} ms` : "—"}</span>
        <span className="mono">{t("最后巡检")} {fmtClock(lastAt)}</span>
        <div className="spacer" />
        {filter !== "all" && (
          <button className="link" onClick={() => setFilter("all")}>{t("全部")}</button>
        )}
      </footer>

      {toast && (
        <div className="toast-wrap">
          <div className={`toast${toast.kind === "bad" ? " bad" : ""}`}>
            <b>{toast.kind === "bad" ? t("失败") : t("完成")}</b>
            {toast.text}
          </div>
        </div>
      )}
    </div>
  );
}
