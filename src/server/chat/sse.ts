export type ServerEvent = { event: string; data: string };
const MAX_EVENT_BYTES = 2_000_000;

export async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<ServerEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', event = '', data: string[] = [], size = 0, ended = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      ended = chunk.done;
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      if (buffer.length > MAX_EVENT_BYTES) throw new Error('Stream event is too large.');
      for (;;) {
        const match = /\r\n|\r|\n/.exec(buffer);
        if (!match || (match[0] === '\r' && match.index === buffer.length - 1 && !ended)) break;
        const line = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        if (!line) { if (data.length) yield { event: event || 'message', data: data.join('\n') }; event = ''; data = []; size = 0; }
        else if (!line.startsWith(':')) {
          const colon = line.indexOf(':'), field = colon < 0 ? line : line.slice(0, colon), value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
          if (field === 'event') event = value;
          if (field === 'data') { data.push(value); if ((size += value.length) > MAX_EVENT_BYTES) throw new Error('Stream event is too large.'); }
        }
      }
      if (ended) { if (buffer.trim() || data.length) throw new Error('Stream ended inside an event.'); return; }
    }
  } finally { if (!ended) await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export const encodeEvent = (event: { type: string }): Uint8Array => new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
