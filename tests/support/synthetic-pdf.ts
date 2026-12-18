/**
 * Builds small, valid, fictional PDFs for tests: one page per entry, each
 * either lines of text in the standard Helvetica font or, for `null`, a
 * page with only a drawn shape and no text (as a scanned page would have).
 */
export function syntheticPdf(
  pages: readonly (readonly string[] | null)[],
): Uint8Array {
  const objects: string[] = [];
  const add = (body: string): number => {
    objects.push(body);
    return objects.length;
  };
  const escape = (text: string) =>
    text.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)');

  const catalog = add('');
  const pagesObject = add('');
  const font = add(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  );
  const pageIds: number[] = [];
  for (const lines of pages) {
    const stream =
      lines === null
        ? '0.5 g 72 72 300 400 re f'
        : [
            'BT',
            '/F1 12 Tf',
            '72 720 Td',
            '14 TL',
            ...lines.map((line) => `(${escape(line)}) '`),
            'ET',
          ].join('\n');
    const content = add(
      `<< /Length ${String(stream.length)} >>\nstream\n${stream}\nendstream`,
    );
    pageIds.push(
      add(
        `<< /Type /Page /Parent ${String(pagesObject)} 0 R /MediaBox [0 0 612 792] ` +
          `/Resources << /Font << /F1 ${String(font)} 0 R >> >> /Contents ${String(content)} 0 R >>`,
      ),
    );
  }
  objects[catalog - 1] =
    `<< /Type /Catalog /Pages ${String(pagesObject)} 0 R >>`;
  objects[pagesObject - 1] =
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${String(id)} 0 R`).join(' ')}] ` +
    `/Count ${String(pageIds.length)} >>`;

  let output = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(output.length);
    output += `${String(index + 1)} 0 obj\n${body}\nendobj\n`;
  });
  const xref = output.length;
  output += `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    output += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  output +=
    `trailer\n<< /Size ${String(objects.length + 1)} /Root ${String(catalog)} 0 R >>\n` +
    `startxref\n${String(xref)}\n%%EOF\n`;
  return new TextEncoder().encode(output);
}
