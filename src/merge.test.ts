/**
 * Unit tests for the pure merge/dedup/sort helpers — the Ticketmaster↔feed
 * integration point. Deterministic proof (the live smoke can't reliably show
 * the merge, since TM often has sooner events that fill the top slots).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyDateWindow,
  applyMaxPrice,
  artistMatches,
  byDateAsc,
  canonical,
  dedupeWithinSource,
  mergeConcerts,
  toEnd,
  toStart,
  venueMatches,
} from "./merge.js";
import type { Concert } from "./types.js";

function concert(p: Partial<Concert>): Concert {
  return {
    name: "Show",
    artists: [],
    date: null,
    dateTBD: false,
    time: null,
    venue: null,
    city: null,
    region: null,
    genre: null,
    priceMin: null,
    priceMax: null,
    currency: null,
    availability: "Availability unknown",
    url: null,
    ageRestriction: null,
    description: null,
    source: "Ticketmaster",
    ...p,
  };
}

test("mergeConcerts appends feed events Ticketmaster doesn't have", () => {
  const tm = [concert({ artists: ["Phish"], date: "2026-07-01", venue: "Fox Theatre" })];
  const feed = [
    concert({
      artists: ["Glover Park Concert Series"],
      date: "2026-07-04",
      venue: "Glover Park",
      source: "Cobb Travel & Tourism",
    }),
  ];
  const out = mergeConcerts(tm, feed);
  assert.equal(out.length, 2);
  assert.equal(out[1].source, "Cobb Travel & Tourism");
});

test("mergeConcerts drops a duplicate (same artist|date|venue, case-insensitive); primary wins", () => {
  const tm = [
    concert({ artists: ["The Atlanta Opera"], date: "2026-05-30", venue: "Cobb Energy", source: "Ticketmaster" }),
  ];
  const feed = [
    concert({ artists: ["the atlanta opera"], date: "2026-05-30", venue: "COBB ENERGY", source: "Cobb Travel & Tourism" }),
  ];
  const out = mergeConcerts(tm, feed);
  assert.equal(out.length, 1);
  assert.equal(out[0].source, "Ticketmaster");
});

test("mergeConcerts dedups same artist+date regardless of venue formatting", () => {
  // The leaks the live tests exposed: same artist + date, but each source
  // formats (or qualifies) the venue differently. All must collapse to the TM
  // copy — identity is artist+date, not the irreconcilable venue string.
  const venuePairs: Array<[string, string]> = [
    ["Tabernacle", "The Tabernacle"],
    ["Center Stage Theater", "Center Stage"],
    ["The Masquerade - Hell", "The Masquerade (Hell Stage)"],
    ["District - GA", "District Atlanta"], // TM appends state, JamBase the city
  ];
  for (const [tmVenue, jbVenue] of venuePairs) {
    const tm = [concert({ artists: ["Alex Isley"], date: "2026-05-26", venue: tmVenue, source: "Ticketmaster" })];
    const jb = [concert({ artists: ["Alex Isley"], date: "2026-05-26", venue: jbVenue, source: "JamBase" })];
    const out = mergeConcerts(tm, jb);
    assert.equal(out.length, 1, `${tmVenue} vs ${jbVenue}`);
    assert.equal(out[0].source, "Ticketmaster");
  }
});

test("mergeConcerts collapses same artist+date even at a different venue (documented tradeoff)", () => {
  // A touring act can't be two places on one day; venue strings are unreliable
  // across sources, so we intentionally dedup on artist+date alone. The TM copy
  // (with its ticket link) wins.
  const tm = [concert({ artists: ["Alex Isley"], date: "2026-05-26", venue: "Tabernacle", source: "Ticketmaster" })];
  const jb = [concert({ artists: ["Alex Isley"], date: "2026-05-26", venue: "Eddie's Attic", source: "JamBase" })];
  const out = mergeConcerts(tm, jb);
  assert.equal(out.length, 1);
  assert.equal(out[0].source, "Ticketmaster");
});

test("mergeConcerts keeps an act's other company in another state (live: Mannheim Steamroller)", () => {
  const at = (city: string, region: string | null, source: Concert["source"]) =>
    concert({ artists: ["Mannheim Steamroller"], date: "2026-12-19", city, region, source });
  const denver = at("Denver", "CO", "Ticketmaster");
  assert.equal(mergeConcerts([denver], [at("Tyler", "TX", "JamBase")]).length, 2);
  assert.equal(mergeConcerts([denver], [at("Denver", "CO", "JamBase")]).length, 1);
  // Two JamBase cities with Ticketmaster down.
  assert.equal(mergeConcerts([], [at("Denver", "CO", "JamBase"), at("Tyler", "TX", "JamBase")]).length, 2);
  // Sources spell cities differently, so a city mismatch inside one state proves nothing.
  assert.equal(mergeConcerts([at("Saint Louis", "MO", "Ticketmaster")], [at("St. Louis", "MO", "JamBase")]).length, 1);
  // Nor does a state that is missing, spelled out, or replaced by the country code.
  for (const region of [null, "Colorado", "US"]) {
    assert.equal(mergeConcerts([denver], [at("Denver", region, "JamBase")]).length, 1, String(region));
  }
});

test("byDateAsc orders earliest first, undated last", () => {
  const a = concert({ date: "2026-07-10" });
  const b = concert({ date: "2026-06-01" });
  const c = concert({ date: null });
  const sorted = [a, c, b].sort(byDateAsc);
  assert.deepEqual(sorted.map((x) => x.date), ["2026-06-01", "2026-07-10", null]);
});

test("toEnd pads a day so a late local show on the last day survives TM's UTC bound", () => {
  // The live bug: John Berry 2026-07-25 20:00 EDT is 2026-07-26T00:00Z, which the
  // old `${end}T23:59:59Z` bound excluded server-side. The pad must reach past it.
  assert.equal(toEnd("2026-07-25"), "2026-07-26T23:59:59Z");
  assert.ok(new Date("2026-07-26T00:00:00Z") < new Date(toEnd("2026-07-25")!));
  // Westernmost real offset (UTC-12): a local 23:59 on the 25th is 11:59Z on the 26th.
  assert.ok(new Date("2026-07-26T11:59:59Z") < new Date(toEnd("2026-07-25")!));
  assert.equal(toEnd(undefined), undefined);
});

test("toEnd rolls over month and year boundaries", () => {
  // Pure string concat would produce "2026-07-32" / "2026-13-01" here.
  assert.equal(toEnd("2026-07-31"), "2026-08-01T23:59:59Z");
  assert.equal(toEnd("2026-12-31"), "2027-01-01T23:59:59Z");
  assert.equal(toEnd("2028-02-28"), "2028-02-29T23:59:59Z"); // leap year
  assert.equal(toEnd("2026-02-28"), "2026-03-01T23:59:59Z"); // non-leap
});

test("toStart is deliberately unpadded", () => {
  // Padding it would cost real results: earlier events sort first under date,asc,
  // consume the result cap, then get trimmed away. For US (negative) offsets a UTC
  // midnight start already precedes local midnight, so it over-fetches, never omits.
  assert.equal(toStart("2026-07-18"), "2026-07-18T00:00:00Z");
  assert.equal(toStart(undefined), undefined);
});

test("applyDateWindow trims back what toEnd's pad over-fetches", () => {
  // The two halves of the invariant, exercised together: the pad lets TM return
  // the next local day, and the trim is what keeps it out of the answer.
  const lastDayLate = concert({ date: "2026-07-25", time: "20:00:00" });
  const nextDay = concert({ date: "2026-07-26", time: "19:00:00" }); // only here because of the pad
  const out = applyDateWindow([lastDayLate, nextDay], "2026-07-18", "2026-07-25");
  assert.deepEqual(out, [lastDayLate]);
});

test("applyDateWindow drops events outside the local-date window", () => {
  const before = concert({ date: "2026-05-28" }); // the UTC-boundary leak
  const inside = concert({ date: "2026-05-30" });
  const after = concert({ date: "2026-06-01" });
  const undated = concert({ date: null });
  const out = applyDateWindow([before, inside, after, undated], "2026-05-29", "2026-05-31");
  assert.deepEqual(out, [inside]); // before/after trimmed; undated dropped in a dated search
});

test("applyDateWindow honors one-sided bounds and is a no-op with none", () => {
  const a = concert({ date: "2026-05-28" });
  const b = concert({ date: "2026-05-30" });
  assert.deepEqual(applyDateWindow([a, b], "2026-05-29", undefined), [b]); // start only
  assert.deepEqual(applyDateWindow([a, b], undefined, "2026-05-29"), [a]); // end only
  assert.deepEqual(applyDateWindow([a, b], undefined, undefined), [a, b]); // no bounds
});

test("applyMaxPrice keeps null-price events, drops over-budget", () => {
  const cheap = concert({ priceMin: 20 });
  const pricey = concert({ priceMin: 200 });
  const unknown = concert({ priceMin: null });
  const out = applyMaxPrice([cheap, pricey, unknown], 50);
  assert.equal(out.length, 2);
  assert.ok(out.includes(cheap) && out.includes(unknown));
  assert.ok(!out.includes(pricey));
});

test("canonical folds typographic variants but never distinct names", () => {
  // The live dupe: TM writes U+0027, JamBase writes U+2019 — one name, two encodings.
  assert.equal(canonical("Nocturne’s Kiss"), canonical("Nocturne's Kiss"));
  assert.equal(canonical("Red Light Café"), "red light cafe"); // accent folded
  assert.equal(canonical("The  Eastern–GA"), "the eastern-ga"); // en dash + runs of space
  // Canonicalization is not fuzzy matching: distinct acts must stay distinct.
  assert.notEqual(canonical("Eagles"), canonical("Eagles of Death Metal"));
  assert.notEqual(canonical("mgk"), canonical("Machine Gun Kelly"));
});

test("mergeConcerts dedups across an apostrophe encoding mismatch", () => {
  // Regression: this pair shipped as two rows in a live Atlanta search.
  const tm = [
    concert({ artists: ["Nocturne's Kiss"], date: "2026-07-17", venue: "The Masquerade - Altar" }),
  ];
  const jb = [
    concert({
      artists: ["Nocturne’s Kiss"],
      date: "2026-07-17",
      venue: "The Masquerade (Altar)",
      source: "JamBase",
    }),
  ];
  const out = mergeConcerts(tm, jb);
  assert.equal(out.length, 1);
  assert.equal(out[0].source, "Ticketmaster");
});

test("mergeConcerts still keeps genuinely different acts apart", () => {
  const tm = [concert({ artists: ["Eagles"], date: "2026-07-17" })];
  const jb = [concert({ artists: ["Eagles of Death Metal"], date: "2026-07-17", source: "JamBase" })];
  assert.equal(mergeConcerts(tm, jb).length, 2);
});

test("dedupeWithinSource collapses a ticketing-partner dupe (live: Eddie's Attic, DICE + TM)", () => {
  // Regression: these shipped as two rows in a live Atlanta search on 2026-07-16.
  // One show, two TM event ids — identical but for the link.
  const tm = [
    concert({
      name: "Emerson Woolf & the Wishbones",
      artists: ["Emerson Woolf & the Wishbones"],
      date: "2026-07-18",
      time: "19:00:00",
      venue: "Eddie's Attic",
      url: "https://link.dice.fm/M1eeeefeb365",
    }),
    concert({
      name: "Emerson Woolf & the Wishbones",
      artists: ["Emerson Woolf & the Wishbones"],
      date: "2026-07-18",
      time: "19:00:00",
      venue: "Eddie's Attic",
      url: "https://www.ticketmaster.com/event/Z7r9jZ1A7PxJ9",
    }),
  ];
  assert.equal(dedupeWithinSource(tm).length, 1);
});

test("dedupeWithinSource keeps the more complete copy of a partner dupe", () => {
  // The live pair: the partner row names the support act, the native row doesn't.
  // Equal field counts, so the richer name decides — losing it would drop real data.
  const partner = concert({
    name: "Austin Meade with Cole Barnhill",
    artists: ["Austin Meade"],
    date: "2026-07-21",
    time: "19:00:00",
    venue: "Eddie's Attic",
    url: "https://link.dice.fm/C727e445d5b8",
  });
  const native = concert({
    name: "Austin Meade",
    artists: ["Austin Meade"],
    date: "2026-07-21",
    time: "19:00:00",
    venue: "Eddie's Attic",
    url: "https://www.ticketmaster.com/event/Z7r9jZ1A7PNF6",
  });
  assert.equal(dedupeWithinSource([partner, native])[0].name, "Austin Meade with Cole Barnhill");
  // Order-independent: the richer row wins from either position.
  assert.equal(dedupeWithinSource([native, partner])[0].name, "Austin Meade with Cole Barnhill");
  // A populated field outranks a longer name.
  const priced = concert({ name: "X", artists: ["A"], date: "2026-07-21", time: "19:00:00", priceMin: 20 });
  const wordy = concert({ name: "X with a very long support billing", artists: ["A"], date: "2026-07-21", time: "19:00:00" });
  assert.equal(dedupeWithinSource([wordy, priced])[0].priceMin, 20);
});

test("dedupeWithinSource prefers a real genre over TM's catch-all", () => {
  // Live: TM returned John Berry 2026-07-25 18:00 three times — "Other" on one event
  // id, "Country" on two others. Counting "Other" as populated made them tie, so
  // first-seen won and the catch-all shipped. Both values are TM's own for one show.
  const catchAll = concert({ artists: ["John Berry"], date: "2026-07-25", time: "18:00:00", genre: "Other" });
  const real = concert({ artists: ["John Berry"], date: "2026-07-25", time: "18:00:00", genre: "Country" });
  assert.equal(dedupeWithinSource([catchAll, real])[0].genre, "Country");
  assert.equal(dedupeWithinSource([real, catchAll])[0].genre, "Country"); // order-independent
  // Honest floor: if every copy is a catch-all, that IS what TM knows — don't blank it.
  const both = dedupeWithinSource([catchAll, concert({ artists: ["John Berry"], date: "2026-07-25", time: "18:00:00", genre: "Undefined" })]);
  assert.equal(both.length, 1);
  assert.equal(both[0].genre, "Other");
  // A catch-all must not outrank a real genre just by carrying a longer name.
  const wordy = concert({ artists: ["A"], date: "2026-07-25", time: "19:00:00", genre: "Other", name: "A with a long billing" });
  const terse = concert({ artists: ["A"], date: "2026-07-25", time: "19:00:00", genre: "Jazz", name: "A" });
  assert.equal(dedupeWithinSource([wordy, terse])[0].genre, "Jazz");
});

test("dedupeWithinSource keeps the show, not the suite package sold alongside it", () => {
  // Live: TM returns 16 rows for the Eagles = 8 shows x 2, each a concert + a
  // "Suite Reservation" at the same artist|date|time, both type=Undefined. The
  // longer-name tiebreak picked the suite on all 8 — right rule, wrong case.
  const suite = concert({ name: "Eagles - Suite Reservation", artists: ["Eagles"], date: "2026-09-18", time: "20:30:00", venue: "Sphere" });
  const show = concert({ name: "Eagles Live at Sphere", artists: ["Eagles"], date: "2026-09-18", time: "20:30:00", venue: "Sphere" });
  assert.equal(dedupeWithinSource([suite, show])[0].name, "Eagles Live at Sphere");
  assert.equal(dedupeWithinSource([show, suite])[0].name, "Eagles Live at Sphere"); // order-independent
  // A populated suite must NOT outrank a bare concert — ancillary loses before field count.
  const richSuite = concert({ name: "Eagles - Suite Reservation", artists: ["Eagles"], date: "2026-09-18", time: "20:30:00", priceMin: 900, genre: "Rock" });
  const bareShow = concert({ name: "Eagles Live at Sphere", artists: ["Eagles"], date: "2026-09-18", time: "20:30:00" });
  assert.equal(dedupeWithinSource([richSuite, bareShow])[0].name, "Eagles Live at Sphere");
  // Honest floor: a suite-only listing is what TM sells — it still ships.
  assert.equal(dedupeWithinSource([suite])[0].name, "Eagles - Suite Reservation");
  // Must not fire on a real billing that merely reads long (the rule it coexists with).
  const support = concert({ name: "Austin Meade with Cole Barnhill", artists: ["Austin Meade"], date: "2026-07-21", time: "19:00:00" });
  const bare = concert({ name: "Austin Meade", artists: ["Austin Meade"], date: "2026-07-21", time: "19:00:00" });
  assert.equal(dedupeWithinSource([bare, support])[0].name, "Austin Meade with Cole Barnhill");
});

test("dedupeWithinSource does NOT collapse an early/late double-header", () => {
  // The regression this key exists to prevent. Eddie's Attic runs two separate,
  // separately-ticketed shows a night; artist+date alone would hide one of them.
  const tm = [
    concert({ artists: ["Shawn Mullins"], date: "2026-07-18", time: "19:00:00", venue: "Eddie's Attic" }),
    concert({ artists: ["Shawn Mullins"], date: "2026-07-18", time: "21:30:00", venue: "Eddie's Attic" }),
  ];
  assert.equal(dedupeWithinSource(tm).length, 2);
});

test("dedupeWithinSource keeps one event name running in several cities at once (live: Emo Nite)", () => {
  // Live TM rows, 2026-12-19 21:00. Four real shows; the fifth row is the Boise
  // show again through a second seller. Artist|date|time alone left one row of five.
  const at = (venue: string, city: string, region: string) =>
    concert({ name: "Emo Nite", artists: ["Emo Nite"], date: "2026-12-19", time: "21:00:00", venue, city, region });
  const tm = [
    at("1884 Lounge", "Memphis", "TN"),
    at("Tulips FTW", "Fort Worth", "TX"),
    at("Rickshaw Stop", "San Francisco", "CA"),
    at("Knitting Factory Concert House - Boise", "Boise", "ID"),
    at("Knitting Factory - Boise", "Boise", "ID"),
  ];
  assert.deepEqual(dedupeWithinSource(tm).map((c) => c.city), ["Memphis", "Fort Worth", "San Francisco", "Boise"]);
  // Same state, different city is still two shows, even at a chain's rooms.
  const chain = [at("House of Blues Houston", "Houston", "TX"), at("House of Blues Dallas", "Dallas", "TX")];
  assert.equal(dedupeWithinSource(chain).length, 2);
});

test("dedupeWithinSource keeps two unrelated rooms in one city", () => {
  const at = (venue: string) =>
    concert({ name: "Open Mic Night", date: "2027-01-08", time: "20:00:00", venue, city: "Atlanta", region: "GA" });
  assert.equal(dedupeWithinSource([at("Eddie's Attic"), at("Smith's Olde Bar")]).length, 2);
  // Sharing only a generic word doesn't make them one room.
  assert.equal(dedupeWithinSource([at("Buckhead Theatre"), at("Variety Theatre")]).length, 2);
  assert.equal(dedupeWithinSource([at("City Tavern"), at("Ormsby's Tavern")]).length, 2);
  // Live: one promoter's New Year's Eve party at two New York rooms, separately ticketed.
  const nye = (venue: string) =>
    concert({ name: "NEW YEAR'S EVE PARTY 2027", date: "2026-12-31", time: "22:00:00", venue, city: "New York", region: "NY" });
  assert.equal(dedupeWithinSource([nye("Berlin"), nye("Bowery Palace")]).length, 2);
  // Accepted residual: two rooms sharing a distinctive word still read as one.
  assert.equal(dedupeWithinSource([nye("Terminal 5"), nye("Terminal West")]).length, 1);
});

test("dedupeWithinSource doesn't split one show on a place label the source left vague", () => {
  const at = (venue: string, city: string, region: string) =>
    concert({ artists: ["Act"], date: "2027-01-15", time: "20:00:00", venue, city, region });
  // normalizeEvent falls back to the country code when TM omits the state.
  assert.equal(dedupeWithinSource([at("Tabernacle", "Atlanta", "GA"), at("The Tabernacle", "Atlanta", "US")]).length, 1);
  // One room under its borough or suburb in one row and its metro in the other.
  assert.equal(dedupeWithinSource([at("Brooklyn Steel", "Brooklyn", "NY"), at("Brooklyn Steel", "New York", "NY")]).length, 1);
  // The same room name in two states is two rooms.
  assert.equal(dedupeWithinSource([at("The Basement", "Nashville", "TN"), at("The Basement", "Columbus", "OH")]).length, 2);
});

test("dedupeWithinSource still collapses one room spelled two ways (live pairs)", () => {
  // Every pair is one show sold through two sellers, sampled live 2026-12-19. An exact
  // venue match in the key would bring all of these back as duplicates.
  const pairs: [string, string, string, string][] = [
    ["Buckhead Theatre", "Atlanta", "Buckhead Theatre by SCANA Energy", "Atlanta"],
    ["Birdland", "New York", "Birdland Jazz Club", "New York"],
    ["Blue Note Jazz Club - NY", "New York", "Blue Note Jazz Club", "New York"],
    ["Academy Nightclub", "Los Angeles", "Academy LA", "Los Angeles"],
    ["Helen DeVitt Jones Theater at The Buddy Holly Hall", "Lubbock", "The Buddy Holly Hall of Performing Arts and Sciences", "Lubbock"],
    ["Pappy and Harriets Pioneertown Palace", "Pioneertown", "Pappy & Harriet's", "Pioneertown"],
    ["War Memorial Auditorium-FL", "Fort Lauderdale", "FTL War Memorial Auditorium", "Ft Lauderdale"],
  ];
  for (const [v1, c1, v2, c2] of pairs) {
    const row = (venue: string, city: string) =>
      concert({ artists: ["Act"], date: "2027-01-15", time: "20:00:00", venue, city, region: "XX" });
    assert.equal(dedupeWithinSource([row(v1, c1), row(v2, c2)]).length, 1, `${v1} / ${v2}`);
  }
});

test("dedupeWithinSource: a row with no place neither splits a show nor bridges two", () => {
  const row = (p: Partial<Concert>) => concert({ artists: ["Act"], date: "2027-01-15", time: "20:00:00", ...p });
  const bare = row({ priceMin: 20, priceMax: 30, currency: "USD", genre: "Rock", url: "https://x.test/1", ageRestriction: "18+" });
  const ga = row({ venue: "Tabernacle", city: "Atlanta", region: "GA" });
  const co = row({ venue: "Summit", city: "Denver", region: "CO" });
  assert.equal(dedupeWithinSource([bare, ga]).length, 1);
  // In this order the bare row wins the Atlanta slot on field count; Denver must not fold into it.
  assert.equal(dedupeWithinSource([bare, ga, co]).length, 2);
});

test("dedupeWithinSource preserves first-seen order while swapping in the richer row", () => {
  const a = concert({ artists: ["A"], date: "2026-07-01", time: "19:00:00" });
  const dupeOfA = concert({ artists: ["A"], date: "2026-07-01", time: "19:00:00", priceMin: 25 });
  const b = concert({ artists: ["B"], date: "2026-07-02", time: "20:00:00" });
  const out = dedupeWithinSource([a, b, dupeOfA]);
  assert.deepEqual(out.map((c) => c.artists[0]), ["A", "B"]); // A holds its slot, not moved to the end
  assert.equal(out[0].priceMin, 25); // but the richer copy is the one kept
});

test("dedupeWithinSource leaves distinct acts and dates alone", () => {
  const tm = [
    concert({ artists: ["Eagles"], date: "2026-07-17", time: "20:00:00" }),
    concert({ artists: ["Eagles of Death Metal"], date: "2026-07-17", time: "20:00:00" }),
    concert({ artists: ["Eagles"], date: "2026-07-18", time: "20:00:00" }),
  ];
  assert.equal(dedupeWithinSource(tm).length, 3);
  assert.deepEqual(dedupeWithinSource([]), []);
});

test("artistMatches accepts the loose matches Bryan called in (tribute, presenter, buried)", () => {
  // Product call 2026-07-17: feeds carry the post TITLE as the artist, so all three
  // of these are intended hits. Live rows from the Red Light Café feed.
  const tribute = concert({ name: "Sade vs Prince JAM (BadAsh Allstar Team)", artists: ["Sade vs Prince JAM (BadAsh Allstar Team)"] });
  const presenter = concert({ name: "Keena Graham presents Ladies in the Round '26", artists: ["Keena Graham presents Ladies in the Round '26"] });
  const buried = concert({ name: "Wednesday Jazz Jam w/ the Gordon Vernick Quartet", artists: ["Wednesday Jazz Jam w/ the Gordon Vernick Quartet"] });
  assert.ok(artistMatches(tribute, "Prince")); // the subject, not the performer — intended
  assert.ok(artistMatches(tribute, "Sade"));
  assert.ok(artistMatches(presenter, "Keena Graham"));
  assert.ok(artistMatches(buried, "Gordon Vernick Quartet")); // the payoff of matching loosely
  assert.ok(!artistMatches(buried, "Boom! Trio"));
});

test("artistMatches is ONE-directional, unlike venueMatches", () => {
  // venueMatches allows query.includes(venue) because both sides name a room.
  // Here the sides are a performer and a sentence: a short title must NOT match a
  // long query, or "Hex & the City" swallows any query containing "hex".
  const short = concert({ name: "Hex", artists: ["Hex"] });
  assert.ok(!artistMatches(short, "Hex & the City: Wet, Hot, ATL Summer"));
  assert.ok(artistMatches(concert({ name: "Hex & the City: Wet, Hot, ATL Summer", artists: ["Hex & the City: Wet, Hot, ATL Summer"] }), "Hex"));
});

test("artistMatches folds encodings and floors short queries", () => {
  const c = concert({ name: "Nocturne’s Kiss w/ guests", artists: ["Nocturne’s Kiss w/ guests"] });
  assert.ok(artistMatches(c, "Nocturne's Kiss")); // U+0027 query vs U+2019 title
  assert.ok(artistMatches(concert({ name: "Red Light Café Sessions", artists: ["Red Light Café Sessions"] }), "red light cafe"));
  assert.ok(!artistMatches(c, "of")); // under the 3-char floor — would match half a calendar
  assert.ok(!artistMatches(concert({ name: "Boom! Trio", artists: [] }), "xy"));
  // name is checked when artists is empty (feed rows always carry both; TM may not)
  assert.ok(artistMatches(concert({ name: "Boom! Trio", artists: [] }), "Boom! Trio"));
});

test("venueMatches resolves a typed query against feed venue formatting", () => {
  assert.ok(venueMatches("Red Light Café", "Red Light Cafe")); // the false-absence bug
  assert.ok(venueMatches("Red Light Café", "red light cafe"));
  assert.ok(venueMatches("Red Light Café", "Red Light")); // partial typed name
  assert.ok(!venueMatches("Red Light Café", "Eddie's Attic"));
  assert.ok(!venueMatches(null, "Red Light Cafe"));
  assert.ok(!venueMatches("Red Light Café", "ab")); // under the 3-char floor
});
