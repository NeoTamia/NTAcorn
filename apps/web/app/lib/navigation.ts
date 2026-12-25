/** Keeps a post-login destination inside this app: a relative path, never `//host` or a URL. */
export function safeNextPath(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\"))
    return "/";
  return value === "/login" || value.startsWith("/login?") ? "/" : value;
}
