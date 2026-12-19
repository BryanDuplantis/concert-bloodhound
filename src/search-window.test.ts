/**
 * The search tools against a fake Ticketmaster that filters, sorts and caps like the
 * real one. The bug these guard lived between the query bounds and the result cap, so
 * the pure helpers alone can't catch it.
 */
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "./build-server.js";

/** `endLocal` marks a multi-day pass: TM matches it on overlap, but reports its first day. */
type Row = { name: string; local: string; utc: string; endLocal?: string };
let rows: Row[] = [];
let eventCalls: URL[] = [];
let attractions: { id: string; name: string }[] = [];
let failEvents: (url: URL) => boolean = () => false;
const realFetch = globalThis.fetch;
const realKey = process.env.TICKETMASTER_API_KEY;

function fakeTicketmaster(url: URL): unknown {
  if (url.pathname.endsWith("/venues.json")) return { _embedded: { venues: [{ id: "v1", name: "Room" }] } };
  if (url.pathname.endsWith("/attractions.json")) {
    return {
      _embedded: {
        attractions: attractions.map((a) => ({
          ...a,
          upcomingEvents: { _total: 1 },
          classifications: [{ segment: { name: "Music" } }],
        })),
      },
    };
  }
  eventCalls.push(url);
  const q = url.searchParams;
  const [from, to] = (q.get("localStartEndDateTime") ?? "*,*").split(",") as [string, string];
  const hits = rows
    .filter((r) => from === "*" || (r.endLocal ?? r.local) >= from)
    .filter((r) => to === "*" || r.local <= to)
    .filter((r) => r.utc >= (q.get("startDateTime") ?? "") && r.utc <= (q.get("endDateTime") ?? "9"))
    .sort((a, b) => (a.utc < b.utc ? -1 : 1))
    .slice(0, Number(q.get("size")));
  const events = hits.map((r) => ({
    name: r.name,
    dates: { start: { localDate: r.local.slice(0, 10), localTime: r.local.slice(11) } },
    _embedded: { venues: [{ name: "Room", city: { name: "Macon" }, state: { stateCode: "GA" } }] },
  }));
  return events.length ? { _embedded: { events } } : {};
}

beforeEach(() => {
  rows = [];
  eventCalls = [];
  attractions = [];
  failEvents = () => false;
  process.env.TICKETMASTER_API_KEY = "test";
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname.endsWith("/events.json") && failEvents(url)) return new Response("", { status: 500 });
    return Response.json(fakeTicketmaster(url));
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.TICKETMASTER_API_KEY;
  else process.env.TICKETMASTER_API_KEY = realKey;
});

async function call(tool: string, args: Record<string, unknown>) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([buildServer().connect(a), client.connect(b)]);
  const r = await client.callTool({ name: tool, arguments: args });
  await client.close();
  return r;
}

async function search(tool: string, args: Record<string, unknown>): Promise<string[]> {
  const r = await call(tool, args);
  return (r.structuredContent as { results: { name: string }[] }).results.map((c) => c.name);
}

/** An Eastern (UTC-5) evening show. */
const evening = (name: string, day: string, nextDay: string): Row => ({
  name,
  local: `${day}T20:00:00`,
  utc: `${nextDay}T01:00:00Z`,
});
const many = (n: number, f: (i: number) => Row): Row[] => Array.from({ length: n }, (_, i) => f(i));
const DAY = { startDate: "2027-01-23", endDate: "2027-01-23" };
const TOOLS: [string, Record<string, unknown>][] = [
  ["search_concerts", { stateCode: "GA" }],
  ["search_by_artist", { artist: "Show", stateCode: "GA" }],
  ["search_by_venue", { venue: "Room" }],
];

for (const [tool, where] of TOOLS) {
  test(`${tool}: a packed evening before doesn't crowd out the day asked for`, async () => {
    rows = [
      ...many(120, (i) => evening(`Before ${i}`, "2027-01-22", "2027-01-23")),
      ...many(5, (i) => evening(`Show ${i}`, "2027-01-23", "2027-01-24")),
      evening("After", "2027-01-24", "2027-01-25"),
    ];
    assert.deepEqual((await search(tool, { ...where, ...DAY })).sort(), many(5, (i) => rows[120 + i]!).map((r) => r.name));
  });
}

for (const [tool, where] of TOOLS) {
  test(`${tool}: swapped dates are named, not passed on`, async () => {
    const r = await call(tool, { ...where, startDate: "2027-01-25", endDate: "2027-01-20" });
    assert.equal(r.isError, true);
    assert.match(JSON.stringify(r.content), /2027-01-25.*after.*2027-01-20/);
    assert.equal(eventCalls.length, 0);
  });
}

for (const [tool, where] of TOOLS) {
  test(`${tool}: a date that isn't on the calendar is named, not passed on`, async () => {
    const r = await call(tool, { ...where, startDate: "2027-02-01", endDate: "2027-02-31" });
    assert.equal(r.isError, true);
    assert.match(JSON.stringify(r.content), /not a real calendar date/);
    assert.equal(eventCalls.length, 0);
  });
}

test("search_by_artist: Ticketmaster failing for every attraction isn't reported as no shows", async () => {
  attractions = [{ id: "a1", name: "Show" }, { id: "a2", name: "Show" }];
  failEvents = () => true;
  const down = await call("search_by_artist", { artist: "Show", stateCode: "GA" });
  assert.equal(down.isError, true);
  assert.match(JSON.stringify(down.content), /HTTP 500/);
  // One failing attraction still costs only that act's shows.
  rows = [evening("Show 1", "2027-01-23", "2027-01-24")];
  failEvents = (url) => url.searchParams.get("attractionId") === "a1";
  assert.deepEqual(await search("search_by_artist", { artist: "Show", stateCode: "GA" }), ["Show 1"]);
});

test("rows the trim and dedup throw away don't cost result slots", async () => {
  rows = [
    // Passes that started earlier still overlap the day, sort first, and get trimmed.
    ...many(4, (i) => ({ ...evening(`Pass ${i}`, "2027-01-20", "2027-01-21"), endLocal: "2027-01-24T00:00:00" })),
    ...many(12, (i) => evening(`Show ${Math.floor(i / 2)}`, "2027-01-23", "2027-01-24")), // each sold twice
  ];
  assert.equal((await search("search_concerts", { stateCode: "GA", size: 6, ...DAY })).length, 6);
  assert.equal(eventCalls.length, 1);
});

test("one-sided and absent windows reach Ticketmaster", async () => {
  rows = [
    evening("Early", "2027-01-10", "2027-01-11"),
    evening("Mid", "2027-01-20", "2027-01-21"),
    evening("Late", "2027-01-30", "2027-01-31"),
  ];
  const find = (w: object) => search("search_concerts", { stateCode: "GA", ...w });
  assert.deepEqual(await find({ startDate: "2027-01-20" }), ["Mid", "Late"]);
  assert.deepEqual(await find({ endDate: "2027-01-20" }), ["Early", "Mid"]);
  assert.deepEqual(await find({}), ["Early", "Mid", "Late"]);
});
