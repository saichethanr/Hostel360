// Hostel IDs: HST + three letters of the name + class + date of birth (yymmdd),
// e.g. HSTAAN1EC070508 for AANCHAL VERMA, 1 EC, born 2007-05-08. Diploma
// classes keep their semester and branch ("1 EC" → 1EC); B.E. is just BE.

// Student types. Each has its own admission fees and years: Diploma 1–3,
// B.E. 2–4 (students join in the second year), PUC 1–2. The mess bill is the
// same for everyone.
export const courses = [
  { name: "Diploma", key: "diploma", min: 1, max: 3 },
  { name: "B.E.", key: "be", min: 2, max: 4 },
  { name: "PUC", key: "puc", min: 1, max: 2 },
] as const;
export type CourseName = (typeof courses)[number]["name"];
export const courseOf = (name: string) =>
  courses.find((c) => c.name === name) || courses[0];

// Class is year + department, as written in the hostel registers: "2 EC" or
// "II EC" is Diploma Year 2, branch EC; "BE" or "II BE" is B.E. (Year 2 when
// not written); "PUC" or "I PUC" is PUC. A leading R (repeating) is ignored.
// Old mess registers wrote Diploma semesters, so a number above 3 for Diploma
// is a semester ("V CS" is Year 3). Students are in the year's first
// (odd) semester.
const roman: Record<string, number> = {
  I: 1,
  II: 2,
  III: 3,
  IV: 4,
  V: 5,
  VI: 6,
};
export function parseClass(raw: string) {
  const s = raw
    .toUpperCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^R\s*(?=[IV\d])/, "");
  const m =
    /^(?:(VI|IV|V|I{1,3}|[1-6])(?: |(?=[A-Z])))?\s*(B\.? ?E\.?|PUC|[A-Z]{2,4})$/.exec(
      s,
    );
  if (!m) return null;
  const n = m[1] ? (roman[m[1]] ?? Number(m[1])) : 0;
  const dept = m[2].replace(/[. ]/g, "");
  const course = courseOf(
    dept === "BE" ? "B.E." : dept === "PUC" ? "PUC" : "Diploma",
  );
  if (course.name === "Diploma" && !n) return null;
  const year = !n
    ? course.min
    : course.name === "Diploma" && n > 3
      ? Math.ceil(n / 2)
      : n;
  if (year < course.min || year > course.max) return null;
  return {
    semester: year * 2 - 1,
    year,
    department: dept,
    course: course.name,
    idPart: course.name === "Diploma" ? `${year}${dept}` : dept,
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
