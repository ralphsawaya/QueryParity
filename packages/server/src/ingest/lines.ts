/** Lines longer than this are dropped: no log entry is that large, so the input is not a log. */
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const LF = 0x0a;
const CR = 0x0d;

/**
 * Splits a byte stream into lines, accepting both LF and CRLF endings, and calls `onLine` for
 * each non-empty line. Memory use is bounded by the longest line, not by the file size.
 */
export async function forEachLine(
  stream: AsyncIterable<Buffer | Uint8Array>,
  onLine: (line: string) => void,
): Promise<void> {
  let carry: Buffer | null = null;
  let skipping = false;
  let first = true;

  const emit = (buffer: Buffer, start: number, end: number): void => {
    let stop = end;
    if (stop > start && buffer[stop - 1] === CR) stop -= 1;
    if (first) {
      first = false;
      // UTF-8 byte order mark written by some Windows editors.
      if (stop - start >= 3 && buffer[start] === 0xef && buffer[start + 1] === 0xbb && buffer[start + 2] === 0xbf) {
        start += 3;
      }
    }
    if (stop > start) onLine(buffer.toString('utf8', start, stop));
  };

  for await (const piece of stream) {
    const chunk = Buffer.isBuffer(piece) ? piece : Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength);
    let buffer: Buffer = chunk;
    let start = 0;

    if (skipping) {
      const newline = chunk.indexOf(LF);
      if (newline === -1) continue;
      skipping = false;
      start = newline + 1;
    } else if (carry) {
      buffer = Buffer.concat([carry, chunk]);
      carry = null;
    }

    for (;;) {
      const newline = buffer.indexOf(LF, start);
      if (newline === -1) break;
      emit(buffer, start, newline);
      start = newline + 1;
    }

    if (start < buffer.length) {
      if (buffer.length - start > MAX_LINE_BYTES) skipping = true;
      else carry = buffer.subarray(start);
    }
  }

  if (carry && carry.length > 0) emit(carry, 0, carry.length);
}
