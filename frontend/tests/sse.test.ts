import { describe, expect, it } from 'vitest';
import { SseParser, type SseEvent } from '../src/live/sse';

function parse(chunks: string[]): SseEvent[] {
  const events: SseEvent[] = [];
  const parser = new SseParser((event) => events.push(event));
  for (const chunk of chunks) parser.feed(chunk);
  return events;
}
const wire = 'event: order\ndata: {"id":"a"}\n\n: keepalive\n\nevent: order\ndata: {"id":"b"}\n\n';
const expected = [
  { event: 'order', data: '{"id":"a"}' },
  { event: 'order', data: '{"id":"b"}' },
];

describe('SSE parser', () => {
  it('reads the backend format and ignores heartbeats', () => {
    expect(parse([wire])).toEqual(expected);
  });
  it('gives the same result for every chunk boundary and line ending', () => {
    for (const text of [wire, wire.replaceAll('\n', '\r\n'), wire.replaceAll('\n', '\r')]) {
      for (let cut = 0; cut <= text.length; cut++) {
        // A lone trailing CR stays buffered until the next byte arrives.
        expect(parse([text.slice(0, cut), text.slice(cut), ':']).length).toBe(2);
      }
      expect(parse([...text.split(''), ':'])).toEqual(expected);
    }
  });
  it('joins multi-line data, defaults the event name and drops a BOM', () => {
    expect(parse(['\uFEFFdata: one\ndata:two\ndata\n\n'])).toEqual([{ event: 'message', data: 'one\ntwo\n' }]);
  });
  it('does not emit an unfinished or empty event', () => {
    expect(parse(['event: order\n\n', 'data: {"id":'])).toEqual([]);
  });
  it('refuses to buffer without limit', () => {
    const parser = new SseParser(() => undefined);
    expect(() => {
      parser.feed('data: ' + 'x'.repeat(1_100_000));
    }).toThrow(/too long/);
  });
});
