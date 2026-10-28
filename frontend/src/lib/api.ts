const STORAGE_GATEWAY_URL = "llm_gw_target_url";
const STORAGE_ADMIN_KEY = "llm_gw_admin_key";

export function normalizeGatewayBase(raw: string): string {
  let clean = raw.trim().replace(/\/+$/, "");
  if (!clean) return "";
  clean = clean.replace(/\/dashboard(?:\/.*)?$/i, "").replace(/\/v1$/i, "").replace(/\/+$/, "");
  return clean;
}

export function getDefaultGatewayUrl(): string {
  const envUrl = normalizeGatewayBase((import.meta.env.VITE_GATEWAY_URL as string | undefined) || "");
  if (envUrl) return envUrl;
  // If served directly from FastAPI (/dashboard/), use same-origin relative paths.
  if (typeof window !== "undefined" && window.location.pathname.startsWith("/dashboard")) {
    return "";
  }
  return "";
}

export function getGatewayUrl(): string {
  if (typeof window === "undefined") return getDefaultGatewayUrl();
  const saved = window.localStorage.getItem(STORAGE_GATEWAY_URL);
  if (saved !== null) return normalizeGatewayBase(saved);
  return getDefaultGatewayUrl();
}

export function setGatewayUrl(url: string): void {
  const clean = normalizeGatewayBase(url);
  if (!clean) {
    window.localStorage.removeItem(STORAGE_GATEWAY_URL);
  } else {
    window.localStorage.setItem(STORAGE_GATEWAY_URL, clean);
  }
}

export function buildApiUrl(path: string): string {
  const base = getGatewayUrl();
  return base ? `${base}${path}` : path;
}

export function buildWsUrl(path: string): string {
  const base = getGatewayUrl();
  if (base) {
    const wsBase = base.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
    return `${wsBase}${path}`;
  }
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}${path}`;
}

export function getAdminKey(): string {
  if (typeof window === "undefined") return "";
  return window.sessionStorage.getItem(STORAGE_ADMIN_KEY) || "";
}

export function setAdminKey(key: string): void {
  const clean = key.trim();
  if (!clean) window.sessionStorage.removeItem(STORAGE_ADMIN_KEY);
  else window.sessionStorage.setItem(STORAGE_ADMIN_KEY, clean);
}

export async function adminFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const adminKey = getAdminKey();
  const headers = new Headers(init.headers);
  if (adminKey) headers.set("X-Admin-Key", adminKey);
  return fetch(buildApiUrl(path), { ...init, headers });
}

export function fmtTime(ts: number): string {
  return new Date(ts * 1000).toLocaleTimeString([], {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function fmtMoney(v: number | null | undefined): string {
  if (v === null || v === undefined) return "-";
  return `$${Number(v).toFixed(4)}`;
}

export function fmtMs(v: number | null | undefined): string {
  if (v === null || v === undefined) return "-";
  const n = Number(v);
  return n < 10 && n > 0 ? `${n.toFixed(1)} ms` : `${Math.round(n)} ms`;
}

export function fmtDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec || 0));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  const h = Math.floor(s / 3600);
  return `${h}h ${Math.floor((s % 3600) / 60)}m`;
}
