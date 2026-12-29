// EPUB files. The book's HTML is only read here, never shown: it becomes blocks of text and pictures.
import { unzipSync } from "../vendor/fflate/fflate.js";
import { decodeText } from "./text.js";

const MAX_UNPACKED = 500e6; // bytes; a real book is far below this
const FONT_LOCKS = ["http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"]; // hidden fonts are common and harmless
const PICTURES = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp", svg: "image/svg+xml" };

const setOf = (names) => new Set(names.split(" "));
const NOTHING = setOf("script style iframe object embed form link meta title desc metadata template noscript audio video annotation annotation-xml");
const BLOCKS = setOf("p div section article aside header footer main nav figure figcaption blockquote pre ul ol li dl dt dd table caption tr td th h1 h2 h3 h4 h5 h6 address center body hr");
const TYPES = { h1: "h1", h2: "h2", h3: "h3", h4: "h3", h5: "h3", h6: "h3", blockquote: "quote", li: "li", pre: "pre" };
const STYLES = { b: "b", strong: "b", i: "i", em: "i", cite: "i", dfn: "i", var: "i", sup: "sup", sub: "sub" };

const MATH = setOf("math mrow mi mn mo mtext ms mspace mfrac msqrt mroot mstyle mpadded mphantom menclose msub msup msubsup munder mover munderover mmultiscripts mprescripts none mtable mtr mtd");
const MATH_TEXT = setOf("mi mn mo mtext ms");
const MATH_LOOKS = "display displaystyle scriptlevel mathvariant dir stretchy symmetric largeop movablelimits fence separator form accent accentunder lspace rspace minsize maxsize linethickness width height depth voffset columnalign rowalign columnspacing rowspacing columnlines rowlines columnspan rowspan frame notation".split(" ");

// What the book says about its parts (epub:type, role) decides what is shown but not read aloud.
const SKIPS = [
  [/\b(foot|end|rear)notes?\b/, "footnote"],
  [/\bbibliography\b/, "references"],
];

const plain = (message) => new Error(message, { cause: "plain" });
const all = (node, name) => [...node.getElementsByTagNameNS("*", name)];
const words = (node) => (node?.textContent ?? "").replace(/\s+/g, " ").trim();

export function parseEpub(bytes) {
  const zip = openZip(bytes);
  const xml = (path) => {
    const doc = parseXml(zip.read(path));
    return doc.querySelector("parsererror") ? null : doc;
  };
  if (!zip.has("META-INF/container.xml")) throw plain("This file is not an EPUB book.");
  const container = xml("META-INF/container.xml");
  const opfPath = resolve("", container && all(container, "rootfile")[0]?.getAttribute("full-path"));
  const locked = lockedFiles(zip.has("META-INF/encryption.xml") && xml("META-INF/encryption.xml"));
  const isProtected = plain("This book is copy-protected, so this app cannot open it.");
  if (locked.has(opfPath)) throw isProtected;
  const opf = zip.has(opfPath) && xml(opfPath);
  if (!opf) throw plain("This EPUB is damaged: its list of contents cannot be read.");

  const items = new Map(all(opf, "item").map((item) => [item.getAttribute("id"), {
    path: resolve(opfPath, item.getAttribute("href")),
    nav: /\bnav\b/.test(item.getAttribute("properties")),
    cover: /\bcover-image\b/.test(item.getAttribute("properties")),
    ncx: item.getAttribute("media-type") === "application/x-dtbncx+xml",
  }]));
  const spine = all(opf, "itemref").map((ref) => items.get(ref.getAttribute("idref"))?.path).filter((path) => zip.has(path));
  if (!spine.length) throw plain("This EPUB is damaged: it has no chapters.");
  if (spine.some((path) => locked.has(path))) throw isProtected;

  const titles = new Map();
  for (const kind of ["nav", "ncx"]) {
    const list = [...items.values()].find((item) => item[kind] && zip.has(item.path));
    if (list) readTitles(xml(list.path), list.path, titles);
  }

  const assets = {};
  const picture = (path) => {
    const type = pictureType(path);
    if (!type || !zip.has(path) || locked.has(path)) return null;
    assets[path] ??= new Blob([zip.read(path)], { type });
    return path;
  };
  const sections = spine.map((path) => ({
    title: titles.get(path) ?? "",
    blocks: readBlocks(parsePage(zip.read(path)), (src) => picture(resolve(path, src))),
  }));
  const coverId = all(opf, "meta").find((meta) => meta.getAttribute("name") === "cover")?.getAttribute("content");
  const coverItem = [...items.values()].find((item) => item.cover) ?? items.get(coverId);
  const cover = coverItem && pictureType(coverItem.path) && zip.has(coverItem.path) ? new Blob([zip.read(coverItem.path)], { type: pictureType(coverItem.path) }) : null;
  return { title: words(all(opf, "title")[0]), author: all(opf, "creator").map(words).filter(Boolean).join(", "), cover, sections, assets };
}

const pictureType = (path) => PICTURES[path?.split(".").pop().toLowerCase()];

