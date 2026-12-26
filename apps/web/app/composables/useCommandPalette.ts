/**
 * The place of the Cmd+K palette (NTA-53, lot X) in the shell. The header shows its search button
 * once the palette registers itself (`available = true` on mount) and toggles `open`; the palette
 * owns its shortcut and its content.
 */
export function useCommandPalette() {
  const available = useState("palette:available", () => false);
  const open = useState("palette:open", () => false);
  return { available, open };
}
