// Removes, once, what an earlier test page at voice-test/ left in this browser. Nothing else on the site is touched.
import { getSetting, setSetting } from "./store.js";

export async function cleanUp() {
  if (await getSetting("cleaned")) return;
  await caches.delete("transformers-cache");
  await caches.delete("kokoro-voices");
  const scope = new URL("../voice-test/", import.meta.url).href;
  for (const registration of await navigator.serviceWorker.getRegistrations()) {
    if (registration.scope === scope) await registration.unregister();
  }
  await setSetting("cleaned", true);
}
