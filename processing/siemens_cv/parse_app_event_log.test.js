// processing/siemens_cv/parse_app_event_log.test.js — the Siemens CV parsers:
// parse/parsers.js siemens.* regexes (Evtlog cv_bulk/cv_groups, AppEventLog
// cv_app_event_*) and parse_app_event_log(). Pure: no DB, no Redis, no files.
// Fixtures are SYNTHETIC, written from the formats the regex comments
// document (PROD b312fc8 / 22574c4 / 3345beb); no real sample lives in git.
// The host has no node; run from the repo root:
//   docker run --rm --network none -v "$PWD":/w:ro -w /w node:26-trixie \
//     node --test processing/siemens_cv/parse_app_event_log.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

const { siemens } = require("../../parse/parsers");
const parse_app_event_log = require("./parse_app_event_log");

// --- Evtlog (cv_bulk splits blocks, cv_groups reads one block) -------------

const EVTLOG = [
  "Source:AXA_SYS",
  "Domain:AXA-HOST",
  "Type:1",
  "ID:4711",
  "Date:Monday, November 9, 2026, 08:04:56",
  "Text:line one\r",
  "line two\r",
  "Medcom-Infoblock:x",
  "Source:AXA_OTHER",
  "Domain:AXA-HOST",
  "Type:4",
  "ID:12",
  "Date:Sunday, November 8, 2026, 23:59:59",
  "Text:single line   ",
  "2 message(s) read",
  ""
].join("\r\n");

test("cv_bulk: one block per Source:, footer excluded", () => {
  const blocks = EVTLOG.match(siemens.cv_bulk);
  assert.equal(blocks.length, 2);
  assert.match(blocks[0], /^Source:AXA_SYS/);
  assert.match(blocks[1], /^Source:AXA_OTHER/);
  assert.doesNotMatch(blocks[1], /message\(s\) read/);
});

test("cv_groups: multi-line Text up to Medcom-Infoblock, no trailing CR/space", () => {
  const [first, second] = EVTLOG.match(siemens.cv_bulk);

  const g1 = first.match(siemens.cv_groups).groups;
  assert.equal(g1.source, "AXA_SYS");
  assert.equal(g1.domain, "AXA-HOST");
  assert.equal(g1.type, "1");
  assert.equal(g1.id_group, "4711");
  assert.equal(g1.dow, "Monday");
  assert.equal(g1.month, "November");
  assert.equal(g1.day, "9");
  assert.equal(g1.year, "2026");
  assert.equal(g1.time, "08:04:56");
  // siemens_cv.js then normalizes \r*\n to \n.
  assert.equal(g1.text.replace(/\r*\n|\r+/g, "\n"), "line one\nline two");

  const g2 = second.match(siemens.cv_groups).groups;
  assert.equal(g2.text, "single line");
  assert.equal(g2.time, "23:59:59");
});

test("cv_bulk: a file with no Source: yields no blocks", () => {
  assert.equal("0 message(s) read\r\n".match(siemens.cv_bulk), null);
});

// --- AppEventLog -----------------------------------------------------------

const SEP = "------------------------------";
const APP = [
  "Application Event Log",
  "Domain   : AXA-HOST  ",
  SEP,
  "I  09-Nov-26 08:04:56\t2\tAX_SF            <I>System started    </I>",
  "   Time: 08:04:56, Process: foo",
  "   Text: SET error 0x123",
  "continued detail line",
  "",
  SEP,
  "E  09-Nov-26 12:00:00\t17\tVERY_LONG_SOU... plain message   ",
  SEP,
  "W  09-Nov-26 13:00:00\t3\tAX_B             <B>bold text</B>",
  "   Time: 13:00:00, Process: bar",
  "   Text: lab state READY",
  "X  09-Nov-26 14:00:00\tnot-a-number\tAX_SF            broken",
  "I  09-Nov-26 23:59:59\t5\tAX_SF            last of the day",
  ""
].join("\r\n");

test("parse_app_event_log: rows in file order, shaped like Evtlog rows", () => {
  const { rows, unmatched } = parse_app_event_log(APP);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[0], {
    source: "AX_SF",
    domain: "AXA-HOST",
    type: "4",
    id_group: "2",
    dow: "Monday",
    month: "November",
    day: "09",
    year: "2026",
    time: "08:04:56",
    text: "System started",
    medcom_text: "SET error 0x123\ncontinued detail line"
  });
  assert.deepEqual(
    rows.map((r) => r.time),
    ["08:04:56", "12:00:00", "13:00:00", "23:59:59"]
  );
  // The malformed event line is reported, not silently dropped.
  assert.equal(unmatched.length, 1);
  assert.match(unmatched[0], /^X {2}09-Nov-26 14:00:00/);
});

test("parse_app_event_log: state letter maps to Evtlog Type codes", () => {
  const { rows } = parse_app_event_log(APP);
  assert.deepEqual(
    rows.map((r) => r.type),
    ["4", "1", "2", "4"]
  );
});

test("parse_app_event_log: fixed 16-char source, truncated names kept", () => {
  const { rows } = parse_app_event_log(APP);
  assert.equal(rows[1].source, "VERY_LONG_SOU...");
  assert.equal(rows[1].text, "plain message");
});

test("parse_app_event_log: <I>/<B> wrappers removed from text", () => {
  const { rows } = parse_app_event_log(APP);
  assert.equal(rows[0].text, "System started");
  assert.equal(rows[2].text, "bold text");
});

test("parse_app_event_log: medcom_text null without a Medcom Text line", () => {
  const { rows } = parse_app_event_log(APP);
  assert.equal(rows[1].medcom_text, null);
  // Medcom Text ends at the next event line even without a separator.
  assert.equal(rows[2].medcom_text, "lab state READY");
  assert.equal(rows[3].medcom_text, null);
});

test("parse_app_event_log: no CR survives in any field", () => {
  const { rows } = parse_app_event_log(APP);
  for (const row of rows) {
    for (const [k, v] of Object.entries(row)) {
      if (typeof v === "string") assert.doesNotMatch(v, /\r/, k);
    }
  }
});

test("parse_app_event_log: header-only file gives no rows", () => {
  const { rows, unmatched } = parse_app_event_log(
    ["Application Event Log", "Domain : AXA-HOST", SEP, ""].join("\r\n")
  );
  assert.deepEqual(rows, []);
  assert.deepEqual(unmatched, []);
});
