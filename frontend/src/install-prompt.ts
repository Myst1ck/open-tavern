/** Chromium-only event; not part of the standard TS DOM lib. */
export interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  readonly userChoice: Promise<{
    outcome: "accepted" | "dismissed";
    platform: string;
  }>;
  prompt: () => Promise<void>;
}

export const deferredPrompt: { current: BeforeInstallPromptEvent | null } = {
  current: null,
};

if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredPrompt.current = event as BeforeInstallPromptEvent;
  });
}
