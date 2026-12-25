export interface SseEvent {
  event: string;
  id: string | null;
  data: Record<string, unknown>;
}

export interface SseStream {
  status: number;
  contentType: string | null;
  events: SseEvent[];
  comments: number;
  closed: () => boolean;
  waitFor: (predicate: (e: SseEvent) => boolean, timeoutMs?: number) => Promise<SseEvent>;
  close: () => void;
}

/** Minimal Server-Sent Events client for tests, built on fetch streaming. */
export async function openStream(url: string, token: string): Promise<SseStream> {
  const controller = new AbortController();
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
    signal: controller.signal,
  });

  const stream: SseStream = {
    status: response.status,
    contentType: response.headers.get('content-type'),
    events: [],
    comments: 0,
    closed: () => done,
    waitFor: async (predicate, timeoutMs = 5_000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = stream.events.find(predicate);
        if (found) return found;
        if (Date.now() > deadline) {
          throw new Error(`No matching event in ${timeoutMs} ms. Got: ${JSON.stringify(stream.events.map((e) => e.event))}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    },
    close: () => controller.abort(),
  };

  let done = response.status !== 200;
  if (response.status === 200 && response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    void (async () => {
      try {
        for (;;) {
          const { value, done: finished } = await reader.read();
          if (finished) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary = buffer.indexOf('\n\n');
          while (boundary !== -1) {
            const block = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            boundary = buffer.indexOf('\n\n');

            let event = 'message';
            let id: string | null = null;
            const dataLines: string[] = [];
            for (const line of block.split('\n')) {
              if (line.startsWith(':')) stream.comments += 1;
              else if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('id:')) id = line.slice(3).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length > 0) {
              stream.events.push({ event, id, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> });
            }
          }
        }
      } catch {
        // aborted by the test
      } finally {
        done = true;
      }
    })();
  }
  return stream;
}