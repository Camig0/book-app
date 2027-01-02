# Book App

Read your own books, and have them read aloud, in the browser. EPUB, PDF and plain text files. For Chrome on Android and on computers.

- Open <https://camig0.github.io/book-app/> and press **Add books**. It can be installed and then works without a connection.
- Books, places and bookmarks stay on the device. There is no account and no server, and the app loads nothing from other sites. **Settings** saves everything to one backup file, and loads it again.
- Reading aloud uses the device's own voices. Voices marked "needs the internet" send the text to the company that makes them.

No build step: the files here are the app. `js/ui.js`, `index.html` and `app.css` make up its look; the other files in `js/` know nothing about it. The version and file list at the top of `sw.js` have to be renewed after every change. After a change of `js/layout.js` that can divide a page into other paragraphs, also raise `LAYOUT` at its top, so that stored pages are made again.

Libraries, each with its licence beside it: [fflate](https://github.com/101arrowz/fflate) (MIT) in `vendor/fflate`, [PDF.js](https://github.com/mozilla/pdf.js) (Apache 2.0) in `vendor/pdfjs`: version 6.5.438, the legacy build, which also runs in browsers a few versions behind and contains parts of [core-js](https://github.com/zloirock/core-js) (MIT).
