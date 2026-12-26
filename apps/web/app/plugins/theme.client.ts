// Applies the stored theme before the first render (the app renders on the client only).
export default defineNuxtPlugin(() => {
  applyTheme(useTheme().theme.value);
});
