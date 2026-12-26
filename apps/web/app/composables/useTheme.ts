export type ThemeChoice = "system" | "light" | "dark";

const STORAGE_KEY = "ntacorn:theme";
const CHOICES = new Set<ThemeChoice>(["system", "light", "dark"]);

function readChoice(): ThemeChoice {
  if (!import.meta.client) return "system";
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return stored && CHOICES.has(stored as ThemeChoice) ? (stored as ThemeChoice) : "system";
  } catch {
    return "system";
  }
}

/** Puts the choice on <html>: no class lets the system preference decide (see main.css). */
export function applyTheme(choice: ThemeChoice): void {
  const root = document.documentElement;
  root.classList.toggle("dark", choice === "dark");
  root.classList.toggle("light", choice === "light");
}

/** Light, dark or the system's theme, kept in localStorage. */
export function useTheme() {
  const choice = useState<ThemeChoice>("theme", readChoice);

  function setTheme(next: ThemeChoice): void {
    choice.value = next;
    applyTheme(next);
    try {
      if (next === "system") localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Applied for this page only.
    }
  }

  return { theme: readonly(choice), setTheme };
}
