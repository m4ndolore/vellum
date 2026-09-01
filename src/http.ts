const ACCESS_TOKEN = "vellum.accessToken";

export class AuthRequiredError extends Error {
  constructor() {
    super("access token required");
  }
}

export function setAccessToken(token: string) {
  if (token) sessionStorage.setItem(ACCESS_TOKEN, token);
  else sessionStorage.removeItem(ACCESS_TOKEN);
}

export async function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const token = sessionStorage.getItem(ACCESS_TOKEN);
  if (token) headers.set("X-Vellum-Token", token);
  const response = await fetch(input, { ...init, headers });
  if (response.status === 401) {
    window.dispatchEvent(new CustomEvent("vellum:auth-required"));
    throw new AuthRequiredError();
  }
  return response;
}
