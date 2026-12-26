import { FolderGit2, GitBranch, GitPullRequest, Server, Settings, Users, type LucideIcon } from "@lucide/vue";

/** Keeps a post-login destination inside this app: a relative path, never `//host` or a URL. */
export function safeNextPath(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\"))
    return "/";
  return value === "/login" || value.startsWith("/login?") || value.startsWith("/auth/login") ? "/" : value;
}

export interface NavSection {
  label: string;
  to: string;
  icon: LucideIcon;
  /** Path prefixes that belong to the section, for `aria-current`. */
  match: readonly string[];
}

/**
 * Sections of the shell's navigation, in order. Projects own everything below them (environments,
 * resources, deployments). Lot X adds its sections here (previews, users, settings, audit) next to
 * Servers and Git; the shell needs no other change.
 */
export const NAV_SECTIONS: readonly NavSection[] = [
  {
    label: "Projects",
    to: "/",
    icon: FolderGit2,
    match: ["/projects", "/environments", "/resources", "/deployments", "/domains"],
  },
  { label: "Servers", to: "/servers", icon: Server, match: ["/servers"] },
  { label: "Git", to: "/git", icon: GitBranch, match: ["/git"] },
  // Lot X: previews, users (invitations, API tokens) and settings (the audit log).
  { label: "Previews", to: "/previews", icon: GitPullRequest, match: ["/previews"] },
  { label: "Users", to: "/users", icon: Users, match: ["/users"] },
  { label: "Settings", to: "/settings", icon: Settings, match: ["/settings"] },
];

/** The section a path belongs to: the longest matching prefix, `/` only for itself. */
export function activeSection(path: string, sections: readonly NavSection[] = NAV_SECTIONS): NavSection | undefined {
  let best: { section: NavSection; length: number } | undefined;
  for (const section of sections) {
    for (const prefix of [section.to, ...section.match]) {
      const hit = prefix === "/" ? path === "/" : path === prefix || path.startsWith(`${prefix}/`);
      if (hit && (!best || prefix.length > best.length)) best = { section, length: prefix.length };
    }
  }
  return best?.section;
}

/** Pages reachable without being signed in. */
export const PUBLIC_PATHS: readonly string[] = [
  "/login",
  "/auth/login",
  "/auth/two-factor",
  "/auth/bootstrap",
  "/auth/invitation",
  "/auth/signup",
  "/auth/callback",
];

export function isPublicPath(path: string): boolean {
  return PUBLIC_PATHS.includes(path.replace(/\/$/, "") || "/");
}
