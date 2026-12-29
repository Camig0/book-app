// Installing the app, keeping it for use offline, and moving to a new version.

let promptEvent = null;

export const isInstalled = () => matchMedia("(display-mode: standalone)").matches;

// `onChange(canInstall)` is called whenever the browser offers to install the app, or stops offering.
export function watchInstall(onChange) {
  addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    promptEvent = event;
    onChange(true);
  });
  addEventListener("appinstalled", () => {
    promptEvent = null;
    onChange(false);
  });
}

export const canInstall = () => promptEvent !== null;

export async function install() {
  await promptEvent?.prompt();
  promptEvent = null; // the browser allows each offer to be used once
}

// Keeps the app on the device. `onUpdate(switchNow)` is called when a new version is waiting; it stays waiting until
// `switchNow` is called, which reloads the page.
export async function keepOffline(onUpdate) {
  const worker = navigator.serviceWorker;
  if (!worker) return;
  const registration = await worker.register(new URL("../sw.js", import.meta.url), { updateViaCache: "none" });
  const offer = () => {
    if (!registration.waiting || !worker.controller) return;
    onUpdate(() => {
      if (!registration.waiting) return location.reload(); // another window has switched already
      worker.addEventListener("controllerchange", () => location.reload(), { once: true });
      registration.waiting.postMessage("switch");
    });
  };
  offer();
  registration.addEventListener("updatefound", () => registration.installing?.addEventListener("statechange", offer));
  // An installed app can stay open for days, so it also looks when it comes back into view.
  document.addEventListener("visibilitychange", () => document.hidden || registration.update().catch(() => {}));
}
