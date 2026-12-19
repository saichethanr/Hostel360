import type { Express } from "express";
import { randomUUID } from "node:crypto";
import ExcelJS from "exceljs";
import { hashPassword, studentCode } from "./db.js";
import { archive, saveBackup } from "./backup.js";
import { type Store, type Row } from "./store.js";
import { blockLetter, parseBlocks, roomList } from "./rooms.js";
import { admissionHeads, feeKey } from "./challan.js";
import {
  courseOf,
  courses,
  hostelId,
  mobile,
  parseClass,
  studentFlags,
} from "./hostelId.js";
import {
  ensure,
  today,
  now,
  validDate,
  validMonth,
  integer,
  text,
  me,
  staff,
  admin,
  supabase,
  categories,
} from "./http.js";

type Services = {
  db: Store;
  audit: (
    actor: { name: string },
    action: string,
    detail: string,
  ) => Promise<void>;
  demands: (id?: number) => Promise<Row[]>;
  payments: (id?: number) => Promise<Row[]>;
  settings: () => Promise<Record<string, string>>;
  applyCredit: () => Promise<void>;
};
// Hostel details a student gives once, either with their join request or
// later from My application. Staff decide on it with a room in one step.
const phonePattern = /^\+?[\d\s-]{10,15}$/;
export function applicationInput(b: Row) {
  for (const key of ["name", "department", "phone", "guardian"])
    ensure(
      text(b[key]),
      `A valid ${key === "guardian" ? "parent name" : key} is required.`,
    );
  ensure(phonePattern.test(b.phone), "Enter a valid phone number.");
  ensure(
    typeof b.guardian_phone === "string" && phonePattern.test(b.guardian_phone),
    "Enter a valid parent phone number.",
  );
  ensure(
    Number.isInteger(b.year) && b.year >= 1 && b.year <= 6,
    "Year must be between 1 and 6.",
  );
  ensure(
    ["Fresher", "Existing"].includes(b.admission_type),
    "Select a valid admission type.",
  );
  ensure(
    text(b.email) &&
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email) &&
      text(b.course) &&
      /^20\d{2}-20\d{2}$/.test(b.academic_year) &&
      text(b.address, 1000),
    "Enter a valid email, course, academic year (YYYY-YYYY) and address.",
  );
}
export async function submitApplication(
  db: Store,
  audit: Services["audit"],
  b: Row,
  userId: number | null,
  actor: { name: string },
) {
  applicationInput(b);
  ensure(
    !userId ||
      !(await db.get("SELECT id FROM applications WHERE user_id=?", userId)),
    "You have already submitted an application.",
    409,
  );
  const r = await db.get(
    "INSERT INTO applications (user_id,name,roll,email,phone,department,course,year,academic_year,guardian,guardian_phone,address,admission_type,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id",
    userId,
    b.name.trim(),
    // College IDs are no longer collected; the hostel code identifies people.
    "",
    b.email.toLowerCase().trim(),
    b.phone,
    b.department,
    b.course,
    b.year,
    b.academic_year,
    b.guardian,
    b.guardian_phone.trim(),
    b.address,
    b.admission_type,
    now(),
  );
  await audit(actor, "Application submitted", `#${r.id} · ${b.name}`);
  return r;
}
// Admission fees in paise per challan head, editable by the Admin in
// Settings. Freshers also pay a refundable mess caution deposit under Fund.
const types = ["fresher", "existing"] as const;
const startingFees: Record<string, number> = {
  management_development: 500000,
  fund_others: 250000,
  establishment_establishment: 840000,
};
export const feeDefaults: Record<string, string> = Object.fromEntries(
  courses.flatMap((course) =>
    types.flatMap((type) =>
      admissionHeads.flatMap(({ category, heads }) =>
        heads.map(({ key }) => {
          const amount =
            type === "fresher" && category === "Fund" && key === "caution"
              ? 400000
              : (startingFees[`${category.toLowerCase()}_${key}`] ?? 0);
          return [feeKey(type, category, key, course.key), String(amount)];
        }),
      ),
    ),
  ),
);
const feeLines = (type: string, course: string) =>
  admissionHeads.flatMap(({ category, heads }) =>
    heads.map(({ key, label }) => ({
      category,
      label,
      key: feeKey(
        type === "Fresher" ? "fresher" : "existing",
        category,
        key,
        courseOf(course).key,
      ),
    })),
  );
