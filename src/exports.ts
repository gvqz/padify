/**
 * Note export — the download family. One place owns every way a note
 * leaves the app: plain text, PDF, docx, standalone HTML, plus the
 * file-name convention ("Notes-<date>.<ext>") that goes with them.
 *
 * The heavy libraries (jspdf, docx) ride lazy chunks fetched on first
 * use — never on boot. Blob URLs are revoked right after the click so
 * repeated exports don't leak.
 *
 * Consumers: the app's download menu (app.ts) and the picture-in-picture
 * window's save button (pip-window.ts).
 */

import { showToast } from './ui/toast';

/** The honest answer when a lazy export chunk cannot fetch (offline PWA)
 *  or the export itself throws — silence would read as a dead button. */
function announceExportFailure(): void {
  showToast('Export failed — check your connection and try again.');
}

/** `DD-MM-YYYY` — day and month zero-padded so the dated stem keeps the
 *  same width all year: `Notes-01-12-2026`, never `Notes-1-12-2026`. */
function getCurrentDate(): string {
  const currentDate = new Date();
  const day = String(currentDate.getDate()).padStart(2, '0');
  const month = String(currentDate.getMonth() + 1).padStart(2, '0');

  return day + '-' + month + '-' + currentDate.getFullYear();
}

/** The dated stem the note-file names fall back to when a note has no
 * title of its own — shared by the text family here and the .padify /
 * .excalidraw saves (see padify-file.ts). */
export function getDatedFileStem(): string {
  return 'Notes-' + getCurrentDate();
}

export function getFileName(): string {
  return 'Notes-' + getCurrentDate() + '.txt';
}

export function getPdfFileName(): string {
  return 'Notes-' + getCurrentDate() + '.pdf';
}

export function getDocxFileName(): string {
  return 'Notes-' + getCurrentDate() + '.docx';
}

export function getHtmlFileName(): string {
  return 'Notes-' + getCurrentDate() + '.html';
}

export function getMarkdownFileName(): string {
  return 'Notes-' + getCurrentDate() + '.md';
}

export function saveTextAsFile(
  textToWrite: string,
  fileNameToSaveAs: string,
  mime: string = 'text/plain',
): void {
  const textFileAsBlob = new Blob([textToWrite], { type: mime });
  const downloadLink = document.createElement('a');
  downloadLink.download = fileNameToSaveAs;
  downloadLink.innerHTML = 'Download File';

  const webkitURL = (window as Window & { webkitURL?: typeof URL }).webkitURL;
  const url =
    webkitURL != null
      ? webkitURL.createObjectURL(textFileAsBlob)
      : window.URL.createObjectURL(textFileAsBlob);
  downloadLink.href = url;
  if (webkitURL == null) {
    downloadLink.style.display = 'none';
    document.body.appendChild(downloadLink);
  }

  downloadLink.click();

  // Revoke the Blob URL after the click is dispatched. Without this every
  // export leaks a Blob reference (and its URL mapping) until the document
  // is unloaded — repeated exports bloat memory and the browser's URL table.
  // The 0 ms timeout lets Safari flush the navigation before the URL is
  // taken back; modern browsers honour the click synchronously.
  setTimeout(() => URL.revokeObjectURL(url), 0);

  // The Firefox path (no webkitURL) appends the anchor to the body — take
  // it back out, or every text export leaks a hidden 'Download File' link
  // into the DOM for the session.
  if (webkitURL == null) {
    downloadLink.remove();
  }
}

export function exportNotesAsPDF(textToWrite: string, fileNameToSaveAs: string): void {
  // jsPDF is heavy, so it is only fetched when a PDF export is requested.
  void import('jspdf')
    .then(({ jsPDF }) => {
      const pdf = new jsPDF();
      const marginLeft = 10;
      const marginTop = 10;

      // Width of text area
      const maxWidth = 180;

      const lineHeight = 10;

      // Height of a single page
      const pageHeight = pdf.internal.pageSize.height;

      // Initial Y position for text
      let yPosition = marginTop;

      // Split content into lines that fit within maxWidth
      const lines = pdf.splitTextToSize(textToWrite, maxWidth);

      lines.forEach((line: string) => {
        if (yPosition + lineHeight > pageHeight - marginTop) {
          pdf.addPage(); // Add a new page if content exceeds page height
          yPosition = marginTop; // Reset Y position for new page
        }
        pdf.text(line, marginLeft, yPosition);
        yPosition += lineHeight;
      });

      pdf.save(fileNameToSaveAs);
    })
    .catch(announceExportFailure);
}

export function exportNotesAsDocx(textToWrite: string, fileNameToSaveAs: string): void {
  // The docx bundle is heavy, so it is only fetched on demand. The inner
  // promise returns through the chain, so one catch answers both a failed
  // chunk fetch and a failed pack.
  void import('docx')
    .then(({ Document, Paragraph, TextRun, Packer }) => {
      // OOXML renders literal newlines inside <w:t> as nothing — the whole
      // multi-line note used to land as one paragraph on one line. One
      // Paragraph per line (blank lines become empty paragraphs, exactly
      // how Word represents a blank line) keeps the note's structure.
      const paragraphs = textToWrite.split(/\r?\n/).map(
        (line) =>
          new Paragraph({
            children: line === '' ? [] : [new TextRun({ text: line })],
          }),
      );

      const doc = new Document({
        sections: [
          {
            properties: {},
            children: paragraphs,
          },
        ],
      });

      return Packer.toBlob(doc).then((blob) => {
        const downloadLink = document.createElement('a');
        const url = window.URL.createObjectURL(blob);
        downloadLink.href = url;
        downloadLink.download = fileNameToSaveAs;
        document.body.appendChild(downloadLink);
        downloadLink.click();
        document.body.removeChild(downloadLink);
        // Release the Blob reference so repeated exports don't leak.
        setTimeout(() => URL.revokeObjectURL(url), 0);
      });
    })
    .catch(announceExportFailure);
}

export function downloadHTML(htmlContent: string, fileNameToSaveAs: string): void {
  // `htmlContent` arrives pre-sanitised from the editor's formatting subset.
  // The wrapper must NOT pre-wrap: the content is real block HTML, and for
  // markdown notes the owned renderer's pretty-printed newlines would paint
  // as phantom blank lines in the exported file.
  const html = `<html>
        <head><meta charset="utf-8"><title>Notes</title></head>
        <body>
            <div style="word-wrap: break-word; overflow-wrap: break-word; font-family: system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 16px; line-height: 1.55; padding: 24px;">${htmlContent}</div>
        </body>
    </html>`;

  const blob = new Blob([html], { type: 'text/html' });
  const a = document.createElement('a');
  const url = URL.createObjectURL(blob);
  a.href = url;
  a.download = fileNameToSaveAs;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Release the Blob reference so repeated exports don't leak.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
