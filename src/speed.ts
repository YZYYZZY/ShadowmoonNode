/**
 * 带宽测速
 *
 * 用 Cloudflare 的公开测速端点（免 key、支持 CORS、国内一般可达）：
 *   下载  /__down?bytes=N
 *   上传  /__up          （POST 裸字节）
 *
 * 为什么不用自己的服务器：现在还没有。等有了 VPS 再把源做成可配置，
 * 那时候测出来的数字才代表「你到你自己服务」的真实带宽。
 */

export interface SpeedResult {
  /** Mbps，失败为 null */
  down: number | null;
  up: number | null;
  /** 毫秒 */
  ping: number | null;
  at: number;
  error?: string;
}

export interface SpeedOptions {
  /** 下载多少字节，默认 10 MB */
  downBytes?: number;
  /** 上传多少字节，默认 4 MB */
  upBytes?: number;
  /** 单项超时 */
  timeoutMs?: number;
  onProgress?: (phase: "ping" | "down" | "up" | "done", ratio: number) => void;
}

const DOWN = (bytes: number) => `https://speed.cloudflare.com/__down?bytes=${bytes}`;
const UP = "https://speed.cloudflare.com/__up";

function toMbps(bytes: number, seconds: number): number {
  if (seconds <= 0) return 0;
  return (bytes * 8) / seconds / 1_000_000;
}

async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), ms);
  try {
    return await fn(ctrl.signal);
  } finally {
    window.clearTimeout(timer);
  }
}

/** 下载：流式读，边读边累计，直到读完或超时 */
async function measureDown(bytes: number, timeoutMs: number, onRatio?: (r: number) => void): Promise<number> {
  return withTimeout(async (signal) => {
    const t0 = performance.now();
    const res = await fetch(DOWN(bytes), { signal, cache: "no-store" });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

    const reader = res.body.getReader();
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.byteLength;
      onRatio?.(Math.min(1, got / bytes));
    }
    const secs = (performance.now() - t0) / 1000;
    return toMbps(got, secs);
  }, timeoutMs);
}

/** 上传：一次性 POST 裸字节 */
async function measureUp(bytes: number, timeoutMs: number): Promise<number> {
  // 压缩率高的全零数据会被中间层优化，填随机数
  const payload = new Uint8Array(bytes);
  crypto.getRandomValues(payload.subarray(0, Math.min(bytes, 65536)));

  return withTimeout(async (signal) => {
    const t0 = performance.now();
    const res = await fetch(UP, {
      method: "POST",
      body: payload,
      signal,
      cache: "no-store",
      headers: { "Content-Type": "application/octet-stream" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await res.arrayBuffer(); // 等回包，确保数据真的发出去了
    const secs = (performance.now() - t0) / 1000;
    return toMbps(bytes, secs);
  }, timeoutMs);
}

/** 延迟：取一次小请求的往返 */
async function measurePing(timeoutMs: number): Promise<number> {
  return withTimeout(async (signal) => {
    const t0 = performance.now();
    await fetch(DOWN(1), { signal, cache: "no-store" });
    return Math.round(performance.now() - t0);
  }, timeoutMs);
}

/**
 * 跑完整一轮。
 * 单项失败不影响其它项——网络环境千奇百怪，能测出多少算多少。
 */
export async function runSpeedTest(opts: SpeedOptions = {}): Promise<SpeedResult> {
  const downBytes = opts.downBytes ?? 10_000_000;
  const upBytes = opts.upBytes ?? 4_000_000;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const progress = opts.onProgress ?? (() => {});
  const errors: string[] = [];

  let ping: number | null = null;
  try {
    progress("ping", 0);
    ping = await measurePing(Math.min(timeoutMs, 8_000));
  } catch {
    errors.push("ping");
  }

  let down: number | null = null;
  try {
    down = await measureDown(downBytes, timeoutMs, (r) => progress("down", r));
  } catch {
    errors.push("down");
  }

  let up: number | null = null;
  try {
    progress("up", 0);
    up = await measureUp(upBytes, timeoutMs);
  } catch {
    errors.push("up");
  }

  progress("done", 1);
  return {
    down: down === null ? null : Math.round(down * 10) / 10,
    up: up === null ? null : Math.round(up * 10) / 10,
    ping,
    at: Date.now(),
    error: errors.length ? `${errors.join("/")} 未测出` : undefined,
  };
}
