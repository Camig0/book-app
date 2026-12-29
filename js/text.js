// Plain text files.
// Errors with cause "plain", here and in the other parsers, have a message meant for the reader.

const NUMBER = "[ivxlc]+|\\d+|(?:the )?(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|(?:thir|four|fif|six|seven|eigh|nine)teen|twenty|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last)";
const NUMBERED = new RegExp(`^(?:(?:chapter|book|part|section|canto|act|scene|letter|appendix) (?:${NUMBER})\\b|(?:prologue|epilogue|preface|foreword|introduction|afterword)\\W?$)`, "i");
const ROMAN = /^(?=[IVXLC])(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})(?:\.?$|\. )/;
const PART = 200; // paragraphs, where there are no headings

export function decodeText(bytes) {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  try {
    return new TextDecoder(encoding, { fatal: encoding === "utf-8" }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

export function parseText(bytes) {
  const text = decodeText(bytes).replace(/\r\n?/g, "\n");
  if (/[\0-\x08\x0e-\x19]/.test(text)) throw new Error("This file is not plain text.", { cause: "plain" });

  const sections = [];
  let section = null;
  let onlyHeadings = true; // several in a row belong together, as in a table of contents
  const start = (title) => {
    section = { title, blocks: [] };
    sections.push(section);
    onlyHeadings = true;
  };
  for (const chunk of text.split(/\n[^\S\n]*\n|\f/)) {
    const lines = chunk.split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
    if (!lines.length) continue;
    const joined = lines.join(" ");
    if (lines.length <= 2 && joined.length <= 100 && (NUMBERED.test(joined) || ROMAN.test(joined))) {
      if (!section || !onlyHeadings) start(joined);
      section.blocks.push({ type: "h2", runs: [{ text: joined }] });
      continue;
    }
    if (!section || (!section.title && section.blocks.length >= PART)) start("");
    // Lines longer than any hard wrap are paragraphs of their own.
    const paragraphs = lines.some((line) => line.length > 120) ? lines : [joined];
    section.blocks.push(...paragraphs.map((p) => ({ type: "p", runs: [{ text: p }] })));
    onlyHeadings = false;
  }
  if (!sections.length) throw new Error("This file has no text in it.", { cause: "plain" });
  return {
    title: text.slice(0, 5000).match(/^Title:[ \t]*(\S.*)$/m)?.[1],
    author: text.slice(0, 5000).match(/^Author:[ \t]*(\S.*)$/m)?.[1],
    sections,
  };
}
