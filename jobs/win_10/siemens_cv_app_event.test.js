// jobs/win_10/siemens_cv_app_event.test.js — the Siemens CV AppEventLog job
// (PROD 22574c4 / 4c7eadf / 3345beb, ported to DEV_docker) and the docker
// adaptation in acquisition/Siemens_10.js get_directory_files().
// No database, no Redis: utils/db/pg-pool and redis/redisHelpers are stubbed
// below; the real column sets (pg-helpers_hhm) build the INSERT text, so the
// medcom_text column is checked too. Files live in a temp DATA_STORE_DEV.
// The host has no node; run from the repo root:
//   docker run --rm --network none -v "$PWD":/w:ro -w /w node:26-trixie \
//     node --test jobs/win_10/siemens_cv_app_event.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const nodePath = require("path");

const ROOT = nodePath.join(__dirname, "..", "..");
const stubModule = (rel, exports) => {
  const file = require.resolve(nodePath.join(ROOT, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};

// --- stubs (reset per test by fresh()) --------------------------------------
let calls; // ordered record of DB + Redis side effects
let parsed_set; // what get_redis_set_members returns
let tx_error; // throw inside db.tx when set
let deleted_count;

stubModule("utils/db/pg-pool", {
  tx: async (fn) => {
    const t = {
      result: async (sql, params) => {
        calls.push({ op: "delete", sql, params });
        return { rowCount: deleted_count };
      },
      none: async (sql, params) => {
        if (tx_error) throw tx_error;
        calls.push({ op: params ? "upsert" : "insert", sql, params });
      }
    };
    const out = await fn(t);
    calls.push({ op: "commit" });
    return out;
  },
  none: async () => {},
  any: async () => []
});
stubModule("redis/redisHelpers", {
  get_redis_set_members: async (sme, set_name) => {
    calls.push({ op: "smembers", sme, set_name });
    return parsed_set.slice();
  },
  add_redis_set_member: async (sme, set_name, member) => {
    calls.push({ op: "sadd", sme, set_name, member });
  }
});

const SME = "SME10007";
const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "siemens-cv-"));
process.env.DATA_STORE_DEV = tmp; // read by Siemens_10 at construction

const Siemens_10 = require("../../acquisition/Siemens_10");
const siemens_cv_app_event_parser = require("./siemens_cv_app_event");
const { select_files_to_parse } = siemens_cv_app_event_parser;

const SEP = "------------------------------";
const day_file = (dd, lines) => [
  `XA160418_2026_11_${dd}_AppEventLog.txt`,
  ["Application Event Log", "Domain : AXA-HOST", SEP, ...lines, ""].join("\r\n")
];
const ev = (dd, time, text) =>
  `I  ${dd}-Nov-26 ${time}\t2\tAX_SF            <I>${text}</I>`;

let sys_dir;
let events;
function fresh(files, { parsed = [] } = {}) {
  calls = [];
  events = [];
  parsed_set = parsed;
  tx_error = null;
  deleted_count = 0;
  sys_dir = nodePath.join(tmp, SME);
  fs.rmSync(sys_dir, { recursive: true, force: true });
  if (files) {
    fs.mkdirSync(nodePath.join(sys_dir, "LogFiles_zips"), { recursive: true });
    for (const [name, body] of files) {
      fs.writeFileSync(nodePath.join(sys_dir, name), body);
    }
  }
  const System = new Siemens_10(
    {
      id: SME,
      modality: "CV/IR",
      time_zone_id: "America/New_York",
      // Pre-docker host path from config.acquisition: must NOT be read.
      debian_server_path: "/home/prod/hhm_data_acquisition/files/SME10007"
    },
    {
      file_name: "AppEventLog.txt",
      parsers: ["cv_app_event_line"],
      pg_tables: ["siemens_cv"]
    },
    "job-1",
    { run_id: "run-1", log_events: [] }
  );
  System.addLogEvent = async (type, run_log, name, tag, note, error) => {
    events.push({ type, name, note, error });
  };
  return System;
}
const errors = () => events.filter((e) => e.type === "ERROR");
const ops = () => calls.map((c) => (c.op === "sadd" ? `sadd:${c.member}` : c.op));

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// --- select_files_to_parse ----------------------------------------------------

test("select_files_to_parse: unparsed AppEventLog files, oldest date first", () => {
  assert.deepEqual(
    select_files_to_parse(
      [
        "LogFiles_zips",
        ".XA160418_2026_11_01_AppEventLog.txt",
        "XA160418_2026_11_10_AppEventLog.txt",
        "XA160418_2026_11_09_AppEventLog.txt",
        "XA160418_2026_11_11_AppEventLog.txt",
        "XA160418_2026_11_12_LogFiles.zip"
      ],
      ["XA160418_2026_11_10_AppEventLog.txt"]
    ),
    [
      { file: "XA160418_2026_11_09_AppEventLog.txt", date: "2026_11_09" },
      { file: "XA160418_2026_11_11_AppEventLog.txt", date: "2026_11_11" }
    ]
  );
});

