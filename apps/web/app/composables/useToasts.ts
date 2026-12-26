export interface Toast {
  id: number;
  tone: "success" | "info" | "danger";
  title: string;
  description?: string | undefined;
}

let nextId = 1;

/** Short confirmations of an action ("Restart requested"), announced politely by AppToaster. */
export function useToasts() {
  const toasts = useState<Toast[]>("toasts", () => []);

  function dismiss(id: number): void {
    toasts.value = toasts.value.filter(toast => toast.id !== id);
  }

  function notify(toast: Omit<Toast, "id">, timeout = 6000): void {
    const id = nextId++;
    toasts.value = [...toasts.value.slice(-3), { ...toast, id }];
    if (import.meta.client && timeout > 0) setTimeout(() => dismiss(id), timeout);
  }

  return { toasts: readonly(toasts), notify, dismiss };
}
