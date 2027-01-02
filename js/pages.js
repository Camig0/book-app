// Shows the original pages of a PDF in one long scroll, inside the container it is given, and marks a sentence on them.
// It sets sizes and positions only. Looks come from app.css, by the classes "sheet", "mark" and "spot".
import { boxesFor } from "./layout.js";
import { blockText, splitSentences } from "./sentences.js";

const MAX_PIXELS = 8e6; // of one drawn page: beyond this a phone runs out of memory
const ZOOM = { min: 0.3, max: 6 }; // 1 = the page fills the width
const WIDE = 1000; // pixels: on a wider screen a page does not fill the whole width at first
const EDGE = 8; // points left free on each side of a column that fills the width

const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

// Tells scrolling by hand from scrolling by the app. Returns the function with which the app scrolls.
export function trackScroll(scroller, onHand, signal) {
  let byAppUntil = 0;
  const byHand = () => (byAppUntil = 0);
  for (const name of ["wheel", "touchmove", "pointerdown", "keydown", "scrollend"]) scroller.addEventListener(name, byHand, { passive: true, signal });
  scroller.addEventListener("scroll", () => performance.now() > byAppUntil && onHand(), { passive: true, signal });
  return (left, top, behavior) => {
    left = Math.round(clamp(left, 0, scroller.scrollWidth - scroller.clientWidth));
    top = Math.round(clamp(top, 0, scroller.scrollHeight - scroller.clientHeight));
    if (Math.abs(left - scroller.scrollLeft) < 1 && Math.abs(top - scroller.scrollTop) < 1) return;
    byAppUntil = performance.now() + 2000; // in case "scrollend" never comes
    scroller.scrollTo({ left, top, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : behavior });
  };
}

