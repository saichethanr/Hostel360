// Hostel IDs: HST + three letters of the name + class + date of birth (yymmdd),
// e.g. HSTAAN1EC070508 for AANCHAL VERMA, 1 EC, born 2007-05-08. Diploma
// classes keep their semester and branch ("1 EC" → 1EC); B.E. is just BE.

// Class is a number + department: "2 EC" → Diploma, Year 2, branch EC. The
// admission register numbers classes by year (1–3); the mess registers use
// Roman semesters ("III EC" is Semester 3, Year 2). A register year is in its
// odd (first) semester when uploaded. "BE" (or "2 BE") → B.E.
const roman: Record<string, number> = {
  I: 1,
  II: 2,
  III: 3,
  IV: 4,
  V: 5,
  VI: 6,
};
export function parseClass(raw: string) {
  let s = raw.toUpperCase().replace(/\s+/g, " ").trim();
  let semester = 0;
  const r = /^(VI|IV|V|I{1,3}) ?/.exec(s);
  if (r && /^(VI|IV|V|I{1,3})( |$)/.test(s)) {
    semester = roman[r[1]];
    s = `${Math.ceil(semester / 2)} ${s.slice(r[0].length)}`.trim();
  }
  const be = /^(?:([1-6]) ?)?B\.? ?E\.?$/.exec(s);
  const diploma = be ? null : /^([1-6]) ?([A-Z]{1,4})$/.exec(s);
  if (!be && !diploma) return null;
  const year = Number((be ? be[1] : diploma![1]) || 1);
  return {
    semester: semester || year * 2 - 1,
    year,
    department: be ? "BE" : diploma![2],
    course: be ? "B.E." : diploma![2] === "PUC" ? "PUC" : "Diploma",
    idPart: be ? "BE" : `${semester || year}${diploma![2]}`,
  };
}

// Three-letter choices for a name, best first: the first three letters, then
// other letters of the name in order, then any letters at all.
function* letterChoices(name: string) {
  const letters = name
    .toUpperCase()
    .replace(/[^A-Z]/g, "")
    .padEnd(3, "X");
  const seen = new Set<string>();
  for (let i = 0; i < letters.length; i++)
    for (let j = i + 1; j < letters.length; j++)
      for (let k = j + 1; k < letters.length; k++) {
        const choice = letters[i] + letters[j] + letters[k];
        if (!seen.has(choice)) {
          seen.add(choice);
          yield choice;
        }
      }
  const A = 65;
  for (let i = 0; i < 26 ** 3; i++) {
    const choice = String.fromCharCode(
      A + Math.floor(i / 676),
      A + (Math.floor(i / 26) % 26),
      A + (i % 26),
    );
    if (!seen.has(choice)) yield choice;
  }
}

// The first Hostel ID for this student that is not in `taken` (every code
// already issued). dob is YYYY-MM-DD, or "" when unknown, which gives 000000.
export function hostelId(
  name: string,
  idPart: string,
  dob: string,
  taken: Set<string>,
) {
  const born = dob
    ? dob.slice(2, 4) + dob.slice(5, 7) + dob.slice(8, 10)
    : "000000";
  for (const letters of letterChoices(name)) {
    const id = `HST${letters}${idPart}${born}`;
    if (!taken.has(id)) return id;
  }
  throw new Error("No free Hostel ID.");
}

// Indian mobile number as 10 digits, or "" when it is not one.
export function mobile(raw: string) {
  const digits = String(raw || "").replace(/\D/g, "");
  const ten =
    digits.length === 12 && digits.startsWith("91")
      ? digits.slice(2)
      : digits.length === 11 && digits.startsWith("0")
        ? digits.slice(1)
        : digits;
  return /^[6-9]\d{9}$/.test(ten) ? ten : "";
}

// What is wrong with a student from the admission register, by field. The
// admin's Flagged students page lists these, and only these fields can be
// corrected there; everything else stays as registered.
export type FlagField = "dob" | "class" | "gender" | "phone";
export function studentFlags(s: {
  code: string;
  dob: string;
  semester: number;
  department: string;
  gender: string;
  phone: string;
  exited?: string | null;
}) {
  const flags: Partial<Record<FlagField, string>> = {};
  if (!s.code.startsWith("HST") || s.exited) return flags;
  if (!s.dob) flags.dob = "No date of birth";
  if (!s.semester) flags.class = `Class “${s.department}” is unclear`;
  if (!s.gender) flags.gender = "No gender";
  if (!mobile(s.phone))
    flags.phone = s.phone
      ? `${s.phone} is not a valid mobile number`
      : "No mobile number";
  return flags;
}
