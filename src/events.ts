import type { Response } from 'express';

// Server-Sent Events hub — a one-way server→client channel the UI subscribes to
// for live scan/queue/session updates instead of polling every 60s. It NEVER
// carries a post action: posting is intentionally out of scope for this tool.
const clients = new Set<Response>();

export function addClient(res: Response): void {
  clients.add(res);
  res.on('close', () => clients.delete(res));
}

export function emit(event: string, data: unknown): void {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try {
      res.write(payload);
    } catch {
      clients.delete(res);
    }
  }
}

/** Heartbeat comment so proxies/browsers keep the stream open. */
export function ping(): void {
  for (const res of clients) {
    try {
      res.write(': ping\n\n');
    } catch {
      clients.delete(res);
    }
  }
}

/** End all open streams — called in gracefulStop so they don't hold the HTTP
 *  server open past its bounded-exit guarantee. */
export function closeAllStreams(): void {
  for (const res of clients) {
    try {
      res.end();
    } catch {
      /* already gone */
    }
  }
  clients.clear();
}

