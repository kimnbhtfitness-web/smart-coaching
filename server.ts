import express from 'express';
import type { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';

interface TvRoom {
  code: string;
  payload: Record<string, unknown> | null;
  updatedAt: number;
  receivers: Set<Response>;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

const tvRooms = new Map<string, TvRoom>();
const ROOM_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

function normalizeRoomCode(raw: unknown): string {
  const cleaned = String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '');
  if (cleaned.length < 2 || cleaned.length > 16) return '';
  return cleaned;
}

function getOrCreateRoom(code: string): TvRoom {
  let room = tvRooms.get(code);
  if (!room) {
    room = {
      code,
      payload: null,
      updatedAt: Date.now(),
      receivers: new Set<Response>(),
    };
    tvRooms.set(code, room);
  }
  return room;
}

function writeSseEvent(res: Response, eventName: string, data: unknown): void {
  try {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    // Client disconnected
  }
}

function broadcastRoomState(room: TvRoom): void {
  const envelope = {
    roomCode: room.code,
    receiverCount: room.receivers.size,
    updatedAt: room.updatedAt,
    payload: room.payload,
  };
  for (const clientRes of room.receivers) {
    writeSseEvent(clientRes, 'state', envelope);
  }
}

function broadcastRoomPresence(room: TvRoom): void {
  const meta = {
    roomCode: room.code,
    receiverCount: room.receivers.size,
    updatedAt: room.updatedAt,
  };
  for (const clientRes of room.receivers) {
    writeSseEvent(clientRes, 'presence', meta);
  }
}

// Periodic cleanup of stale empty rooms
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of tvRooms.entries()) {
    if (room.receivers.size === 0 && now - room.updatedAt > ROOM_TTL_MS) {
      tvRooms.delete(code);
    }
  }
}, 30 * 60 * 1000);

async function startServer(): Promise<void> {
  const app = express();

  app.use(express.json({ limit: '10mb' }));

  // Health check
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, activeTvRooms: tvRooms.size });
  });

  // Real-time SSE stream for Smart TV receivers
  app.get('/api/tv/stream/:roomCode', (req: Request, res: Response) => {
    const code = normalizeRoomCode(req.params.roomCode);
    if (!code) {
      res.status(400).json({ error: 'Mã phòng Tivi không hợp lệ.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const room = getOrCreateRoom(code);
    room.receivers.add(res);

    writeSseEvent(res, 'state', {
      roomCode: room.code,
      receiverCount: room.receivers.size,
      updatedAt: room.updatedAt,
      payload: room.payload,
    });
    broadcastRoomPresence(room);

    const heartbeat = setInterval(() => {
      writeSseEvent(res, 'ping', { t: Date.now(), receiverCount: room.receivers.size });
    }, 20000);

    req.on('close', () => {
      clearInterval(heartbeat);
      room.receivers.delete(res);
      broadcastRoomPresence(room);
    });
  });

  // Push live presentation state from Coach device to a specific TV room
  app.post('/api/tv/push/:roomCode', (req: Request, res: Response) => {
    const code = normalizeRoomCode(req.params.roomCode);
    if (!code) {
      res.status(400).json({ error: 'Mã phòng Tivi không hợp lệ.' });
      return;
    }

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Dữ liệu trình chiếu không hợp lệ.' });
      return;
    }

    const room = getOrCreateRoom(code);
    room.payload = body as Record<string, unknown>;
    room.updatedAt = Date.now();
    broadcastRoomState(room);

    res.json({
      ok: true,
      roomCode: room.code,
      receiverCount: room.receivers.size,
      updatedAt: room.updatedAt,
    });
  });

  // Fetch current state snapshot (fallback / initial sync)
  app.get('/api/tv/state/:roomCode', (req: Request, res: Response) => {
    const code = normalizeRoomCode(req.params.roomCode);
    if (!code) {
      res.status(400).json({ error: 'Mã phòng Tivi không hợp lệ.' });
      return;
    }
    const room = tvRooms.get(code);
    if (!room) {
      res.json({ exists: false, roomCode: code, receiverCount: 0, updatedAt: 0, payload: null });
      return;
    }
    res.json({
      exists: true,
      roomCode: room.code,
      receiverCount: room.receivers.size,
      updatedAt: room.updatedAt,
      payload: room.payload,
    });
  });

  // Batch connection status for Coach's Multi-TV Manager
  app.get('/api/tv/status', (req: Request, res: Response) => {
    const rawList = String(req.query.rooms || '');
    const codes = rawList
      .split(',')
      .map((c) => normalizeRoomCode(c))
      .filter(Boolean)
      .slice(0, 20);

    const rooms: Record<string, { receiverCount: number; updatedAt: number; hasPayload: boolean }> = {};
    for (const code of codes) {
      const room = tvRooms.get(code);
      rooms[code] = {
        receiverCount: room ? room.receivers.size : 0,
        updatedAt: room ? room.updatedAt : 0,
        hasPayload: Boolean(room && room.payload),
      };
    }
    res.json({ ok: true, rooms });
  });

  // Mount Vite middleware in dev, or serve static dist in production
  const distDir = path.resolve(__dirname, 'dist');
  if (!IS_PROD) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`KN Smart Coaching OS server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
