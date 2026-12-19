import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { Store, type Row } from "../server/store.ts";
import { createApp } from "../server/app.ts";
import { hostelId, mobile, parseClass } from "../server/hostelId.ts";

const url = process.env.COMMUNITY_TEST_DATABASE_URL;
// Never send real SMS from tests: without these the code is only logged.
delete process.env.MESSAGECENTRAL_CUSTOMER_ID;
delete process.env.MESSAGECENTRAL_PASSWORD;

test("Hostel IDs follow HST + name letters + class + birth date and never repeat", () => {
  assert.deepEqual(parseClass(" 1  ec "), {
    semester: 1,
    year: 1,
    department: "EC",
    course: "Diploma",
    idPart: "1EC",
  });
  assert.equal(parseClass("BE")?.idPart, "BE");
  // The register numbers classes by year ("2 BE" is Year 2, now in
  // Semester 3); mess registers use Roman semesters ("V CS" is Semester 5).
  assert.equal(parseClass("2 BE")?.year, 2);
  assert.equal(parseClass("2 BE")?.semester, 3);
  assert.equal(parseClass("V CS")?.year, 3);
  assert.equal(parseClass("V CS")?.semester, 5);
  assert.equal(parseClass("EC"), null);
  assert.equal(parseClass("III BE")?.year, 3);
  // Diploma 1–3, B.E. 2–4, PUC 1–2; outside those years the class is unclear.
  assert.equal(parseClass("I BE"), null);
  assert.equal(parseClass("II PUC")?.course, "PUC");
  assert.equal(parseClass("III PUC"), null);
  assert.equal(parseClass("R I JD")?.year, 1);
  assert.equal(parseClass("I CA")?.idPart, "1CA");
  // Old mess registers wrote Diploma semesters: IV is Year 2.
  assert.equal(parseClass("IV EC")?.idPart, "2EC");
  assert.equal(parseClass("I PUC")?.course, "PUC");
  assert.equal(parseClass("STC"), null);
  assert.equal(parseClass("111 EC"), null);
  const taken = new Set<string>();
  const first = hostelId("AANCHAL VERMA", "1EC", "2007-05-08", taken);
  assert.equal(first, "HSTAAN1EC070508");
  taken.add(first);
  // Same first three letters, class and birthday: the next letters of the
  // name in order (A, A, Y) keep it unique.
  assert.equal(
    hostelId("AANYA", "1EC", "2007-05-08", taken),
    "HSTAAY1EC070508",
  );
  // A two-letter name is padded.
  assert.equal(hostelId("LI", "BE", "2006-01-02", taken), "HSTLIXBE060102");
  assert.equal(mobile("+91 98765 43210"), "9876543210");
  assert.equal(mobile("90000000021"), "");
  assert.equal(mobile(""), "");
});

