/** Context protection, observation formatting, and ANSI stripping for LLM safety. */

const ANSI_ESCAPE_PATTERN = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

/** Remove ANSI color codes and terminal control sequences from text. */
export function stripAnsi(text: string): string {
  if (!text) return "";
  return text.replace(ANSI_ESCAPE_PATTERN, "");
}

/** Truncate text preserving head and tail lines when line count exceeds `maxLines`. */
export function truncateLines(
  text: string,
  maxLines = 400,
  headLines = 100,
  tailLines = 100,
): { text: string; truncated: boolean } {
  if (!text) return { text: "", truncated: false };

  const lines = text.match(/[^\n]*\n|[^\n]+/g) ?? [];
  if (lines.length <= maxLines) {
    return { text, truncated: false };
  }

  const head = lines.slice(0, headLines);
  const tail = tailLines > 0 ? lines.slice(-tailLines) : [];
  const omitted = lines.length - (headLines + tailLines);
  const marker = `\n[... truncated ${omitted} lines to protect agent context ...]\n`;

  return {
    text: head.join("") + marker + tail.join(""),
    truncated: true,
  };
}

/** Truncate text at `maxBytes` UTF-8 boundary cleanly. */
export function truncateBytes(text: string, maxBytes = 65536): { text: string; truncated: boolean } {
  if (!text) return { text: "", truncated: false };

  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }

  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  const sliced = buf.subarray(0, end).toString("utf8");
  return {
    text: `${sliced}\n[... truncated output exceeding ${maxBytes} bytes ...]`,
    truncated: true,
  };
}

/** Sanitize and boundedly truncate tool execution output for LLM consumption. */
export function formatObservation(
  content: string,
  options: {
    maxLines?: number;
    headLines?: number;
    tailLines?: number;
    maxBytes?: number;
  } = {},
): string {
  const cleaned = stripAnsi(content);
  const lineRes = truncateLines(
    cleaned,
    options.maxLines ?? 400,
    options.headLines ?? 100,
    options.tailLines ?? 100,
  );
  const byteRes = truncateBytes(lineRes.text, options.maxBytes ?? 65536);
  return byteRes.text;
}
