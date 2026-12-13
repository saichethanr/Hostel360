// Hostel IDs: HST + three letters of the name + class + date of birth (yymmdd),
// e.g. HSTAAN1EC070508 for AANCHAL VERMA, 1 EC, born 2007-05-08. Diploma
// classes keep their year and branch ("1 EC" → 1EC); B.E. is just BE.

// "1 EC" → Diploma, year 1, branch EC. "BE" (or "2 BE") → B.E. Years may be
// Roman numerals, as in "III BE" or "I CA".
const roman: Record<string, string> = {
  I: "1",
  II: "2",
  III: "3",
  IV: "4",
  V: "5",
  VI: "6",
};
export function parseClass(raw: string) {
  const s = raw
    .toUpperCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(VI|IV|V|I{1,3}) /, (_, r: string) => `${roman[r]} `);
  const be = /^(?:([1-6]) ?)?B\.? ?E\.?$/.exec(s);
  if (be)
    return {
      year: Number(be[1] || 1),
      department: "BE",
      course: "B.E.",
      idPart: "BE",
    };
  const diploma = /^([1-6]) ?([A-Z]{1,4})$/.exec(s);
  if (!diploma) return null;
  return {
    year: Number(diploma[1]),
    department: diploma[2],
    course: diploma[2] === "PUC" ? "PUC" : "Diploma",
    idPart: `${diploma[1]}${diploma[2]}`,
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
// already issued). dob is YYYY-MM-DD.
export function hostelId(
  name: string,
  idPart: string,
  dob: string,
  taken: Set<string>,
) {
  const born = dob.slice(2, 4) + dob.slice(5, 7) + dob.slice(8, 10);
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