test(
  "the Admin uploads the admission register; students set a password with their Hostel ID and an SMS code, then sign in",
  { skip: !url },
  async (t) => {
    const owner = new pg.Pool({ connectionString: url });
    assert(
      (
        await owner.query("SELECT current_database() AS name")
      ).rows[0].name.endsWith("_test"),
    );
    const role = "hostel360_community_test";
    await owner.query("DROP SCHEMA IF EXISTS hostel360 CASCADE");
    for (const m of [
      "20261111000000_hostel360",
      "20261111010000_communities",
      "20261115010000_gateway",
      "20261115020000_payment_recovery",
      "20261121010000_parent_details",
      "20261123010000_leave_warden",
      "20261124010000_sponsors",
      "20261125010000_meal_tokens",
      "20261128010000_holidays_concession",
      "20261129010000_admission_heads",
      "20261130010000_hostel_ids",
      "20261201010000_semesters",
      "20261202010000_mess_unmatched",
    ])
      await owner.query(
        await readFile(
          new URL(`../supabase/migrations/${m}.sql`, import.meta.url),
          "utf8",
        ),
      );
    await owner.query(
      `GRANT USAGE ON SCHEMA hostel360 TO ${role}; GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA hostel360 TO ${role}; GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA hostel360 TO ${role}; GRANT DELETE ON hostel360.sessions,hostel360.login_attempts,hostel360.onboarding_attempts,hostel360.phone_codes TO ${role}`,
    );
    const pool = new pg.Pool({
      connectionString: url,
      options: `-c role=${role}`,
    });
    const db = new Store(pool, true);
    const server = createApp(db).listen(0, "127.0.0.1");
    await once(server, "listening");
    // Without an SMS provider the code is logged; read it from there.
    const sms: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => {
      const m = /code for (\d+): (\d{6})/.exec(String(args[0]));
      if (m) sms.push(`${m[1]}:${m[2]}`);
      else log(...args);
    };
    t.after(async () => {
      console.log = log;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pool.end();
      await owner.end();
    });
    const address = server.address();
    assert(address && typeof address !== "string");
    const request = async (path: string, cookie = "", body?: unknown) => {
      const r = await fetch(
        `http://127.0.0.1:${address.port}/api${path}${path.includes("?") ? "&" : "?"}community=jss`,
        {
          method: body === undefined ? "GET" : "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Hostel360": "1",
            cookie,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
      );
      return {
        status: r.status,
        body: await r.json(),
        cookie: r.headers.get("set-cookie")?.split(";")[0] || "",
      };
    };
    const password = "HostelIdExample12!";
    const community = await db.get(
      "INSERT INTO communities (code,name,created_at) VALUES ('jss','JSS PDA',?) RETURNING *",
      new Date().toISOString(),
    );
    for (const [email, r] of [
      ["admin@test.local", "Admin"],
      ["manager@test.local", "Manager"],
    ]) {
      assert.equal(
        (
          await request("/communities/join", "", {
            code: "jss",
            name: r,
            email,
            password,
            role: "Manager",
          })
        ).status,
        201,
      );
      await db.inCommunity(community.id, () =>
        db.run(
          "UPDATE users SET role=?,membership_status='Approved' WHERE email=?",
          r,
          email,
        ),
      );
    }
    const login = async (email: string, pass = password) =>
      request("/login", "", { email, password: pass });
    const admin = (await login("admin@test.local")).cookie;
    const manager = (await login("manager@test.local")).cookie;

    // Rows as the browser reads them from the Girls and Boys sheets.
    const register: Row[] = [
      {
        sheet: "Girls",
        row: 7,
        name: "AANCHAL VERMA",
        class: "1 EC",
        gender: "F",
        disability: "HI",
        address: "D/O DINESH KUMAR VERMA, UTTAR PRADESH 224202",
        religion_caste: "HINDU",
        dob: "2007-05-08",
        group: "GM",
        phone: "9000000001",
      },
      {
        sheet: "Girls",
        row: 8,
        name: "AANYA",
        class: "1 EC",
        gender: "F",
        disability: "HI",
        address: "Mysuru",
        religion_caste: "Hindu Vokkaliga",
        dob: "2007-05-08",
        group: "3AG",
        phone: "90000000021",
      },
      {
        sheet: "Girls",
        row: 9,
        name: "ANITHA",
        class: "1 FT",
        gender: "F",
      },
      {
        sheet: "Boys",
        row: 7,
        name: "RAVI KUMAR",
        class: "3 BE",
        gender: "M",
        disability: "OP",
        address: "Bidar",
        religion_caste: "Hindu Lingayath",
        dob: "2006-01-02",
        group: "3BG",
        phone: "+91 90000 00003",
      },
      {
        sheet: "Boys",
        row: 8,
        name: "Ravi  Kumar",
        class: "3 BE",
        gender: "M",
        dob: "2006-01-02",
      },
    ];
    const preview = (who: string, rows = register) =>
      request("/imports/preview", who, { kind: "students", rows });
    assert.equal((await preview(manager)).status, 403);
    const first = (await preview(admin)).body;
    assert.deepEqual(
      first.errors.map((e: Row) => e.row),
      ["Boys row 8"],
    );
    // Anitha has no date of birth or phone: she is registered and flagged.
    assert.equal(first.students.length, 4);
    assert.deepEqual(
      first.warnings.map((w: Row) => w.error),
      [
        "AANYA: 90000000021 is not a valid mobile number.",
        "ANITHA: no date of birth, no mobile number.",
      ],
    );
    assert.equal(
      (
        await request(`/imports/${first.id}/commit`, admin, {
          academic_year: "2026-2028",
        })
      ).status,
      400,
    );
    const done = await request(`/imports/${first.id}/commit`, admin, {
      academic_year: "2026-2027",
      charge_fees: true,
    });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.deepEqual(
      done.body.students.map((s: Row) => [s.name, s.code, s.phone]),
      [
        ["AANCHAL VERMA", "HSTAAN1EC070508", "9000000001"],
        ["AANYA", "HSTAAY1EC070508", "90000000021"],
        ["ANITHA", "HSTANI1FT000000", ""],
        ["RAVI KUMAR", "HSTRAVBE060102", "9000000003"],
      ],
    );
    const workspace = (await request("/workspace", admin)).body;
    const aanchal = workspace.students.find(
      (s: Row) => s.code === "HSTAAN1EC070508",
    );
    assert.deepEqual(
      [
        aanchal.course,
        aanchal.department,
        aanchal.semester,
        aanchal.year,
        aanchal.gender,
        aanchal.disability,
        aanchal.religion_caste,
        aanchal.dob,
        aanchal.caste_group,
        aanchal.academic_year,
        aanchal.admission_type,
        aanchal.room,
      ],
      [
        "Diploma",
        "EC",
        1,
        1,
        "Female",
        "HI",
        "HINDU",
        "2007-05-08",
        "GM",
        "2026-2027",
        "Fresher",
        "",
      ],
    );
    // Fresher fees ₹19,900 for Year 1; Existing student fees ₹15,900 for Ravi.
    const owed = (code: string) =>
      workspace.demands
        .filter(
          (d: Row) =>
            d.student_id ===
            workspace.students.find((s: Row) => s.code === code).id,
        )
        .reduce((sum: number, d: Row) => sum + d.amount, 0);
    assert.equal(owed("HSTAAN1EC070508"), 1_990_000);
    assert.equal(owed("HSTRAVBE060102"), 1_590_000);
    assert.equal(
      (
        await request(`/imports/${first.id}/commit`, admin, {
          academic_year: "2026-2027",
        })
      ).status,
      409,
    );

    // Uploading the corrected sheet again adds no one twice, fills in Aanya's
    // mobile and Anitha's date of birth, and keeps Anitha's Hostel ID.
    const again = (
      await preview(admin, [
        { ...register[1], phone: "9000000002" },
        register[0],
        { ...register[2], dob: "2007-02-03" },
      ])
    ).body;
    assert.equal(again.students.length, 0);
    assert.deepEqual(
      again.known.map((k: Row) => k.code),
      ["HSTAAY1EC070508", "HSTAAN1EC070508", "HSTANI1FT000000"],
    );
    const fixed = await request(`/imports/${again.id}/commit`, admin, {
      academic_year: "2026-2027",
    });
    assert.deepEqual([fixed.body.count, fixed.body.updated], [0, 2]);

    // On the Flagged students page the Admin fixes only flagged details.
    const anitha = (await request("/workspace", admin)).body.students.find(
      (s: Row) => s.code === "HSTANI1FT000000",
    );
    assert.equal(anitha.dob, "2007-02-03");
    const fix = (body: Row, who = admin) =>
      request(`/students/${anitha.id}/fix`, who, body);
    assert.equal((await fix({ phone: "9000000004" }, manager)).status, 403);
    assert.equal((await fix({ gender: "Male" })).status, 409);
    assert.equal((await fix({ phone: "12345" })).status, 400);
    assert.equal((await fix({ phone: "+91 90000 00004" })).status, 200);
    assert.equal(
      (await request("/workspace", admin)).body.students.find(
        (s: Row) => s.id === anitha.id,
      ).phone,
      "9000000004",
    );
    assert.equal((await fix({ phone: "9000000005" })).status, 409);

    // Aanchal sets her password with her Hostel ID and the SMS code.
    const id = "hstaan1ec070508";
    assert.equal(
      (
        await request("/student-access/code", "", {
          hostel_id: "HSTNOPE1EC000000",
        })
      ).status,
      404,
    );
    const sent = await request("/student-access/code", "", { hostel_id: id });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal(sent.body.phone, "******0001");
    assert.equal(
      (await request("/student-access/code", "", { hostel_id: id })).status,
      429,
    );
    const code = sms.at(-1)!;
    assert.match(code, /^9000000001:\d{6}$/);
    const wrong = code.endsWith("000000") ? "111111" : "000000";
    assert.equal(
      (
        await request("/student-access/verify", "", {
          hostel_id: id,
          code: wrong,
        })
      ).status,
      400,
    );
    // No password can be set before the phone is verified.
    assert.equal(
      (
        await request("/student-access/password", "", {
          hostel_id: id,
          token: "guess",
          password,
        })
      ).status,
      400,
    );
    const verified = await request("/student-access/verify", "", {
      hostel_id: id,
      code: code.slice(-6),
    });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    assert.equal(verified.body.name, "AANCHAL VERMA");
    const token = verified.body.token;
    assert.equal(
      (
        await request("/student-access/password", "", {
          hostel_id: id,
          token,
          password: "short",
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await request("/student-access/password", "", {
          hostel_id: id,
          token,
          password,
        })
      ).status,
      200,
    );
    // The token works once.
    assert.equal(
      (
        await request("/student-access/password", "", {
          hostel_id: id,
          token,
          password: "AnotherPassword12!",
        })
      ).status,
      400,
    );
    assert.equal((await login(id, "WrongPassword12!")).status, 401);
    const signedIn = await login(id);
    assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
    const mine = (await request("/workspace", signedIn.cookie)).body;
    assert.equal(mine.user.role, "Student");
    assert.deepEqual(
      mine.students.map((s: Row) => s.code),
      ["HSTAAN1EC070508"],
    );

    // A student without a valid mobile number cannot get a code.
    await db.inCommunity(community.id, () =>
      db.run("UPDATE students SET phone='' WHERE code='HSTRAVBE060102'"),
    );
    assert.equal(
      (
        await request("/student-access/code", "", {
          hostel_id: "HSTRAVBE060102",
        })
      ).status,
      409,
    );

    // The same steps reset a forgotten password and end old sessions.
    await db.inCommunity(community.id, () =>
      db.run("UPDATE phone_codes SET sent_at=0"),
    );
    await request("/student-access/code", "", { hostel_id: id });
    const reset = await request("/student-access/verify", "", {
      hostel_id: id,
      code: sms.at(-1)!.slice(-6),
    });
    assert.equal(
      (
        await request("/student-access/password", "", {
          hostel_id: id,
          token: reset.body.token,
          password: "AnotherPassword12!",
        })
      ).status,
      200,
    );
    assert.equal((await request("/workspace", signedIn.cookie)).status, 401);
    assert.equal((await login(id)).status, 401);
    assert.equal((await login(id, "AnotherPassword12!")).status, 200);
  },
);
