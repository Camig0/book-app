// Keeps the whole app on the device, so it opens without a connection.
// The next two lines are written by the stamp tool: a hash of the files, and their list.
const VERSION = "3934ba814102";
const FILES = ["./","app.css","icons/icon-180.png","icons/icon-192.png","icons/icon-512.png","icons/icon.svg","icons/maskable-512.png","js/backup.js","js/cleanup.js","js/contents.js","js/epub.js","js/import.js","js/install.js","js/layout.js","js/pageview.js","js/pdf.js","js/sentences.js","js/speech.js","js/store.js","js/text.js","js/ui.js","manifest.webmanifest","vendor/fflate/fflate.js","vendor/pdfjs/pdf.min.mjs","vendor/pdfjs/pdf.worker.min.mjs","vendor/pdfjs/standard_fonts/FoxitDingbats.pfb","vendor/pdfjs/standard_fonts/FoxitFixed.pfb","vendor/pdfjs/standard_fonts/FoxitFixedBold.pfb","vendor/pdfjs/standard_fonts/FoxitFixedBoldItalic.pfb","vendor/pdfjs/standard_fonts/FoxitFixedItalic.pfb","vendor/pdfjs/standard_fonts/FoxitSerif.pfb","vendor/pdfjs/standard_fonts/FoxitSerifBold.pfb","vendor/pdfjs/standard_fonts/FoxitSerifBoldItalic.pfb","vendor/pdfjs/standard_fonts/FoxitSerifItalic.pfb","vendor/pdfjs/standard_fonts/FoxitSymbol.pfb","vendor/pdfjs/standard_fonts/LiberationSans-Bold.ttf","vendor/pdfjs/standard_fonts/LiberationSans-BoldItalic.ttf","vendor/pdfjs/standard_fonts/LiberationSans-Italic.ttf","vendor/pdfjs/standard_fonts/LiberationSans-Regular.ttf","vendor/pdfjs/wasm/jbig2.wasm","vendor/pdfjs/wasm/openjpeg.wasm","vendor/pdfjs/wasm/qcms_bg.wasm"];

const PREFIX = "book-app-";
const CACHE = PREFIX + VERSION;

addEventListener("install", (event) => {
  // "reload" goes past the browser's own cache, which may still hold older copies.
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES.map((file) => new Request(file, { cache: "reload" })))));
});

addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((name) => name.startsWith(PREFIX) && name !== CACHE).map((name) => caches.delete(name))))
      .then(() => clients.claim()),
  );
});

// A new version waits until the reader asks for it.
addEventListener("message", (event) => {
  if (event.data === "switch") skipWaiting();
});

addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET" || !request.url.startsWith(registration.scope)) return;
  event.respondWith(
    caches
      .open(CACHE)
      .then((cache) => cache.match(request.mode === "navigate" ? "./" : request, { ignoreSearch: true }))
      .then((found) => found ?? fetch(request)),
  );
});