// `contents` is that of an open PDF, see contents.js.
export function createPageView(container, { contents, onHand, onError }) {
  const { sections, ready, draw } = contents;
  const closing = new AbortController();
  const { signal } = closing;
  const scroll = trackScroll(container, onHand, signal);
  let zoom = Math.min(1, WIDE / innerWidth);
  let fitted = zoom === 1 ? "width" : null; // "width", "column" or null after zooming freely
  let column = null; // the one that fills the width: { page, range }

  const sheets = sections.map(({ width, height }, page) => {
    const sheet = document.createElement("div");
    sheet.className = "sheet";
    sheet.ariaLabel = `Page ${page + 1}`;
    Object.assign(sheet.style, { position: "relative", width: "calc(var(--zoom) * 100%)", aspectRatio: `${width} / ${height}` });
    return sheet;
  });
  container.replaceChildren(...sheets);
  Object.assign(container.style, { touchAction: "pan-x pan-y", overflowAnchor: "none" });
  container.style.setProperty("--zoom", zoom);

  // ---------- Drawing the pages near the screen ----------

  let isDrawing = false;
  let settling = null; // a timer, while the size is changing
  const near = new Set();
  const drawn = new Map(); // width in pixels by page

  const observer = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) {
        const page = sheets.indexOf(target);
        if (isIntersecting) near.add(page), ready(page);
        else if (near.delete(page)) drop(page);
      }
      drawNear();
    },
    { root: container, rootMargin: "100% 0px" },
  );
  sheets.forEach((sheet) => observer.observe(sheet));

  function drop(page) {
    const canvas = sheets[page].querySelector("canvas");
    if (canvas) canvas.width = canvas.height = 0; // gives the memory back at once
    canvas?.remove();
    drawn.delete(page);
  }

  function pixelsFor(page) {
    const { width, height } = sections[page];
    return Math.round(Math.min(sheets[page].clientWidth * devicePixelRatio, Math.sqrt((MAX_PIXELS * width) / height)));
  }

  function nextToDraw() {
    const now = pageNow();
    const waiting = [...near].filter((page) => (settling ? !drawn.has(page) : Math.abs((drawn.get(page) ?? 0) - pixelsFor(page)) > 1));
    return waiting.sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0];
  }

  async function drawNear() {
    if (isDrawing) return;
    isDrawing = true;
    for (let page; !signal.aborted && (page = nextToDraw()) !== undefined; ) {
      const width = pixelsFor(page);
      const canvas = document.createElement("canvas");
      Object.assign(canvas.style, { display: "block", width: "100%", height: "100%" });
      try {
        await draw(page, canvas, width);
      } catch (error) {
        if (!signal.aborted) onError(error); // the page stays blank
      }
      if (!near.has(page)) canvas.width = canvas.height = 0;
      else {
        drop(page);
        sheets[page].prepend(canvas);
        drawn.set(page, width);
      }
    }
    isDrawing = false;
  }

  // ---------- Sizes and positions ----------

  // Where a point of a page lies in the whole scroll. Points count from the top left of the page.
  function locate(page, x, y) {
    const sheet = sheets[page].getBoundingClientRect();
    const view = container.getBoundingClientRect();
    return {
      left: sheet.left - view.left + container.scrollLeft + (x / sections[page].width) * sheet.width,
      top: sheet.top - view.top + container.scrollTop + (y / sections[page].height) * sheet.height,
    };
  }

  // The page at a height on the screen, and the point of that page.
  function pointAt(x, y) {
    let page = 0;
    for (let end = sheets.length; end - page > 1; ) {
      const middle = (page + end) >> 1;
      if (sheets[middle].offsetTop <= container.scrollTop + y) page = middle;
      else end = middle;
    }
    const { left, top } = locate(page, 0, 0);
    const sheet = sheets[page].getBoundingClientRect();
    const { width, height } = sections[page];
    return { page, x: ((container.scrollLeft + x - left) / sheet.width) * width, y: ((container.scrollTop + y - top) / sheet.height) * height };
  }

  const pageNow = () => (atEnd() ? sheets.length - 1 : pointAt(0, container.clientHeight / 3).page);
  const atEnd = () => container.scrollTop + container.clientHeight >= container.scrollHeight - 4;

  function setZoom(next) {
    zoom = clamp(next, ZOOM.min, ZOOM.max);
    container.style.setProperty("--zoom", zoom);
    clearTimeout(settling);
    settling = setTimeout(() => {
      settling = null;
      drawNear();
    }, 200);
  }

  // Zooms so that the point under (x, y) of the screen stays there.
  function zoomAt(next, x, y) {
    const point = pointAt(x, y);
    setZoom(next);
    fitted = null;
    const { left, top } = locate(point.page, point.x, point.y);
    scroll(left - x, top - y, "instant");
  }

  // The narrowest column that a box lies in, as [left, right]. A box wider than every column gets all of them.
  function columnOf({ page, x, w = 0 }) {
    const { width } = sections[page];
    const columns = (sections[page].columns ?? []).toSorted((a, b) => a[1] - a[0] - (b[1] - b[0]));
    if (!columns.length) return [0, width];
    const isIn = ([left, right]) => x > left - EDGE && x + w < right + EDGE;
    const distance = ([left, right]) => Math.max(left - x, x - right);
    if (!w) return columns.toSorted((a, b) => distance(a) - distance(b))[0];
    return columns.find(isIn) ?? [Math.min(...columns.map((c) => c[0])), Math.max(...columns.map((c) => c[1]))];
  }

  // Makes the column of a box fill the width. Returns how far to scroll to the right for it.
  function fitColumn(box) {
    const range = columnOf(box);
    column = { page: box.page, range };
    const next = sections[box.page].width / (range[1] - range[0] + 2 * EDGE);
    if (Math.abs(next / zoom - 1) > 0.02) setZoom(next);
    return locate(box.page, range[0] - EDGE, 0).left;
  }

  let anchor = { page: 0, x: 0, y: 0 }; // the point at the top left of the screen
  let room = container.clientWidth;
  const watcher = new ResizeObserver(() => {
    if (!container.clientWidth || container.clientWidth === room) return;
    room = container.clientWidth;
    if (fitted === "column") setZoom(sections[column.page].width / (column.range[1] - column.range[0] + 2 * EDGE));
    else setZoom(zoom); // draws them again
    const { left, top } = locate(anchor.page, anchor.x, anchor.y);
    scroll(left, top, "instant");
  });
  watcher.observe(container);
  container.addEventListener("scroll", () => (anchor = pointAt(0, 0)), { passive: true, signal });

  // ---------- Pinching, with two fingers or on a trackpad ----------

  let pinch = null; // { distance, zoom } when the fingers came down

  function fingers({ touches: [a, b] }) {
    const { left, top } = container.getBoundingClientRect();
    return { distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), x: (a.clientX + b.clientX) / 2 - left, y: (a.clientY + b.clientY) / 2 - top };
  }

  container.addEventListener("touchstart", (event) => (pinch = event.touches.length === 2 ? { ...fingers(event), zoom } : null), { passive: true, signal });
  container.addEventListener("touchend", () => (pinch = null), { passive: true, signal });
  container.addEventListener(
    "touchmove",
    (event) => {
      if (!pinch || event.touches.length !== 2) return;
      event.preventDefault();
      const { distance, x, y } = fingers(event);
      // The point between the fingers stays between them, also when both move.
      container.scrollBy(pinch.x - x, pinch.y - y);
      Object.assign(pinch, { x, y });
      zoomAt((pinch.zoom * distance) / pinch.distance, x, y);
      onHand();
    },
    { passive: false, signal },
  );
  container.addEventListener(
    "wheel",
    (event) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      const { left, top } = container.getBoundingClientRect();
      zoomAt(zoom * Math.exp(-clamp(event.deltaY, -50, 50) / 100), event.clientX - left, event.clientY - top);
      onHand();
    },
    { passive: false, signal },
  );

  // ---------- Sentences on the page ----------

  let marks = [];

  // The boxes of a sentence, line by line, in points. For a figure, a table or an equation it is the whole of it.
  function boxesOf({ section, block, offset, text = " " }) {
    const found = sections[section].blocks?.[block];
    if (!found) return [];
    return found.type === "onpage" ? [{ page: found.page, ...found.rect }] : boxesFor(found, offset, offset + text.length);
  }

  function mark(boxes, className) {
    marks.forEach((element) => element.remove());
    marks = boxes.map(({ page, x, y, w, h }) => {
      const { width, height } = sections[page];
      const element = document.createElement("div");
      element.className = className;
      const part = (n, whole) => `${(100 * n) / whole}%`;
      Object.assign(element.style, { position: "absolute", left: part(x, width), top: part(y, height), width: part(w, width), height: part(h, height) });
      sheets[page].append(element);
      return element;
    });
  }

  function isOnScreen({ page, x, y, w, h }) {
    const a = locate(page, x, y);
    const b = locate(page, x + w, y + h);
    const { scrollLeft, scrollTop, clientWidth, clientHeight } = container;
    return b.top > scrollTop && a.top < scrollTop + clientHeight && b.left > scrollLeft && a.left < scrollLeft + clientWidth;
  }

  function scrollToPlace(place) {
    const [box] = place.block || place.offset ? boxesOf(place) : [];
    const left = fitted === "column" ? fitColumn(box ?? { page: place.section, x: 0 }) : box ? locate(box.page, box.x, 0).left : 0;
    const isSeen = left >= container.scrollLeft && left < container.scrollLeft + 0.8 * container.clientWidth;
    const { top } = locate(box?.page ?? place.section, 0, box?.y ?? 0);
    scroll(fitted === "column" ? left : isSeen ? container.scrollLeft : left - 12, top - (box ? 12 : 0), "instant");
  }

  // The pages on the screen, and the one before, from which a sentence can run on.
  function pagesInSight() {
    const from = Math.max(0, pointAt(0, 0).page - 1);
    const to = pointAt(0, container.clientHeight).page;
    return Array.from({ length: to - from + 1 }, (_, i) => from + i);
  }

  // Scrolls to the part of a sentence that lies in its first column, unless it can already be read comfortably.
  function follow(boxes) {
    const [first] = boxes;
    const part = boxes.filter((box) => box.page === first.page && box.x < first.x + first.w && box.x + box.w > first.x);
    const edge = (pick, of) => pick(...part.map(of));
    const before = zoom;
    let left = fitted === "column" ? fitColumn({ ...first, x: edge(Math.min, (b) => b.x), w: edge(Math.max, (b) => b.x + b.w) - edge(Math.min, (b) => b.x) }) : null;
    const start = locate(first.page, edge(Math.min, (b) => b.x), edge(Math.min, (b) => b.y));
    const end = locate(first.page, edge(Math.max, (b) => b.x + b.w), edge(Math.max, (b) => b.y + b.h));
    const { scrollLeft, scrollTop, clientWidth, clientHeight } = container;
    if (left === null) {
      const isSeen = start.left >= scrollLeft && end.left <= scrollLeft + clientWidth;
      left = isSeen ? scrollLeft : Math.min(start.left - 12, (start.left + end.left - clientWidth) / 2);
      if (end.left - start.left > clientWidth) left = start.left - 12;
    }
    const isComfortable = start.top >= scrollTop && (end.top < scrollTop + 0.8 * clientHeight || start.top < scrollTop + 0.35 * clientHeight);
    scroll(left, isComfortable ? scrollTop : start.top - 0.2 * clientHeight, zoom === before ? "smooth" : "instant");
  }

  // ---------- What the reader's screen uses ----------

  return {
    scroller: container,

    // A promise: after it, everything in sight is known to the functions below.
    ready: () => Promise.all(pagesInSight().map(ready)),

    // Scrolls to a place, at the top of the screen: first to its page, then, when that is ready, to the sentence.
    async show(place) {
      scrollToPlace({ section: place.section, block: 0, offset: 0 });
      await ready(place.section);
      if (!signal.aborted) scrollToPlace(place);
    },

    // Marks a sentence, or nothing, and if `mayFollow`, brings it into view.
    highlight(sentence, mayFollow) {
      const boxes = sentence ? boxesOf(sentence) : [];
      mark(boxes, "mark");
      if (mayFollow && boxes.length) follow(boxes);
    },

    // Marks one place on a page, such as a figure, and shows it.
    showSpot(page, rect) {
      const box = { page, ...rect };
      mark([box], "spot");
      follow([box]);
    },

    isVisible: (sentence) => boxesOf(sentence).some(isOnScreen),
    atEnd,
    pageNow,

    // The first sentence that starts in sight, in reading order. A sentence can start on the page before.
    firstVisible() {
      let fallback = null;
      for (const section of pagesInSight()) {
        for (const [block, found] of (sections[section].blocks ?? []).entries()) {
          const text = blockText(found);
          if (!boxesOf({ section, block, offset: 0, text: text || " " }).some(isOnScreen)) continue;
          for (const { offset, text: sentence } of text ? splitSentences(text) : [{ offset: 0, text: " " }]) {
            const place = { section, block, offset };
            const boxes = boxesOf({ ...place, text: sentence });
            if (boxes.length && isOnScreen(boxes[0]) && !found.skip) return place;
            if (boxes.some(isOnScreen)) fallback ??= place;
          }
        }
      }
      return fallback ?? { section: pageNow(), block: 0, offset: 0 };
    },

    fitNow: () => fitted,
    zoom: (factor) => zoomAt(zoom * factor, container.clientWidth / 2, container.clientHeight / 2),

    // Fits the width of the page, or of the column with the sentence given, or else of the one in the middle of the screen.
    fit(what, sentence) {
      const point = (sentence && boxesOf(sentence)[0]) || pointAt(container.clientWidth / 2, container.clientHeight / 2);
      const height = locate(point.page, 0, point.y).top - container.scrollTop; // stays at this height on the screen
      fitted = what;
      if (what === "width") setZoom(1);
      const left = what === "width" ? 0 : fitColumn(point);
      scroll(left, locate(point.page, 0, point.y).top - height, "instant");
    },

    close() {
      closing.abort();
      observer.disconnect();
      watcher.disconnect();
      clearTimeout(settling);
      near.clear();
      drawn.forEach((_, page) => drop(page));
      container.replaceChildren();
    },
  };
}