// --- docker adaptation ----------------------------------------------------

test("get_directory_files lists ${DATA_STORE_DEV}/<SME>, not debian_server_path", async () => {
  const System = fresh([day_file("09", [ev("09", "08:00:00", "a")])]);
  assert.equal(System.directory_path, `${tmp}/${SME}`);
  await System.get_directory_files();
  assert.deepEqual(errors(), []);
  assert.deepEqual(System.files_in_dir.sort(), [
    "LogFiles_zips",
    "XA160418_2026_11_09_AppEventLog.txt"
  ]);
});

test("unlistable directory is an ERROR, not 'no new files'", async () => {
  const System = fresh(null); // <SME> dir does not exist
  await siemens_cv_app_event_parser(System, "2026-12-22T00:00:00.000Z");
  const errs = errors();
  assert.ok(errs.some((e) => /Could not list AppEventLog directory/.test(e.error?.message)));
  assert.ok(!events.some((e) => /No new AppEventLog/.test(e.note?.message || "")));
  assert.deepEqual(calls, []); // Redis and DB never touched
});

// --- parse + persist ------------------------------------------------------

test("new days: replace-day transaction, then mark parsed, oldest first", async () => {
  const System = fresh(
    [
      day_file("09", [ev("09", "08:00:00", "old")]),
      day_file("11", [ev("11", "07:00:00", "later")]),
      day_file("10", [
        ev("10", "00:00:00", "midnight"),
        "   Time: 00:00:00, Process: foo",
        "   Text: SET error 0x123",
        SEP,
        ev("10", "23:59:59", "last")
      ])
    ],
    { parsed: ["XA160418_2026_11_09_AppEventLog.txt"] }
  );
  await siemens_cv_app_event_parser(System, "2026-12-22T00:00:00.000Z");
  assert.deepEqual(errors(), []);
  assert.deepEqual(ops(), [
    "smembers",
    "delete", "insert", "upsert", "commit",
    "sadd:XA160418_2026_11_10_AppEventLog.txt",
    "delete", "insert", "upsert", "commit",
    "sadd:XA160418_2026_11_11_AppEventLog.txt"
  ]);

  const [del10, ins10, up10] = calls.filter((c) => c.op !== "smembers");
  // The file's day in the site time zone.
  assert.deepEqual(del10.params, [
    SME,
    "2026-11-10T00:00:00.000-05:00",
    "2026-11-11T00:00:00.000-05:00"
  ]);
  assert.match(ins10.sql, /^insert into "log"\."siemens_cv"\(.*"medcom_text".*\) values/);
  assert.match(ins10.sql, /'SET error 0x123'/);
  assert.match(ins10.sql, /'midnight'/);
  // rpp_host_datetime gets the newest row of the file.
  assert.equal(up10.params[0], SME);
  assert.equal(up10.params[1], "2026-11-10T23:59:59.000-05:00");
  assert.match(up10.sql, /GREATEST/);
});

test("a row outside the file's day refuses the file; later files still run", async () => {
  const System = fresh([
    day_file("09", [ev("09", "08:00:00", "ok"), ev("10", "00:00:01", "next day")]),
    day_file("10", [ev("10", "08:00:00", "fine")])
  ]);
  await siemens_cv_app_event_parser(System, "2026-12-22T00:00:00.000Z");
  const errs = errors();
  assert.equal(errs.length, 1);
  assert.equal(errs[0].note.file, "XA160418_2026_11_09_AppEventLog.txt");
  assert.match(errs[0].error.message, /outside 2026_11_09; file not inserted/);
  assert.deepEqual(ops(), [
    "smembers",
    "delete", "insert", "upsert", "commit",
    "sadd:XA160418_2026_11_10_AppEventLog.txt"
  ]);
});

test("failed transaction: file is not marked parsed (retried next run)", async () => {
  const System = fresh([day_file("10", [ev("10", "08:00:00", "x")])]);
  tx_error = new Error("insert failed");
  await siemens_cv_app_event_parser(System, "2026-12-22T00:00:00.000Z");
  assert.equal(errors().length, 1);
  assert.ok(!calls.some((c) => c.op === "sadd" || c.op === "commit"));
});

test("a day with no events is marked parsed without touching the DB", async () => {
  const System = fresh([day_file("10", [])]);
  await siemens_cv_app_event_parser(System, "2026-12-22T00:00:00.000Z");
  assert.deepEqual(errors(), []);
  assert.deepEqual(ops(), ["smembers", "sadd:XA160418_2026_11_10_AppEventLog.txt"]);
});

test("nothing new: one WARN, no DB", async () => {
  const System = fresh([day_file("10", [ev("10", "08:00:00", "x")])], {
    parsed: ["XA160418_2026_11_10_AppEventLog.txt"]
  });
  await siemens_cv_app_event_parser(System, "2026-12-22T00:00:00.000Z");
  assert.deepEqual(errors(), []);
  assert.deepEqual(ops(), ["smembers"]);
  assert.ok(events.some((e) => e.type === "WARN" && /No new AppEventLog/.test(e.note.message)));
});
