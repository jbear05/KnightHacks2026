// Limits that keep the public API from running up Railway and Neon bills.
// No database: pool.query is replaced with a stub. Needs `npm ci --prefix backend` first.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const load = createRequire(import.meta.url);
const pool = load("../src/db/pool");
const app = load("../src/app");

const query = vi.fn();
let server: http.Server;
let base: string;

beforeAll(async () => {
  pool.query = query;
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  query.mockReset();
});

// Railway's proxy puts the visitor's address in X-Forwarded-For. Each test uses
// fresh addresses so rate-limit counts don't carry over between tests.
let lastIp = 0;
const nextIp = () => `203.0.113.${++lastIp}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const get = (path: string, ip: string) => fetch(base + path, { headers: { "x-forwarded-for": ip } });

const decide = (body: unknown, ip: string) =>
  fetch(`${base}/api/problems/A1/decision`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify(body),
  });

describe("POST /api/problems/:id/decision", () => {
  beforeEach(() => {
    query.mockResolvedValue({ rowCount: 1, rows: [{ anomaly_id: "A1", decision: "watch" }] });
  });

  it("rejects notes over 2,000 characters before touching the database", async () => {
    const res = await decide({ decision: "watch", notes: "x".repeat(2001) }, nextIp());
    expect(res.status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it("accepts notes of exactly 2,000 characters", async () => {
    const res = await decide({ decision: "watch", notes: "x".repeat(2000) }, nextIp());
    expect(res.status).toBe(200);
  });

  it("rejects request bodies over 10 KB", async () => {
    const res = await decide({ decision: "watch", padding: "x".repeat(20_000) }, nextIp());
    expect(res.status).toBe(413);
    expect(query).not.toHaveBeenCalled();
  });

  it("allows 60 decisions per 15 minutes from one address, then answers 429", async () => {
    const ip = nextIp();
    for (let i = 0; i < 60; i++) expect((await decide({ decision: "watch" }, ip)).status).toBe(200);
    expect((await decide({ decision: "watch" }, ip)).status).toBe(429);
    expect((await decide({ decision: "watch" }, nextIp())).status).toBe(200);
  });
});

describe("every /api route", () => {
  it("allows 300 requests a minute from one address, then answers 429", async () => {
    query.mockResolvedValue({ rows: [{ database: "test", time: "now" }] });
    const ip = nextIp();
    for (let i = 0; i < 300; i++) expect((await get("/api/health", ip)).status).toBe(200);
    expect((await get("/api/health", ip)).status).toBe(429);
  });
});

describe("GET /api/replay", () => {
  // Two events an hour apart: at speed 1 the stream stays open between them.
  beforeEach(() => {
    query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM missions")) return { rows: [{ mission_id: "M1" }] };
      if (sql.includes("FROM replay_events"))
        return {
          rows: [
            { event_id: "E1", mission_id: "M1", timestamp: "2026-01-01T00:00:00", event_type: "MISSION_STARTED", details: {} },
            { event_id: "E2", mission_id: "M1", timestamp: "2026-01-01T01:00:00", event_type: "MISSION_COMPLETED", details: {} },
          ],
        };
      return { rows: [] };
    });
  });

  const opened: http.IncomingMessage[] = [];
  // Resolves when the response headers arrive; a 200 stream is left open.
  const openReplay = (ip: string) =>
    new Promise<http.IncomingMessage>((resolve, reject) => {
      http
        .get(`${base}/api/replay?mission=M1&speed=1`, { headers: { "x-forwarded-for": ip } }, (res) => {
          opened.push(res);
          resolve(res);
        })
        .on("error", reject);
    });

  afterAll(() => {
    opened.forEach((res) => res.destroy());
  });

  it("allows 5 open replays per address, refuses a 6th, and frees a slot when one closes", async () => {
    const ip = nextIp();
    const streams = await Promise.all(Array.from({ length: 5 }, () => openReplay(ip)));
    streams.forEach((res) => expect(res.statusCode).toBe(200));

    expect((await openReplay(ip)).statusCode).toBe(429);

    streams[0].destroy();
    await sleep(100);
    expect((await openReplay(ip)).statusCode).toBe(200);

    opened.splice(0).forEach((res) => res.destroy());
    await sleep(100);
  });

  it("allows 100 open replays in total, then refuses more", async () => {
    for (let i = 0; i < 20; i++) {
      const ip = nextIp();
      const streams = await Promise.all(Array.from({ length: 5 }, () => openReplay(ip)));
      streams.forEach((res) => expect(res.statusCode).toBe(200));
    }
    expect((await openReplay(nextIp())).statusCode).toBe(429);

    opened.splice(0).forEach((res) => res.destroy());
    await sleep(100);
  });
});