// Saves a PDF, PNG or JPEG (2 MB max) privately for a student and records
// it; `after` runs in the same transaction. Returns the document id.
export async function storeDocument(
  db: Store,
  id: number,
  b: Row,
  actor: { id: number },
  after: (documentId: number) => Promise<void>,
): Promise<number> {
  ensure(
    text(b.name, 200) &&
      typeof b.content === "string" &&
      b.content.length <= 2_800_000,
    "Select a PDF, JPEG or PNG smaller than 2 MB.",
  );
  const bytes = Buffer.from(b.content, "base64");
  const mime =
    bytes.subarray(0, 5).toString() === "%PDF-"
      ? "application/pdf"
      : bytes
            .subarray(0, 8)
            .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        ? "image/png"
        : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
          ? "image/jpeg"
          : "";
  ensure(
    mime && bytes.length <= 2_000_000,
    "Only PDF, PNG and JPEG files up to 2 MB are accepted.",
  );
  const path = `${db.communities ? `communities/${db.communityId}/` : ""}${id}/${randomUUID()}`;
  const storage = supabase().storage.from("student-documents");
  const upload = await storage.upload(path, bytes, {
    contentType: mime,
    upsert: false,
  });
  ensure(!upload.error, "Document upload failed. Please try again.");
  try {
    return await db.transaction(async () => {
      const doc = await db.get(
        "INSERT INTO documents (student_id,name,path,mime,bytes,uploaded_by,created_at) VALUES (?,?,?,?,?,?,?) RETURNING id",
        id,
        b.name,
        path,
        mime,
        bytes.length,
        actor.id,
        now(),
      );
      await after(doc.id);
      return doc.id;
    });
  } catch (e) {
    await storage.remove([path]);
    throw e;
  }
}
export function registerOperations(
  app: Express,
  { db, audit, demands, payments, settings, applyCredit }: Services,
) {
  // Adds one due per admission fee line for each student (type Fresher or
  // Existing); returns the total charged.
  async function chargeAdmission(
    students: { id: number; type: string }[],
    academicYear: string,
    actor: { id: number },
  ) {
    const fees = await settings();
    // Each student type (Diploma, B.E., PUC) has its own admission fees.
    const course = new Map<number, string>(
      (await db.all("SELECT id,course FROM students")).map((s) => [
        s.id,
        s.course,
      ]),
    );
    const rows = students.flatMap(({ id, type }) =>
      feeLines(type, course.get(id) || "Diploma")
        .map((l) => ({ ...l, studentId: id, amount: Number(fees[l.key]) }))
        .filter((l) => l.amount > 0),
    );
    if (rows.length)
      await db.insertRows(
        "demands",
        [
          "student_id",
          "category",
          "period",
          "description",
          "amount",
          "finalized_by",
          "created_at",
        ],
        rows.map((r) => [
          r.studentId,
          r.category,
          // Admission is billed per academic year; only Mess is monthly.
          academicYear,
          `Admission · ${r.label}`,
          r.amount,
          actor.id,
          now(),
        ]),
      );
    await applyCredit();
    return rows.reduce((sum, r) => sum + r.amount, 0);
  }
  // With blocks set up, a student goes only to a real room with a free bed.
  async function checkRoom(room: string, studentId = 0) {
    const rooms = roomList(parseBlocks((await settings()).blocks));
    if (!rooms.length) return;
    const r = rooms.find((r) => r.room === room && !r.common);
    ensure(r, "Choose a block and room from the list.");
    const { count } = await db.get(
      "SELECT COUNT(*) AS count FROM students WHERE room=? AND status='Active' AND id<>?",
      room,
      studentId,
    );
    ensure(
      count < r.capacity,
      `Room ${room} is full (${r.capacity} students).`,
      409,
    );
  }
  function studentInput(b: Row) {
    for (const key of ["name", "department", "room", "phone", "guardian"])
      ensure(
        text(b[key]),
        `A valid ${key === "guardian" ? "parent name" : key} is required.`,
      );
    ensure(
      b.roll === undefined || b.roll === null || typeof b.roll === "string",
      "Invalid roll.",
    );
    ensure(/^\+?[\d\s-]{10,15}$/.test(b.phone), "Enter a valid phone number.");
    ensure(
      Number.isInteger(b.year) && b.year >= 1 && b.year <= 6,
      "Year must be between 1 and 6.",
    );
    ensure(
      ["Fresher", "Existing"].includes(b.admission_type),
      "Select a valid admission type.",
    );
    ensure(
      validDate(b.joined) && b.joined <= today(),
      "Enter a valid joining date, not in the future.",
    );
    ensure(
      !b.guardian_phone || phonePattern.test(b.guardian_phone),
      "Enter a valid parent phone number.",
    );
    for (const key of ["course", "academic_year", "guardian_phone", "address"])
      ensure(
        b[key] === undefined ||
          (typeof b[key] === "string" &&
            b[key].length <= (key === "address" ? 1000 : 120)),
        `Invalid ${key}.`,
      );
  }
  async function addStudent(b: Row, actor: { name: string }) {
    studentInput(b);
    await checkRoom(b.room.trim());
    const [next] = await db.studentIds(1);
    const code = studentCode(next, b.joined);
    // The roll column stays unique; without a college ID it holds the code.
    const roll = (b.roll || "").trim() || code;
    ensure(
      !(await db.get(
        "SELECT id FROM students WHERE lower(roll)=lower(?)",
        roll,
      )),
      "This student is already registered.",
      409,
    );
    await db.run(
      "INSERT INTO students (id,code,roll,name,department,year,room,phone,guardian,admission_type,joined,course,academic_year,address,guardian_phone) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      next,
      code,
      roll,
      b.name.trim(),
      b.department.trim(),
      b.year,
      b.room.trim(),
      b.phone.trim(),
      b.guardian.trim(),
      b.admission_type,
      b.joined,
      b.course || "B.E.",
      b.academic_year || "",
      b.address || "",
      b.guardian_phone || "",
    );
    await db.run(
      "INSERT INTO room_history (student_id,room,started,reason) VALUES (?,?,?,'Initial admission')",
      next,
      b.room.trim(),
      b.joined,
    );
    await audit(actor, "Student registered", `${b.name} · ${code}`);
    return next;
  }
  // The student details template, as in the hostel register. The Admin
  // adds students with it and can correct any detail later; the Hostel ID
  // never changes.
  function templateInput(b: Row) {
    ensure(text(b.name, 120), "Enter the student's name.");
    const course = courses.find((c) => c.name === b.course);
    ensure(course, "Choose Diploma, B.E. or PUC.");
    const c = course!;
    ensure(
      Number.isInteger(b.year) && b.year >= c.min && b.year <= c.max,
      `${c.name} students are in Year ${c.min} to ${c.max}.`,
    );
    const department =
      c.name === "Diploma"
        ? String(b.department || "")
            .trim()
            .toUpperCase()
        : c.name === "B.E."
          ? "BE"
          : "PUC";
    ensure(
      /^[A-Z]{2,4}$/.test(department),
      "Enter the Diploma branch, such as EC.",
    );
    ensure(["Female", "Male"].includes(b.gender), "Choose Female or Male.");
    ensure(
      !b.dob || (validDate(b.dob) && b.dob < today()),
      "Enter a valid date of birth.",
    );
    ensure(!b.phone || mobile(b.phone), "Enter a 10-digit mobile number.");
    ensure(
      !b.guardian_phone || mobile(b.guardian_phone),
      "Enter a valid 10-digit parent phone number.",
    );
    ensure(
      ["Fresher", "Existing"].includes(b.admission_type),
      "Choose Fresher or Existing.",
    );
    const str = (key: string, max: number) => {
      ensure(
        b[key] === undefined ||
          b[key] === null ||
          (typeof b[key] === "string" && b[key].length <= max),
        `Invalid ${key.replace("_", " ")}.`,
      );
      return String(b[key] ?? "")
        .replace(/\s+/g, " ")
        .trim();
    };
    return {
      name: b.name.replace(/\s+/g, " ").trim(),
      course: c.name,
      department,
      year: b.year as number,
      semester: (b.year as number) * 2 - 1,
      gender: b.gender as string,
      dob: (b.dob as string) || "",
      phone: mobile(b.phone || ""),
      guardian: str("guardian", 120),
      guardian_phone: mobile(b.guardian_phone || ""),
      disability: str("disability", 40),
      address: str("address", 1000),
      religion_caste: str("religion_caste", 120),
      caste_group: str("caste_group", 20),
      admission_type: b.admission_type as string,
    };
  }
  app.post("/api/students", async (req, res) => {
    admin(res);
    const b = req.body;
    const t = templateInput(b);
    ensure(
      validDate(b.joined) && b.joined <= today(),
      "Enter a valid joining date, not in the future.",
    );
    ensure(
      typeof b.academic_year === "string" &&
        /^20\d{2}-20\d{2}$/.test(b.academic_year),
      "Enter the academic year, such as 2026-2027.",
    );
    const room = typeof b.room === "string" ? b.room.trim() : "";
    const id = await db.transaction(async () => {
      if (room) await checkRoom(room);
      ensure(
        !(await db.get(
          "SELECT id FROM students WHERE upper(name)=upper(?) AND dob=? AND dob<>''",
          t.name,
          t.dob,
        )),
        "A student with this name and date of birth is already registered.",
        409,
      );
      // Hostel ID from the name, class and birth date, never reused.
      const taken = new Set<string>(
        (await db.all("SELECT code FROM students")).map((s) => s.code),
      );
      const code = hostelId(
        t.name,
        t.course === "Diploma" ? `${t.year}${t.department}` : t.department,
        t.dob,
        taken,
      );
      const [next] = await db.studentIds(1);
      await db.insertRows(
        "students",
        [
          "id",
          "code",
          "roll",
          ...Object.keys(t),
          "room",
          "joined",
          "academic_year",
        ],
        [
          [
            next,
            code,
            code,
            ...Object.values(t),
            room,
            b.joined,
            b.academic_year,
          ],
        ],
      );
      if (room)
        await db.run(
          "INSERT INTO room_history (student_id,room,started,reason) VALUES (?,?,?,'Initial admission')",
          next,
          room,
          b.joined,
        );
      if (b.charge_fees === true)
        await chargeAdmission(
          [{ id: next, type: t.admission_type }],
          b.academic_year,
          me(res),
        );
      await audit(me(res), "Student registered", `${t.name} · ${code}`);
      return next;
    });
    res.status(201).json({ id });
  });
  // The Admin corrects a student's details. Fees already issued stay.
  app.post("/api/students/:id/details", async (req, res) => {
    admin(res);
    const t = templateInput(req.body);
    await db.transaction(async () => {
      const s = await db.get(
        "SELECT * FROM students WHERE id=?",
        Number(req.params.id),
      );
      ensure(s, "Student not found.", 404);
      await db.run(
        `UPDATE students SET ${Object.keys(t)
          .map((k) => `${k}=?`)
          .join(",")} WHERE id=?`,
        ...Object.values(t),
        s.id,
      );
      const changed = Object.fromEntries(
        Object.entries(t).filter(([k, v]) => String(s[k] ?? "") !== String(v)),
      );
      await audit(
        me(res),
        "Student details edited",
        `${s.code} · ${JSON.stringify(changed)}`,
      );
    });
    res.json({ ok: true });
  });
  // Fix a flagged student: only fields the Flagged students page lists as
  // wrong can change, so approved details stay as they were. The Hostel ID
  // stays the same.
  app.post("/api/students/:id/fix", async (req, res) => {
    admin(res);
    const b = req.body;
    await db.transaction(async () => {
      const s = await db.get(
        "SELECT * FROM students WHERE id=?",
        Number(req.params.id),
      );
      ensure(s, "Student not found.", 404);
      const flags = studentFlags(s as Parameters<typeof studentFlags>[0]),
        set: Record<string, unknown> = {};
      for (const key of ["dob", "class", "gender", "phone"] as const) {
        const value = b[key];
        if (value === undefined || value === "") continue;
        ensure(flags[key], "Only flagged details can be corrected.", 409);
        ensure(typeof value === "string", `Invalid ${key}.`);
        if (key === "dob") {
          ensure(
            validDate(value) && value < today(),
            "Enter the date of birth.",
          );
          set.dob = value;
        } else if (key === "class") {
          const cls = parseClass(value);
          ensure(cls, "Class must look like 1 EC (Diploma) or BE.");
          Object.assign(set, {
            semester: cls!.semester,
            year: cls!.year,
            department: cls!.department,
            course: cls!.course,
          });
        } else if (key === "gender") {
          ensure(["Female", "Male"].includes(value), "Choose Female or Male.");
          set.gender = value;
        } else {
          ensure(mobile(value), "Enter a 10-digit mobile number.");
          set.phone = mobile(value);
        }
      }
      ensure(Object.keys(set).length, "Enter at least one correction.");
      await db.run(
        `UPDATE students SET ${Object.keys(set)
          .map((c) => `${c}=?`)
          .join(",")} WHERE id=?`,
        ...Object.values(set),
        s.id,
      );
      await audit(
        me(res),
        "Flagged student corrected",
        `${s.code} · ${JSON.stringify(set)}`,
      );
    });
    res.json({ ok: true });
  });
  app.post("/api/students/:id/update", async (req, res) => {
    staff(res);
    const b = req.body;
    ensure(text(b.reason, 500), "Explain why the student record is changing.");
    await db.transaction(async () => {
      const s = await db.get(
        "SELECT * FROM students WHERE id=?",
        Number(req.params.id),
      );
      ensure(s, "Student not found.", 404);
      // After approval only the room changes here; the student's details
      // stay as approved. Year and academic year move only by promotion.
      const updated = {
        ...s,
        room: typeof b.room === "string" ? b.room.trim() : s.room,
      };
      ensure(text(updated.room, 40), "Choose a room.");
      ensure(
        ["Active", "Left", "Graduated"].includes(b.status),
        "Select a valid status.",
      );
      ensure(
        s.status === "Active" || b.status === s.status,
        "A closed admission cannot be reopened.",
      );
      let exited = s.exited;
      if (s.status === "Active" && b.status !== "Active") {
        admin(res);
        ensure(
          validDate(b.exited) && b.exited >= s.joined && b.exited <= today(),
          "Choose a valid exit date.",
        );
        exited = b.exited;
        ensure(
          !(await db.get(
            "SELECT student_id FROM attendance WHERE student_id=? AND date>? LIMIT 1",
            s.id,
            exited,
          )),
          "Attendance exists after the exit date. Resolve it before closing this admission.",
        );
      }
      if (s.room !== updated.room) {
        ensure(
          s.status === "Active" && b.status === "Active",
          "Only active residents can move rooms.",
        );
        await checkRoom(updated.room, s.id);
        await db.run(
          "UPDATE room_history SET ended=? WHERE student_id=? AND ended IS NULL",
          today(),
          s.id,
        );
        await db.run(
          "INSERT INTO room_history (student_id,room,started,reason) VALUES (?,?,?,?)",
          s.id,
          updated.room,
          today(),
          b.reason,
        );
      }
      await db.run(
        "UPDATE students SET room=?,status=?,exited=?,exit_reason=? WHERE id=?",
        updated.room,
        b.status,
        exited,
        b.status === "Active" ? s.exit_reason : b.reason,
        s.id,
      );
      if (b.status !== "Active")
        await db.run(
          "UPDATE room_history SET ended=? WHERE student_id=? AND ended IS NULL",
          exited,
          s.id,
        );
      await audit(
        me(res),
        "Student record updated",
        `${s.code} · ${JSON.stringify({ before: s, after: updated, status: b.status, exited, reason: b.reason })}`,
      );
    });
    res.json({ ok: true });
  });
  app.get("/api/students/:id/history", async (req, res) => {
    const id = Number(req.params.id);
    ensure(
      me(res).role !== "Student" || id === me(res).student_id,
      "Student not found.",
      404,
    );
    res.json({
      rooms: await db.all(
        "SELECT * FROM room_history WHERE student_id=? ORDER BY id DESC",
        id,
      ),
      documents: await db.all(
        "SELECT id,name,mime,bytes,created_at FROM documents WHERE student_id=? ORDER BY id DESC",
        id,
      ),
      attendance: await db.all(
        "SELECT date,status FROM attendance WHERE student_id=? ORDER BY date DESC LIMIT 366",
        id,
      ),
    });
  });
  app.get("/api/applications", async (_req, res) => {
    const user = me(res);
    res.json(
      await db.all(
        `SELECT * FROM applications ${user.role === "Student" ? "WHERE user_id=?" : ""} ORDER BY id DESC`,
        ...(user.role === "Student" ? [user.id] : []),
      ),
    );
  });
  app.post("/api/applications", async (req, res) => {
    const user = me(res),
      applicant = user.role === "Student";
    ensure(!applicant || !user.student_id, "You are already admitted.", 409);
    const b = { ...req.body, ...(applicant ? { email: user.email } : {}) };
    const result = await db.transaction(() =>
      submitApplication(db, audit, b, applicant ? user.id : null, me(res)),
    );
    res.status(201).json(result);
  });
  app.post("/api/applications/:id/review", async (req, res) => {
    staff(res);
    const b = req.body;
    // One decision: the Admin assigns a room and approves, or rejects.
    ensure(
      ["Approved", "Rejected"].includes(b.status),
      "Choose approve or reject.",
    );
    admin(res);
    const result = await db.transaction(async () => {
      const a = await db.get(
        "SELECT * FROM applications WHERE id=?",
        Number(req.params.id),
      );
      ensure(a, "Application not found.", 404);
      ensure(
        a.status === "Submitted" || a.status === "Under Review",
        "This application has already been decided.",
        409,
      );
      let sid = null;
      if (b.status === "Approved")
        sid = await addStudent(
          { ...a, roll: a.roll || "", room: b.room, joined: b.joined },
          me(res),
        );
      if (b.status === "Rejected")
        ensure(text(b.reason, 500), "Give a reason for rejection.");
      // Approval puts the admission fees for this student type in their dues.
      if (sid)
        await chargeAdmission(
          [{ id: sid, type: a.admission_type }],
          a.academic_year,
          me(res),
        );
      if (sid && a.user_id)
        await db.run(
          "UPDATE users SET student_id=? WHERE id=?",
          sid,
          a.user_id,
        );
      // A join request carries this application: the same decision settles
      // community membership, so the student is approved exactly once.
      if (db.communities && a.user_id)
        await db.run(
          "UPDATE users SET membership_status=?,membership_reason=?,active=1 WHERE id=? AND membership_status='Pending'",
          b.status,
          b.status === "Rejected" ? b.reason.trim() : "",
          a.user_id,
        );
      await db.run(
        "UPDATE applications SET status=?,reason=?,student_id=? WHERE id=?",
        b.status,
        typeof b.reason === "string" ? b.reason.slice(0, 500) : "",
        sid,
        a.id,
      );
      await audit(
        me(res),
        `Application ${b.status.toLowerCase()}`,
        `#${a.id} · ${b.reason || b.room}`,
      );
      return { student_id: sid };
    });
    res.json(result);
  });
  // Blocks A, B, C… with their gender, rooms and beds per room. A change may
  // not remove a room or bed that a current resident occupies.
  app.post("/api/blocks", async (req, res) => {
    admin(res);
    const blocks = req.body.blocks;
    ensure(
      Array.isArray(blocks) &&
        blocks.length >= 1 &&
        blocks.length <= 26 &&
        blocks.every(
          (b: Row, i: number) =>
            b &&
            ["Female", "Male"].includes(b.gender) &&
            Number.isInteger(b.rooms) &&
            b.rooms >= 2 &&
            b.rooms <= 100 &&
            Number.isInteger(b.capacity) &&
            b.capacity >= 1 &&
            b.capacity <= 50 &&
            (b.capacities === undefined ||
              (typeof b.capacities === "object" &&
                Object.entries(b.capacities).every(
                  ([room, c]) =>
                    new RegExp(`^${blockLetter(i)}\\d+$`).test(room) &&
                    Number(room.slice(1)) < b.rooms &&
                    Number.isInteger(c) &&
                    (c as number) >= 1 &&
                    (c as number) <= 50,
                ))),
        ),
      "Each block needs Female or Male, 2 to 100 rooms and 1 to 50 students per room.",
    );
    const clean = blocks.map((b: Row) => ({
      gender: b.gender,
      rooms: b.rooms,
      capacity: b.capacity,
      ...(b.capacities && Object.keys(b.capacities).length
        ? { capacities: b.capacities }
        : {}),
    }));
    await db.transaction(async () => {
      const rooms = new Map(
        roomList(clean)
          .filter((r) => !r.common)
          .map((r) => [r.room, r.capacity]),
      );
      const occupied = await db.all(
        "SELECT room,COUNT(*) AS count FROM students WHERE status='Active' GROUP BY room",
      );
      const conflicts = occupied.filter(
        (o) => rooms.size && (rooms.get(o.room) ?? 0) < o.count,
      );
      // Rooms recorded before blocks existed are left alone.
      const known = new Set(
        roomList(parseBlocks((await settings()).blocks)).map((r) => r.room),
      );
      const lost = conflicts.filter(
        (o) => rooms.has(o.room) || known.has(o.room),
      );
      ensure(
        !lost.length,
        `These rooms have more residents than the new layout allows: ${lost.map((o) => `${o.room} (${o.count})`).join(", ")}. Move residents first.`,
        409,
      );
      await db.run(
        `INSERT INTO settings (key,value) VALUES ('blocks',?) ON CONFLICT(${db.key("key")}) DO UPDATE SET value=excluded.value`,
        JSON.stringify(clean),
      );
      await audit(
        me(res),
        "Blocks and rooms updated",
        clean
          .map(
            (b: Row, i: number) =>
              `${blockLetter(i)}: ${b.gender}, ${b.rooms} rooms × ${b.capacity}`,
          )
          .join(" · "),
      );
    });
    res.json({ ok: true });
  });
  // The Admin's fee structure: saved amounts apply to later approvals and
  // promotions only; dues already issued never change.
  app.post("/api/fee-structure", async (req, res) => {
    admin(res);
    const keys = Object.keys(feeDefaults);
    ensure(
      keys.every(
        (k) =>
          Number.isInteger(req.body[k]) &&
          req.body[k] >= 0 &&
          req.body[k] <= 100_000_000,
      ),
      "Enter every fee amount, from ₹0 up to ₹10,00,000.",
    );
    await db.transaction(async () => {
      for (const k of keys)
        await db.run(
          `INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(${db.key("key")}) DO UPDATE SET value=excluded.value`,
          k,
          String(req.body[k]),
        );
      await audit(
        me(res),
        "Fee structure updated",
        keys
          .filter((k) => req.body[k] > 0)
          .map((k) => `${k.slice(4)}: ${req.body[k] / 100} INR`)
          .join(" · "),
      );
    });
    res.json({ ok: true });
  });
  // Year-end promotion: each student moves up a year within their type's
  // years (Diploma 1–3, B.E. 2–4, PUC 1–2) and is charged that type's
  // Existing student admission fees for the new academic year.
  app.post("/api/students/promote", async (req, res) => {
    admin(res);
    const b = req.body;
    ensure(
      /^20\d{2}-20\d{2}$/.test(b.academic_year) &&
        Number(b.academic_year.slice(5)) ===
          Number(b.academic_year.slice(0, 4)) + 1,
      "Enter the new academic year as YYYY-YYYY, such as 2027-2028.",
    );
    ensure(
      Array.isArray(b.student_ids) &&
        b.student_ids.length > 0 &&
        b.student_ids.length <= 5000 &&
        b.student_ids.every(integer) &&
        new Set(b.student_ids).size === b.student_ids.length,
      "Choose the students to promote.",
    );
    // Students who failed repeat their year in the new academic year.
    const failed = new Set<number>(
      Array.isArray(b.failed_ids) ? b.failed_ids : [],
    );
    ensure(
      [...failed].every((id) => b.student_ids.includes(id)),
      "Failed students must be among the selected students.",
    );
    const result = await db.transaction(async () => {
      let total = 0;
      for (const id of b.student_ids) {
        const s = await db.get("SELECT * FROM students WHERE id=?", id);
        ensure(s && s.status === "Active", "Choose active students only.");
        ensure(
          failed.has(id) || s.year < courseOf(s.course).max,
          `${s.name} is already in Year ${s.year}, the final year.`,
        );
        // Students only move forward to a later academic year.
        ensure(
          !s.academic_year || s.academic_year < b.academic_year,
          `${s.name} is already in ${s.academic_year}.`,
          409,
        );
        await db.run(
          // A promoted student moves up a year, which is two semesters.
          "UPDATE students SET year=?,semester=?,academic_year=?,admission_type='Existing' WHERE id=?",
          failed.has(id) ? s.year : s.year + 1,
          failed.has(id) || !s.semester ? s.semester : s.semester + 2,
          b.academic_year,
          id,
        );
        total += await chargeAdmission(
          [{ id, type: "Existing" }],
          b.academic_year,
          me(res),
        );
      }
      await audit(
        me(res),
        "Students promoted",
        `${b.student_ids.length - failed.size} promoted, ${failed.size} repeating their year, to ${b.academic_year} · ${total / 100} INR admission fees`,
      );
      return {
        promoted: b.student_ids.length - failed.size,
        repeating: failed.size,
        total,
      };
    });
    res.json(result);
  });
  app.get("/api/accounts", async (_req, res) => {
    admin(res);
    res.json(
      await db.all(
        "SELECT id,name,email,role,student_id,active,must_change_password FROM users ORDER BY id",
      ),
    );
  });
  app.post("/api/accounts", async (req, res) => {
    admin(res);
    const b = req.body;
    ensure(
      text(b.name) &&
        text(b.email) &&
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email) &&
        ["Admin", "Manager", "Warden", "Student", "Sponsor"].includes(b.role) &&
        text(b.password, 200) &&
        b.password.length >= 12,
      "Provide name, email, role and temporary password (12+ characters).",
    );
    if (b.role === "Student" && b.student_id != null)
      ensure(
        integer(b.student_id) &&
          (await db.get("SELECT id FROM students WHERE id=?", b.student_id)),
        "Select a student to link.",
      );
    const email = b.email.toLowerCase().trim();
    let authId: string | null = null;
    ensure(
      !(await db.get("SELECT id FROM users WHERE email=?", email)),
      "This email already has an account.",
      409,
    );
    if (process.env.SUPABASE_URL) {
      const result = await supabase().auth.admin.createUser({
        email,
        password: b.password,
        email_confirm: true,
      });
      ensure(
        !result.error && result.data.user,
        "Unable to create this account in Supabase Auth.",
      );
      authId = result.data.user.id;
    }
    try {
      await db.transaction(async () => {
        await db.run(
          "INSERT INTO users (name,email,password,role,student_id,auth_id,must_change_password) VALUES (?,?,?,?,?,?,1)",
          b.name.trim(),
          email,
          authId ? "supabase" : hashPassword(b.password),
          b.role,
          b.role === "Student" ? (b.student_id ?? null) : null,
          authId,
        );
        await audit(me(res), "Account created", `${email} · ${b.role}`);
      });
    } catch (e) {
      if (authId) await supabase().auth.admin.deleteUser(authId);
      throw e;
    }
    res.status(201).json({ ok: true });
  });
  app.post("/api/accounts/:id", async (req, res) => {
    admin(res);
    const id = Number(req.params.id),
      b = req.body;
    ensure(
      id !== me(res).id,
      "Use My account for your own password; another administrator must change your access.",
    );
    await db.transaction(async () => {
      const u = await db.get("SELECT * FROM users WHERE id=?", id);
      ensure(u, "Account not found.", 404);
      if (b.password) {
        ensure(
          text(b.password, 200) && b.password.length >= 12,
          "Use at least 12 characters.",
        );
        if (u.auth_id) {
          const r = await supabase().auth.admin.updateUserById(u.auth_id, {
            password: b.password,
          });
          ensure(!r.error, "Supabase password reset failed.");
        } else
          await db.run(
            "UPDATE users SET password=? WHERE id=?",
            hashPassword(b.password),
            id,
          );
        await db.run("UPDATE users SET must_change_password=1 WHERE id=?", id);
      } else {
        ensure([0, 1].includes(b.active), "Choose an account status.");
        await db.run("UPDATE users SET active=? WHERE id=?", b.active, id);
      }
      await db.run("DELETE FROM sessions WHERE user_id=?", id);
      await audit(
        me(res),
        b.password ? "Password reset" : "Account access changed",
        `${u.email} · ${b.password ? "Temporary password issued" : b.active ? "Enabled" : "Disabled"}`,
      );
    });
    res.json({ ok: true });
  });
  app.post("/api/students/:id/documents", async (req, res) => {
    staff(res);
    const id = Number(req.params.id),
      b = req.body;
    ensure(
      await db.get("SELECT id FROM students WHERE id=?", id),
      "Student not found.",
      404,
    );
    await storeDocument(db, id, b, me(res), () =>
      audit(me(res), "Document uploaded", `Student #${id} · ${b.name}`),
    );
    res.status(201).json({ ok: true });
  });
  app.get("/api/documents/:id", async (req, res) => {
    const d = await db.get(
      "SELECT * FROM documents WHERE id=?",
      Number(req.params.id),
    );
    ensure(
      d && (me(res).role !== "Student" || d.student_id === me(res).student_id),
      "Document not found.",
      404,
    );
    const r = await supabase()
      .storage.from("student-documents")
      .createSignedUrl(d.path, 60, { download: d.name });
    ensure(!r.error && r.data, "Could not open document.");
    res.json({ url: r.data.signedUrl });
  });

  // Opening balances: every row must name a registered student's roll.
  async function validateBalances(rows: Row[]) {
    const errors: { row: number | string; error: string }[] = [],
      seen = new Set<string>();
    const students = await db.all("SELECT id,roll FROM students");
    const existing = new Set(
      (
        await db.all(
          "SELECT s.roll,d.category,d.period,d.description FROM demands d JOIN students s ON s.id=d.student_id WHERE d.description LIKE 'Opening balance · %'",
        )
      ).map((d) =>
        JSON.stringify([d.roll, d.category, d.period, d.description]),
      ),
    );
    for (const [index, r] of rows.entries()) {
      try {
        ensure(
          text(r.roll) && students.some((s) => s.roll === r.roll),
          "College roll does not match a registered student.",
        );
        ensure(
          categories.includes(r.category) &&
            validMonth(r.period) &&
            integer(r.amount) &&
            text(r.description),
          "Category, period (YYYY-MM), positive amount in paise and description are required.",
        );
        const key = JSON.stringify([
          r.roll,
          r.category,
          r.period,
          r.description,
        ]);
        ensure(!seen.has(key), "Duplicate opening balance row.");
        seen.add(key);
        ensure(
          !existing.has(
            JSON.stringify([
              r.roll,
              r.category,
              r.period,
              `Opening balance · ${r.description}`,
            ]),
          ),
          "This opening balance already exists.",
        );
      } catch (e) {
        errors.push({
          row: index + 2,
          error: e instanceof Error ? e.message : "Invalid row",
        });
      }
    }
    return errors;
  }
  // The hostel admission register (Names, Class, Gender, Disability, Address,
  // Religion & Caste, Date of Birth, Group, Phone). Every row with a name is
  // registered: a missing date of birth, unclear class, missing gender or bad
  // phone is noted as a warning, and the student appears on the admin's
  // Flagged students page until it is fixed. A student already registered
  // (same name and date of birth, or same name and class when the date is
  // missing) is not added again.
  async function reviewStudents(rows: Row[]) {
    const errors: { row: string; error: string }[] = [],
      warnings: { row: string; error: string }[] = [],
      valid: Row[] = [],
      known: Row[] = [];
    const letters = (s: string) => s.toUpperCase().replace(/[^A-Z]/g, "");
    const byDob = (name: string, dob: string) => `${letters(name)}|${dob}`;
    const byClass = (name: string, idPart: string) =>
      `${letters(name)}|class:${idPart}`;
    const registered = new Map<string, Row>();
    for (const s of await db.all(
      "SELECT s.id,s.code,s.name,s.dob,s.phone,s.gender,s.semester,(SELECT COUNT(*) FROM users u WHERE u.student_id=s.id) AS accounts FROM students s",
    )) {
      if (s.dob) registered.set(byDob(s.name, s.dob), s);
      // The class part of a Hostel ID sits between the 3 letters and the
      // date: HSTAAN1EC000000 → 1EC.
      const part = /^HST[A-Z]{3}(.*)\d{6}$/.exec(s.code)?.[1];
      if (part) registered.set(byClass(s.name, part), s);
    }
    const seen = new Set<string>();
    for (const r of rows) {
      const where = `${String(r.sheet || "Sheet").slice(0, 40)} row ${Number(r.row) || "?"}`;
      const field = (key: string, max: number) =>
        String(r[key] ?? "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, max);
      const name = field("name", 120),
        rawClass = field("class", 20),
        rawDob = field("dob", 10),
        dob = validDate(rawDob) && rawDob < today() ? rawDob : "",
        gender =
          { F: "Female", M: "Male", FEMALE: "Female", MALE: "Male" }[
            field("gender", 10).toUpperCase()
          ] || "",
        phone = field("phone", 20);
      if (!name) {
        errors.push({ row: where, error: "Name is missing." });
        continue;
      }
      // An unclear class still gives an ID part: its letters and digits.
      const cls = parseClass(rawClass) || {
        semester: 0,
        year: 1,
        department: rawClass || "Unknown",
        course: "",
        idPart:
          rawClass
            .toUpperCase()
            .replace(/[^A-Z0-9]/g, "")
            .slice(0, 6) || "XX",
      };
      const key = dob ? byDob(name, dob) : byClass(name, cls.idPart);
      if (seen.has(key)) {
        errors.push({
          row: where,
          error: dob
            ? "Same name and date of birth as an earlier row."
            : "Same name and class as an earlier row, and no date of birth.",
        });
        continue;
      }
      seen.add(key);
      const problems = [
        !dob &&
          (rawDob
            ? `date of birth “${rawDob}” is not a date`
            : "no date of birth"),
        !cls.semester && `class “${rawClass || "blank"}” is unclear`,
        !gender && "gender missing",
        !mobile(phone) &&
          (phone
            ? `${phone} is not a valid mobile number`
            : "no mobile number"),
      ].filter(Boolean);
      const student = {
        where,
        name,
        dob,
        gender,
        ...cls,
        class: rawClass,
        disability: field("disability", 40),
        address: field("address", 1000),
        religion_caste: field("religion_caste", 120),
        caste_group: field("group", 20),
        phone: mobile(phone) || phone,
      };
      const already =
        registered.get(key) ||
        (dob ? registered.get(byClass(name, cls.idPart)) : undefined);
      if (already) known.push({ ...student, existing: already });
      else {
        valid.push(student);
        if (problems.length)
          warnings.push({
            row: where,
            error: `${name}: ${problems.join(", ")}.`,
          });
      }
    }
    return { errors, warnings, valid, known };
  }
  app.post("/api/imports/preview", async (req, res) => {
    admin(res);
    const { kind, rows } = req.body;
    ensure(
      ["students", "balances"].includes(kind) &&
        Array.isArray(rows) &&
        rows.length > 0 &&
        rows.length <= 5000 &&
        rows.every((r) => r && typeof r === "object" && !Array.isArray(r)),
      "Choose a non-empty workbook with at most 5,000 rows.",
    );
    const review = kind === "students" ? await reviewStudents(rows) : null;
    const errors = review ? review.errors : await validateBalances(rows);
    const batch = await db.get(
      "INSERT INTO import_batches (actor_id,kind,rows_json,errors_json,created_at) VALUES (?,?,?,?,?) RETURNING id",
      me(res).id,
      kind,
      JSON.stringify(rows),
      JSON.stringify(errors),
      now(),
    );
    res.json({
      id: batch.id,
      count: rows.length,
      errors,
      ...(review
        ? {
            warnings: review.warnings,
            students: review.valid,
            known: review.known.map((k) => ({
              name: k.name,
              code: k.existing.code,
            })),
          }
        : { rows }),
    });
  });
  app.post("/api/imports/:id/commit", async (req, res) => {
    admin(res);
    const b = req.body;
    const result = await db.transaction(async () => {
      const batch = await db.get(
        "SELECT * FROM import_batches WHERE id=? AND actor_id=?",
        Number(req.params.id),
        me(res).id,
      );
      ensure(batch, "Import preview not found.", 404);
      ensure(!batch.committed_at, "This batch was already imported.", 409);
      const rows: Row[] = JSON.parse(batch.rows_json);
      let count = rows.length,
        created: Row[] = [],
        updated = 0;
      if (batch.kind === "students") {
        ensure(
          typeof b.academic_year === "string" &&
            /^20\d{2}-20\d{2}$/.test(b.academic_year) &&
            Number(b.academic_year.slice(5)) ===
              Number(b.academic_year.slice(0, 4)) + 1,
          "Choose the academic year, such as 2026-2027.",
        );
        const review = await reviewStudents(rows);
        // Hostel IDs are never reused: each new one is checked against every
        // student code ever issued, including the ones in this upload.
        const taken = new Set<string>(
          (await db.all("SELECT code FROM students")).map((s) => s.code),
        );
        const ids = await db.studentIds(review.valid.length);
        created = review.valid.map((v, i) => {
          const code = hostelId(v.name, v.idPart, v.dob, taken);
          taken.add(code);
          return { ...v, id: ids[i], code };
        });
        await db.insertRows(
          "students",
          [
            "id",
            "code",
            "roll",
            "name",
            "department",
            "year",
            "semester",
            "room",
            "phone",
            "admission_type",
            "joined",
            "course",
            "academic_year",
            "address",
            "gender",
            "disability",
            "religion_caste",
            "dob",
            "caste_group",
          ],
          created.map((c) => [
            c.id,
            c.code,
            c.code,
            c.name,
            c.department,
            c.year,
            c.semester,
            "",
            c.phone,
            c.year === 1 ? "Fresher" : "Existing",
            today(),
            c.course,
            b.academic_year,
            c.address,
            c.gender,
            c.disability,
            c.religion_caste,
            c.dob,
            c.caste_group,
          ]),
        );
        // A corrected sheet fills in details still missing: phones (until the
        // student sets up their account), date of birth, gender and class.
        // The Hostel ID never changes.
        for (const k of review.known) {
          const e = k.existing,
            set: Record<string, unknown> = {};
          if (!mobile(e.phone) && mobile(k.phone) && !e.accounts)
            set.phone = k.phone;
          if (!e.dob && k.dob) set.dob = k.dob;
          if (!e.gender && k.gender) set.gender = k.gender;
          if (!e.semester && k.semester)
            Object.assign(set, {
              semester: k.semester,
              year: k.year,
              department: k.department,
              course: k.course,
            });
          if (!Object.keys(set).length) continue;
          await db.run(
            `UPDATE students SET ${Object.keys(set)
              .map((c) => `${c}=?`)
              .join(",")} WHERE id=?`,
            ...Object.values(set),
            e.id,
          );
          updated++;
        }
        if (b.charge_fees === true)
          await chargeAdmission(
            created.map((c) => ({
              id: c.id,
              type: c.year === 1 ? "Fresher" : "Existing",
            })),
            b.academic_year,
            me(res),
          );
        count = created.length;
      } else {
        ensure(
          !(await validateBalances(rows)).length,
          "Fix all errors and preview the workbook again. No rows were imported.",
          409,
        );
        const students = new Map(
          (await db.all("SELECT id,roll FROM students")).map((s) => [
            s.roll,
            s.id,
          ]),
        );
        await db.insertRows(
          "demands",
          [
            "student_id",
            "category",
            "period",
            "description",
            "amount",
            "finalized_by",
            "created_at",
          ],
          rows.map((r) => [
            students.get(r.roll),
            r.category,
            r.period,
            `Opening balance · ${r.description}`,
            r.amount,
            me(res).id,
            now(),
          ]),
        );
        await applyCredit();
      }
      await db.run(
        "UPDATE import_batches SET committed_at=? WHERE id=?",
        now(),
        batch.id,
      );
      await audit(
        me(res),
        "Import committed",
        `Batch #${batch.id} · ${batch.kind} · ${count} rows`,
      );
      return {
        count,
        updated,
        students: created.map((c) => ({
          name: c.name,
          class: c.class,
          code: c.code,
          phone: c.phone,
        })),
      };
    });
    res.json(result);
  });
  app.get("/api/reports", async (req, res) => {
    staff(res);
    ensure(
      validDate(req.query.from) &&
        validDate(req.query.to) &&
        req.query.from <= req.query.to,
      "Select a valid report date range.",
    );
    const ds = await demands(),
      ps = (await payments()).filter(
        (p) =>
          p.date >= String(req.query.from) && p.date <= String(req.query.to),
      );
    const active = ps.filter((p) => !p.reversed_at),
      total = active.reduce((s, p) => s + p.amount - p.refunded_amount, 0);
    res.json({
      from: req.query.from,
      to: req.query.to,
      payments: ps,
      outstanding: ds.filter((d) => d.balance > 0),
      total,
      modes: ["Cash", "UPI", "Bank", "Card"].map((mode) => ({
        mode,
        amount: active
          .filter((p) => p.mode === mode)
          .reduce((s, p) => s + p.amount - p.refunded_amount, 0),
      })),
      categories: categories.map((category) => {
        const list = ds.filter((d) => d.category === category);
        return {
          category,
          demand: list.reduce((s, d) => s + d.amount + d.adjustment, 0),
          collected: list.reduce((s, d) => s + d.collected, 0),
          balance: list.reduce((s, d) => s + d.balance, 0),
        };
      }),
    });
  });
  app.get("/api/export/:kind", async (req, res) => {
    staff(res);
    const kind = req.params.kind;
    ensure(
      ["students", "payments", "outstanding", "audit"].includes(String(kind)),
      "Unknown export.",
    );
    const rows =
      kind === "students"
        ? await db.all("SELECT * FROM students ORDER BY name")
        : kind === "payments"
          ? await payments()
          : kind === "outstanding"
            ? (await demands()).filter((d) => d.balance > 0)
            : await db.all("SELECT * FROM audit ORDER BY id DESC");
    const book = new ExcelJS.Workbook();
    book.creator = "JSS PDA Hostel";
    const sheet = book.addWorksheet(String(kind));
    const keys = rows.length ? Object.keys(rows[0]) : ["No records"];
    sheet.columns = keys.map((key) => ({ header: key, key, width: 24 }));
    sheet.addRows(rows);
    sheet.getRow(1).font = { bold: true };
    sheet.views = [{ state: "frozen", ySplit: 1 }];
    res.set({
      "Content-Type":
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="jss-pda-${kind}.xlsx"`,
    });
    res.send(Buffer.from(await book.xlsx.writeBuffer()));
  });
  app.get("/api/backup", async (_req, res) => {
    admin(res);
    const data = await archive(db);
    await audit(
      me(res),
      "Data export downloaded",
      "JSON archive excludes passwords and sessions; document metadata only, files remain in private Storage.",
    );
    res
      .set(
        "Content-Disposition",
        `attachment; filename="jss-pda-export-${today()}.json"`,
      )
      .json(data);
  });
  app.get("/api/backups", async (_req, res) => {
    admin(res);
    const r = await supabase()
      .storage.from("finance-backups")
      .list(db.backupFolder, {
        limit: 100,
        sortBy: { column: "name", order: "desc" },
      });
    ensure(!r.error, "Could not list backups.", 503);
    res.json(r.data);
  });
  app.post("/api/backups", async (_req, res) => {
    admin(res);
    res.status(201).json(await saveBackup(db));
  });
  app.get("/api/backups/:name", async (req, res) => {
    admin(res);
    ensure(
      /^[\dTZ.\-]+\.json$/.test(String(req.params.name)),
      "Invalid backup name.",
    );
    const r = await supabase()
      .storage.from("finance-backups")
      .createSignedUrl(`${db.backupFolder}/${req.params.name}`, 60, {
        download: true,
      });
    ensure(!r.error && r.data, "Could not download backup.");
    res.json({ url: r.data.signedUrl });
  });
}
