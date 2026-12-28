// GitHub Pages cannot send the two headers that let WebAssembly use several threads,
// so this service worker adds them to the page's own files. It stores nothing.
addEventListener("install", () => skipWaiting());

addEventListener("fetch", (event) => {
  const { request } = event;
  if (new URL(request.url).origin !== location.origin) return;
  if (request.cache === "only-if-cached" && request.mode !== "same-origin") return;
  event.respondWith(addHeaders(request));
});

async function addHeaders(request) {
  const response = await fetch(request);
  if (response.status === 0) return response; // a redirect: the browser follows it
  const headers = new Headers(response.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "credentialless");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
