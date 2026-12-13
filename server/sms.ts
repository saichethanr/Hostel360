import { createHash, randomBytes, randomInt } from "node:crypto";
import { ensure } from "./http.js";

// One-time SMS codes through Message Central VerifyNow, which sends them with
// its own approved templates (no DLT registration needed in India) and checks
// them. Without credentials, such as on a local preview, the app makes the
// code itself and logs it instead.
const api = "https://cpaas.messagecentral.com";
const local = (salt: string, code: string) =>
  createHash("sha256").update(`${salt}:${code}`).digest("hex");

async function token() {
  const id = process.env.MESSAGECENTRAL_CUSTOMER_ID!,
    password = process.env.MESSAGECENTRAL_PASSWORD!;
  const r = await fetch(
    `${api}/auth/v1/authentication/token?customerId=${encodeURIComponent(id)}&key=${encodeURIComponent(Buffer.from(password).toString("base64"))}&scope=NEW&country=91`,
    { headers: { accept: "*/*" } },
  ).catch(() => null);
  const result = await r?.json().catch(() => null);
  if (!result?.token) console.error("Message Central token failed", result);
  ensure(result?.token, "Could not send the SMS. Try again in a minute.", 503);
  return result.token as string;
}

// Sends a 6-digit code to a 10-digit Indian mobile number. Returns the
// reference needed to check it.
export async function sendCode(phone: string) {
  if (!process.env.MESSAGECENTRAL_CUSTOMER_ID) {
    ensure(
      !process.env.VERCEL,
      "SMS is not set up yet. Ask the hostel office for help.",
      503,
    );
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const salt = randomBytes(8).toString("hex");
    console.log(`SMS not configured; code for ${phone}: ${code}`);
    return `local:${salt}:${local(salt, code)}`;
  }
  const r = await fetch(
    `${api}/verification/v3/send?countryCode=91&flowType=SMS&otpLength=6&mobileNumber=${phone}`,
    { method: "POST", headers: { authToken: await token() } },
  ).catch(() => null);
  const result = await r?.json().catch(() => null);
  const id = result?.data?.verificationId;
  if (!id) console.error("Message Central send failed", result);
  ensure(id, "Could not send the SMS. Try again in a minute.", 503);
  return `mc:${id}`;
}

// True when `code` is the one sent with this reference.
export async function checkCode(reference: string, code: string) {
  if (!/^\d{6}$/.test(code)) return false;
  const [kind, a, b] = reference.split(":");
  if (kind === "local") return local(a, code) === b;
  const r = await fetch(
    `${api}/verification/v3/validateOtp?verificationId=${encodeURIComponent(a)}&code=${code}`,
    { headers: { authToken: await token() } },
  ).catch(() => null);
  const result = await r?.json().catch(() => null);
  return result?.data?.verificationStatus === "VERIFICATION_COMPLETED";
}
