export interface SseEvent {
  event: string;
  data: string;
}

/** Guards against a proxy that never sends a blank line. Real snapshots are about 1 KB. */
const MAX_BUFFER = 1_000_000;

/**
 * Incremental parser for the event-stream format. The browser's EventSource cannot
 * send an Authorization header, so the stream is read with fetch and parsed here.
 * Feed it text in chunks of any size. Lines may end in LF, CR or CRLF.
 */
export class SseParser {
  private buffer = '';
  private event = '';
  private data: string[] = [];
  private started = false;

  constructor(private readonly onEvent: (event: SseEvent) => void) {}

  feed(chunk: string): void {
    if (!chunk) return;
    this.buffer += this.started ? chunk : chunk.replace(/^\uFEFF/, '');
    this.started = true;
    let start = 0;
    for (;;) {
      const end = this.nextLineEnd(start);
      if (end === null) break;
      this.line(this.buffer.slice(start, end.at));
      start = end.next;
    }
    this.buffer = this.buffer.slice(start);
    if (this.buffer.length > MAX_BUFFER) throw new Error('Event stream line too long');
  }

  private nextLineEnd(from: number): { at: number; next: number } | null {
    for (let i = from; i < this.buffer.length; i++) {
      const char = this.buffer[i];
      if (char === '\n') return { at: i, next: i + 1 };
      if (char === '\r') {
        // A CR at the end of a chunk may be half of a CRLF. Wait for the rest.
        if (i + 1 === this.buffer.length) return null;
        return { at: i, next: this.buffer[i + 1] === '\n' ? i + 2 : i + 1 };
      }
    }
    return null;
  }

  private line(line: string): void {
    if (line === '') {
      if (this.data.length) this.onEvent({ event: this.event || 'message', data: this.data.join('\n') });
      this.event = '';
      this.data = [];
      return;
    }
    if (line.startsWith(':')) return; // Comment, used by the backend as a heartbeat.
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const raw = colon === -1 ? '' : line.slice(colon + 1);
    const value = raw.startsWith(' ') ? raw.slice(1) : raw;
    if (field === 'event') this.event = value;
    else if (field === 'data') this.data.push(value);
  }
}