// ---------- The package ----------

function openZip(bytes) {
  const sizes = new Map();
  try {
    unzipSync(bytes, { filter: ({ name, originalSize }) => void sizes.set(name, originalSize) });
  } catch {
    throw plain(bytes[0] === 0x50 && bytes[1] === 0x4b ? "This EPUB is damaged or not complete." : "This file is not an EPUB book.");
  }
  if ([...sizes.values()].reduce((sum, size) => sum + size, 0) > MAX_UNPACKED) throw plain("This EPUB is too large to open.");
  return {
    has: (path) => sizes.has(path),
    read(path) {
      try {
        return unzipSync(bytes, { filter: ({ name }) => name === path })[path];
      } catch {
        throw plain("This EPUB is damaged or not complete.");
      }
    },
  };
}

// The path inside the book that a link in the file `from` points to, or null for anything outside the book.
function resolve(from, link) {
  if (!link || /^[a-z][a-z\d+.-]*:|^\/\//i.test(link.trim())) return null;
  let path = link.trim().replace(/[?#].*$/s, "");
  try {
    path = decodeURIComponent(path);
  } catch {} // a bare % in a file name
  const parts = path.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const part of path.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}

function lockedFiles(encryption) {
  const locked = encryption ? all(encryption, "EncryptedData") : [];
  return new Set(
    locked
      .filter((data) => !FONT_LOCKS.includes(all(data, "EncryptionMethod")[0]?.getAttribute("Algorithm")))
      .map((data) => resolve("", all(data, "CipherReference")[0]?.getAttribute("URI"))),
  );
}

// Adds chapter titles by file, from an EPUB 3 nav or an EPUB 2 NCX. The first entry for a file wins.
function readTitles(doc, tocPath, titles) {
  if (!doc) return;
  const add = (link, title) => {
    const path = resolve(tocPath, link);
    if (path && title && !titles.has(path)) titles.set(path, title);
  };
  const nav = all(doc, "nav").find((n) => /\btoc\b/.test(n.getAttribute("epub:type"))) ?? all(doc, "nav")[0];
  if (nav) all(nav, "a").forEach((a) => add(a.getAttribute("href"), words(a)));
  all(doc, "navPoint").forEach((point) => add(all(point, "content")[0]?.getAttribute("src"), words(all(point, "text")[0])));
}

// ---------- The chapters ----------

// DOMParser makes a dead document: scripts do not run and nothing is loaded.
function parseXml(bytes, type = "application/xml") {
  return new DOMParser().parseFromString(decodePage(bytes), type);
}

function parsePage(bytes) {
  const doc = parseXml(bytes, "application/xhtml+xml");
  if (!doc.querySelector("parsererror")) return doc.body ?? doc.documentElement;
  // Not correct XHTML. HTML forgives it, except that it takes <title/> for an opening tag.
  const html = decodePage(bytes).replace(/<((?!br\b)[a-z]\w*)([^<>]*)\/>/gi, "<$1$2></$1>");
  return new DOMParser().parseFromString(html, "text/html").body;
}

function decodePage(bytes) {
  const named = new TextDecoder("latin1").decode(bytes.subarray(0, 200)).match(/^\s*<\?xml[^>]*encoding=["']([\w-]+)/)?.[1];
  try {
    if (named && !/^utf/i.test(named)) return new TextDecoder(named).decode(bytes);
  } catch {} // an encoding nobody knows
  return decodeText(bytes);
}

function readBlocks(root, picture) {
  const blocks = [];
  let runs = [];

  // `style` is what the text inside has from the elements around it: { type, skip, b, i, sup, sub, note }.
  function endBlock({ type, skip }) {
    if (runs.some((run) => run.text.trim())) {
      while (!runs[0].text.trim()) runs.shift();
      while (!runs.at(-1).text.trim()) runs.pop();
      if (!runs[0].math) runs[0].text = runs[0].text.replace(/^\n+/, "");
      if (!runs.at(-1).math) runs.at(-1).text = runs.at(-1).text.trimEnd();
      const isEquation = runs.length === 1 && runs[0].math; // alone in its paragraph
      blocks.push({ ...(isEquation ? { type: "math", math: runs[0].math } : { type, runs }), ...(skip && { skip }) });
    }
    runs = [];
  }

  function addText(text, { type, skip, ...looks }) {
    if (type !== "pre") {
      // Line ends in the file are only spaces, and several spaces are one. Only <br> gives a new line.
      text = text.replace(/[^\S\u00a0]+/g, " ");
      if (!runs.length || /[ \n]$/.test(runs.at(-1).text)) text = text.replace(/^ /, "");
    }
    if (!text) return;
    const last = runs.at(-1);
    if (last && !last.math && ["b", "i", "sup", "sub", "note"].every((look) => !last[look] === !looks[look])) last.text += text;
    else runs.push({ text, ...looks });
  }

  function addLineBreak() {
    const last = runs.at(-1);
    if (last && !last.math) last.text = `${last.text.replace(/ $/, "")}\n`;
  }

  function walk(node, style) {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.CDATA_SECTION_NODE) addText(child.data, style);
      else if (child.nodeType === Node.ELEMENT_NODE) walkElement(child, style);
    }
  }

  function walkElement(element, style) {
    const name = element.localName.toLowerCase();
    const meaning = `${element.getAttribute("epub:type") ?? ""} ${element.getAttribute("role") ?? ""}`;
    if (NOTHING.has(name) || /pagebreak/.test(meaning)) return;
    if (name === "br") return addLineBreak();
    if (name === "math") {
      const math = readMath(element);
      if (element.getAttribute("display") !== "block") return void (mathText(math) && runs.push({ text: mathText(math), math }));
      endBlock(style);
      return void blocks.push({ type: "math", math, ...(style.skip && { skip: style.skip }) });
    }
    if (name === "img" || name === "image") {
      const asset = picture(element.getAttribute("src") ?? element.getAttribute("href") ?? element.getAttribute("xlink:href"));
      if (!asset) return;
      endBlock(style);
      return void blocks.push({ type: "img", asset, alt: element.getAttribute("alt") ?? "" });
    }

    const skip = SKIPS.find(([pattern]) => pattern.test(meaning))?.[1] ?? (name === "figcaption" || name === "caption" ? "caption" : style.skip);
    const inside = { ...style, ...(skip && { skip }), ...(STYLES[name] && { [STYLES[name]]: true }), ...(/\bnoteref\b/.test(meaning) && { note: true }) };
    if (!BLOCKS.has(name)) return walk(element, inside);

    endBlock(style);
    if (name === "hr") return void blocks.push({ type: "hr" });
    inside.type = TYPES[name] ?? style.type;
    const rows = name === "table" && readTable(element, picture);
    if (rows) {
      [...element.children].filter((child) => child.localName === "caption").forEach((caption) => walkElement(caption, inside));
      return void blocks.push({ type: "table", rows, ...(skip && { skip }) });
    }
    if (name === "li" && element.parentNode.localName === "ol") addText(`${numberOf(element)}. `, { type: inside.type });
    walk(element, inside);
    endBlock(inside);
  }

  walk(root, { type: "p" });
  endBlock({ type: "p" });
  return blocks;
}

// The rows of a real table, or null for one that only places things on the page: its cells become paragraphs.
function readTable(table, picture) {
  const rows = all(table, "tr").map((row) => [...row.children].filter((cell) => ["td", "th"].includes(cell.localName)));
  if (rows.length < 2 || !rows.some((cells) => cells.length > 1) || all(table, "table").length) return null;
  const span = (cell, name) => Math.min(100, Math.max(1, Number.parseInt(cell.getAttribute(name), 10) || 1));
  const read = rows.map((cells) =>
    cells.map((cell) => {
      const blocks = readBlocks(cell, picture);
      if (blocks.some((block) => !block.runs && block.type !== "math")) return null;
      const runs = blocks.flatMap((block, i) => [...(i ? [{ text: "\n" }] : []), ...(block.runs ?? [{ text: mathText(block.math), math: block.math }])]);
      return { runs, header: cell.localName === "th", colSpan: span(cell, "colspan"), rowSpan: span(cell, "rowspan") };
    }),
  );
  return read.flat().includes(null) ? null : read;
}

// An equation (MathML), rebuilt from the parts and attributes that only show something.
function readMath(element) {
  const name = element.localName;
  if (name === "semantics") return element.firstElementChild ? readMath(element.firstElementChild) : { name: "mrow", attributes: {}, children: [] };
  if (!MATH.has(name) && name !== "mfenced") return { name: "mtext", attributes: {}, children: [words(element)] };
  const attributes = Object.fromEntries(MATH_LOOKS.filter((look) => element.hasAttribute(look)).map((look) => [look, element.getAttribute(look).slice(0, 100)]));
  const children = MATH_TEXT.has(name) ? [words(element)] : [...element.children].filter((child) => !NOTHING.has(child.localName)).map(readMath);
  return name === "mfenced" ? fenced(element, children) : { name, attributes, children };
}

// Browsers no longer show the brackets of <mfenced>, so they become ordinary signs.
function fenced(element, children) {
  const sign = (text) => (text ? [{ name: "mo", attributes: {}, children: [text] }] : []);
  const separators = [...(element.getAttribute("separators") ?? ",").replace(/\s/g, "")];
  const inside = children.flatMap((child, i) => (i ? [...sign(separators[i - 1] ?? separators.at(-1)), child] : [child]));
  return { name: "mrow", attributes: {}, children: [...sign(element.getAttribute("open") ?? "("), ...inside, ...sign(element.getAttribute("close") ?? ")")] };
}

const mathText = ({ children }) => children.map((child) => (typeof child === "string" ? child : mathText(child))).join("");

// The number a browser would show before this item of a numbered list, which is not part of the text.
function numberOf(item) {
  const list = item.parentNode;
  const items = [...list.children].filter((child) => child.localName === "li");
  return (Number(list.getAttribute("start")) || 1) + items.indexOf(item);
}
