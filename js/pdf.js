// PDF files, through pdf.js: reading the text with its positions, and drawing pages. Pages count from 0.
import { measure } from "./layout.js";

const VENDOR = new URL("../vendor/pdfjs/", import.meta.url).href;
const COVER = 400; // pixels wide
const CLEAN = 50; // pages after which pdf.js lets go of their fonts, or memory would grow with every page
const SAMPLE = 30; // pages, from all over the book, that are looked at to learn its type

const plain = (message) => new Error(message, { cause: "plain" });

// Opens a PDF, which is read bit by bit as it is needed. Returns { doc, close }.
async function open(file) {
  const pdfjs = await import("../vendor/pdfjs/pdf.min.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = `${VENDOR}pdf.worker.min.mjs`;
  const range = new pdfjs.PDFDataRangeTransport(file.size, null);
  let isClosed = false;
  range.requestDataRange = async (from, to) => {
    const bytes = new Uint8Array(await file.slice(from, to).arrayBuffer());
    if (!isClosed) range.onDataRange(from, bytes); // nobody waits for it any more after closing
  };
  const task = pdfjs.getDocument({
    range,
    rangeChunkSize: 2 ** 18,
    disableAutoFetch: true,
    disableStream: true,
    wasmUrl: `${VENDOR}wasm/`,
    standardFontDataUrl: `${VENDOR}standard_fonts/`,
    fontExtraProperties: true, // gives the names of fonts, which layout.js needs
    verbosity: 0,
  });
  const close = () => {
    isClosed = true;
    task.destroy();
  };
  try {
    return { doc: await task.promise, close };
  } catch (error) {
    close();
    if (error.name === "PasswordException") throw plain("This PDF is locked with a password, so this app cannot open it.");
    if (error.name === "InvalidPDFException") throw plain("This PDF is damaged or not complete.");
    throw error;
  }
}

// The type of the book, or null for a scan. `read(page)` gives a page as `pageReader` does.
export async function learnType(read, length) {
  const count = Math.min(SAMPLE, length);
  const sample = [];
  for (let i = 0; i < count; i++) {
    const page = await read(Math.floor((i * length) / count)).catch(() => null);
    if (page) sample.push(page);
  }
  return sample.some((page) => page.pieces.some((piece) => piece.text.trim())) ? measure(sample) : null;
}

// For the reader: { draw(page, canvas, width), read(page), close() }.
export async function openPdf(file) {
  const { doc, close } = await open(file);
  let read = pageReader(doc);
  let busy = 0;
  let used = 0; // pages since the last cleaning
  let cleaning = null; // a promise, during which nothing else may happen

  async function clean() {
    used = 0;
    await doc.cleanup().catch(() => {});
    read = pageReader(doc);
    cleaning = null;
  }

  const counted = (action) => async (...args) => {
    while (cleaning) await cleaning;
    busy++;
    try {
      return await action(...args);
    } finally {
      used++;
      if (--busy === 0 && used >= CLEAN) cleaning = clean();
    }
  };
  return { close, draw: counted((index, canvas, width) => draw(doc, index, canvas, width)), read: counted((index) => read(index)) };
}

async function draw(doc, index, canvas, width) {
  const page = await doc.getPage(index + 1);
  const viewport = page.getViewport({ scale: width / page.getViewport({ scale: 1 }).width });
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  await page.render({ canvas, viewport }).promise;
  page.cleanup();
}

// What is stored of a PDF when it is added. Its pages are analysed later: see contents.js.
export async function parsePdf(file) {
  const { doc, close } = await open(file);
  try {
    const { info } = await doc.getMetadata().catch(() => ({ info: {} }));
    const facts = await learnType(pageReader(doc), doc.numPages);
    const sections = [];
    for (let index = 0; index < doc.numPages; index++) sections.push(await sizeOf(doc, index));
    const canvas = new OffscreenCanvas(1, 1);
    const cover = await draw(doc, 0, canvas, COVER).then(() => canvas, () => null);
    // Many PDFs carry the name of the file they were made from instead of a title.
    const title = /\.\w{2,4}$|^Microsoft Word|^untitled/i.test(info.Title ?? "") ? "" : info.Title;
    return {
      title,
      author: info.Author,
      cover,
      sections,
      outline: await readOutline(doc).catch(() => null),
      labels: await doc.getPageLabels().catch(() => null),
      facts,
    };
  } finally {
    close();
  }
}

async function sizeOf(doc, index) {
  try {
    const { width, height } = (await doc.getPage(index + 1)).getViewport({ scale: 1 });
    return { width, height };
  } catch {
    return { width: 612, height: 792 };
  }
}

// Returns a function that gives the size of a page and its pieces of text, for layout.js.
function pageReader(doc) {
  const fonts = new Map(); // names by pdf.js's own ids

  return async (index) => {
    const page = await doc.getPage(index + 1);
    const { width, height, transform } = page.getViewport({ scale: 1 });
    const [a, b, c, d, e, f] = transform;
    const { items } = await page.getTextContent();
    await learnFonts(page, new Set(items.map((item) => item.fontName)));
    page.cleanup();
    const pieces = items.map(({ str, transform: t, width: w, fontName }) => ({
      text: str,
      x: a * t[4] + c * t[5] + e,
      y: b * t[4] + d * t[5] + f,
      w,
      size: Math.hypot(t[2], t[3]),
      font: fonts.get(fontName) ?? "",
      isTurned: Math.abs(b * t[0] + d * t[1]) > Math.abs(a * t[0] + c * t[1]), // the direction of the writing, on the page as shown
    }));
    return { width, height, pieces };
  };

  async function learnFonts(page, ids) {
    const unknown = [...ids].filter((id) => id && !fonts.has(id));
    if (!unknown.length) return;
    await page.getOperatorList();
    for (const id of unknown) {
      const font = await Promise.race([new Promise((resolve) => page.commonObjs.get(id, resolve)), new Promise((resolve) => setTimeout(resolve, 1000))]);
      fonts.set(id, (font?.name ?? "").replace(/^[A-Z]{6}\+/, "")); // without the mark of a font that holds only some letters
    }
  }
}

// The PDF's own bookmarks as a flat list: [{ title, level, section }], or null without any.
async function readOutline(doc) {
  const entries = [];
  async function read(items, level) {
    for (const { title, dest, items: inside } of items ?? []) {
      const [page] = (typeof dest === "string" ? await doc.getDestination(dest) : dest) ?? [];
      const index = page && typeof page === "object" ? await doc.getPageIndex(page).catch(() => null) : page;
      if (Number.isInteger(index) && index >= 0 && index < doc.numPages) entries.push({ title: title.replace(/\s+/g, " ").trim().slice(0, 300) || "Untitled", level, section: index });
      await read(inside, level + 1);
    }
  }
  await read(await doc.getOutline(), 0);
  return entries.length ? entries : null;
}
