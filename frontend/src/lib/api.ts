const rawConfiguredApiBaseUrl = (
  process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:3000"
).trim();
const configuredApiBaseUrl = /^https?:\/\//i.test(rawConfiguredApiBaseUrl)
  ? rawConfiguredApiBaseUrl
  : `https://${rawConfiguredApiBaseUrl}`;
const API_UNAVAILABLE_MESSAGE =
  "Cannot reach the VAULTLINE API. Please try again in a moment.";
const localApiPorts = Array.from({ length: 11 }, (_, index) => 3000 + index);
const localHosts = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

let resolvedApiBaseUrl: string | null = null;
let apiBaseUrlRequest: Promise<string> | null = null;

function getApiBaseUrlCandidates(): string[] {
  const configuredUrl = new URL(configuredApiBaseUrl);
  const configuredOrigin = configuredUrl.origin;
  const candidates = [configuredOrigin];

  if (localHosts.has(configuredUrl.hostname)) {
    for (const hostname of ["localhost", "127.0.0.1"]) {
      for (const port of localApiPorts) {
        const candidate = new URL(configuredOrigin);
        candidate.hostname = hostname;
        candidate.port = String(port);
        candidates.push(candidate.origin);
      }
    }
  }

  return [...new Set(candidates)];
}

async function checkApiHealth(candidate: string): Promise<string | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    const response = await fetch(`${candidate}/health`, {
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) return null;

    const health = (await response.json()) as { status?: string };
    if (health.status === "healthy") {
      return candidate;
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }

  return null;
}

async function findHealthyApiBaseUrl(): Promise<string> {
  const candidates = getApiBaseUrlCandidates();

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const results = await Promise.all(candidates.map(checkApiHealth));
    const healthyBaseUrl = results.find(
      (candidate): candidate is string => candidate !== null,
    );
    if (healthyBaseUrl) {
      resolvedApiBaseUrl = healthyBaseUrl;
      return healthyBaseUrl;
    }

    if (attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
    }
  }

  throw new Error(API_UNAVAILABLE_MESSAGE);
}

export async function resolveApiBaseUrl(): Promise<string> {
  if (resolvedApiBaseUrl) return resolvedApiBaseUrl;
  if (!apiBaseUrlRequest) {
    apiBaseUrlRequest = findHealthyApiBaseUrl();
  }

  try {
    return await apiBaseUrlRequest;
  } finally {
    apiBaseUrlRequest = null;
  }
}

export function invalidateApiBaseUrl(): void {
  resolvedApiBaseUrl = null;
}

const SESSION_TOKEN_KEY = "vaultline_token";

export function saveSessionToken(token: string | undefined): void {
  if (typeof window === "undefined" || !token) return;
  window.localStorage.setItem(SESSION_TOKEN_KEY, token);
}

export function clearSessionToken(): void {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(SESSION_TOKEN_KEY);
}

function readSessionToken(): string | null {
  if (typeof window === "undefined") return null;
  return window.localStorage.getItem(SESSION_TOKEN_KEY);
}

export async function resolveWebSocketUrl(): Promise<string> {
  const configuredWebSocketUrl = process.env.NEXT_PUBLIC_WS_URL;
  if (configuredWebSocketUrl) {
    const configuredUrl = new URL(configuredWebSocketUrl);
    if (!localHosts.has(configuredUrl.hostname)) {
      return configuredWebSocketUrl;
    }
  }

  const apiBaseUrl = await resolveApiBaseUrl();
  return apiBaseUrl.replace(/^http/, "ws");
}

export async function apiRequest<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const baseUrl = await resolveApiBaseUrl();
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const sessionToken = readSessionToken();
  if (sessionToken && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${sessionToken}`);
  }

  const request = (url: string) =>
    fetch(`${url}${path}`, {
      ...init,
      headers,
      credentials: "include",
      cache: "no-store",
    });
  let response: Response;
  try {
    response = await request(baseUrl);
  } catch (error) {
    if (init.signal?.aborted) throw error;
    invalidateApiBaseUrl();
    response = await request(await resolveApiBaseUrl());
  }
  const rawBody = await response.text();
  let payload = {} as T & { error?: string };
  if (rawBody) {
    try {
      payload = JSON.parse(rawBody) as T & { error?: string };
    } catch {
      if (!response.ok) {
        throw new Error(`Request failed (${response.status})`);
      }
      throw new Error("Invalid response from VAULTLINE API.");
    }
  }

  if (!response.ok) {
    throw new Error(payload.error ?? `Request failed (${response.status})`);
  }
  return payload;
}
