import { useCallback, useState } from "react";
import { useI18n } from "./lib/i18n";
import { runSpeedTest, type SpeedResult } from "./speed";

type Phase = "idle" | "ping" | "down" | "up" | "done";

const PHASE_TEXT: Record<Phase, [string, string]> = {
  idle: ["准备就绪", "Ready"],
  ping: ["测量延迟", "Measuring latency"],
  down: ["测下载", "Downloading"],
  up: ["测上传", "Uploading"],
  done: ["完成", "Done"],
};

/** 上一次结果存在 localStorage，重开不用再测一遍 */
const CACHE_KEY = "shadowmoon.node.speed";

function readCache(): SpeedResult | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as SpeedResult;
    return typeof v?.at === "number" ? v : null;
  } catch {
    return null;
  }
}

function fmt(v: number | null, unit = ""): string {
  if (v === null || v === undefined) return "--";
  return `${v}${unit}`;
}

function ago(ts: number, zh: boolean): string {
  const mins = Math.round((Date.now() - ts) / 60000);
  if (mins < 1) return zh ? "刚刚" : "just now";
  if (mins < 60) return zh ? `${mins} 分钟前` : `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return zh ? `${hrs} 小时前` : `${hrs}h ago`;
  return zh ? `${Math.round(hrs / 24)} 天前` : `${Math.round(hrs / 24)}d ago`;
}

export default function SpeedPanel() {
  const { t, locale } = useI18n();
  const zh = locale !== "en";

  const [phase, setPhase] = useState<Phase>("idle");
  const [ratio, setRatio] = useState(0);
  const [result, setResult] = useState<SpeedResult | null>(() => readCache());

  const running = phase !== "idle" && phase !== "done";

  const start = useCallback(async () => {
    if (running) return;
    setPhase("ping");
    setRatio(0);
    const r = await runSpeedTest({
      onProgress: (p, v) => {
        setPhase(p);
        setRatio(v);
      },
    });
    setResult(r);
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(r));
    } catch {
      /* 存不了就算了，不影响本次显示 */
    }
  }, [running]);

  const [phaseZh, phaseEn] = PHASE_TEXT[phase];

  return (
    <section className="speed">
      <div className="speed-head">
        <span className="speed-title">{t("带宽测试")}</span>
        <span className="speed-src mono">cloudflare</span>
        <span className="speed-spacer" />
        {running ? (
          <span className="speed-phase">
            {zh ? phaseZh : phaseEn}
            {phase === "down" ? ` ${Math.round(ratio * 100)}%` : ""}
          </span>
        ) : result ? (
          <span className="speed-at mono">{ago(result.at, zh)}</span>
        ) : null}
        <button className="btn primary" onClick={() => void start()} disabled={running}>
          {running ? t("测速中…") : result ? t("再测") : t("开始测速")}
        </button>
      </div>

      <div className="speed-grid">
        <div className="speed-cell">
          <span className="k sq" />
          <span className="lb">{t("下载")}</span>
          <b className="v mono">{fmt(result?.down ?? null)}</b>
          <span className="u">Mbps</span>
        </div>
        <div className="speed-cell">
          <span className="k sq" />
          <span className="lb">{t("上传")}</span>
          <b className="v mono">{fmt(result?.up ?? null)}</b>
          <span className="u">Mbps</span>
        </div>
        <div className="speed-cell">
          <span className="k sq" />
          <span className="lb">{t("延迟")}</span>
          <b className="v mono">{fmt(result?.ping ?? null)}</b>
          <span className="u">ms</span>
        </div>
      </div>

      {result?.error && <div className="speed-err">{result.error}</div>}

      <div className="speed-note">
        {t("会消耗约 {n} MB 流量", { n: 14 })}
      </div>
    </section>
  );
}
