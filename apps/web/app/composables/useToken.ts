// The administrator token (M1) lives in sessionStorage: it survives reloads but not the tab, and is
// never sent to the web server. The app renders on the client only (`ssr: false`) for that reason.
const STORAGE_KEY = "ntacorn:admin-token";

function readStoredToken(): string | null {
  if (!import.meta.client) return null;
  try {
    return sessionStorage.getItem(STORAGE_KEY);
  } catch {
    // Storage can be disabled by the browser's privacy settings.
    return null;
  }
}

export function useToken() {
  const token = useState<string | null>("admin-token", readStoredToken);

  function setToken(value: string): void {
    token.value = value;
    try {
      sessionStorage.setItem(STORAGE_KEY, value);
    } catch {
      // Kept in memory for this page only.
    }
  }

  function clearToken(): void {
    token.value = null;
    try {
      sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      // Nothing stored.
    }
  }

  return { token: readonly(token), setToken, clearToken };
}
