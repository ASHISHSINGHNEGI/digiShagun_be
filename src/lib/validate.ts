import { z } from "zod";
import { badRequest } from "../errors.js";

/** Parse request input; throws a 400 with field errors the frontend can show next to inputs. */
export function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input ?? {});
  if (!r.success) {
    const fields: Record<string, string> = {};
    for (const issue of r.error.issues) {
      const key = issue.path.join(".") || "_";
      fields[key] ??= issue.message;
    }
    const first = Object.values(fields)[0] ?? "Invalid input";
    throw badRequest("validation_error", first, { fields });
  }
  return r.data;
}

/** Trimmed string; empty -> null. */
export const optText = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `Must be ${max} characters or fewer`)
    .nullish()
    .transform((v) => (v ? v : null));

export const reqText = (max: number, label = "This field") =>
  z.string().trim().min(1, `${label} is required`).max(max, `${label} must be ${max} characters or fewer`);

/** UPI VPA, e.g. riya.aryan@okhdfcbank */
export const VPA_RE = /^[A-Za-z0-9._-]{2,256}@[A-Za-z][A-Za-z0-9.-]{1,63}$/;
export const vpa = z
  .string()
  .trim()
  .regex(VPA_RE, "Enter a valid UPI ID, like name@okhdfcbank");

export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const slug = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, "Link must be at least 3 characters")
  .max(60, "Link must be 60 characters or fewer")
  .regex(SLUG_RE, "Use only letters, numbers and single dashes");

export const RESERVED_SLUGS = new Set([
  "admin", "api", "app", "dashboard", "login", "signup", "invite", "help", "support",
  "privacy", "terms", "pricing", "new", "settings", "uploads", "w", "www",
]);

export const phone = z
  .string()
  .trim()
  .transform((v) => v.replace(/[^\d+]/g, ""))
  .pipe(z.string().max(16, "Phone number is too long"))
  .nullish()
  .transform((v) => (v ? v : null));

export const email = z.string().trim().toLowerCase().email("Enter a valid email").max(200);

export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2027-02-14")
  .refine((v) => !Number.isNaN(Date.parse(v)), "Invalid date");

export const httpsUrl = z
  .string()
  .trim()
  .max(500)
  .url("Enter a full link starting with https://")
  .refine((v) => v.startsWith("https://"), "Link must start with https://");

/** Whole-rupee amount. */
export const rupees = (max: number) =>
  z.coerce
    .number({ message: "Enter an amount" })
    .int("Enter a whole rupee amount")
    .min(1, "Amount must be at least ₹1")
    .max(max, `Amount must be at most ₹${max.toLocaleString("en-IN")}`);

export const objectIdString = z.string().regex(/^[a-f0-9]{24}$/i, "Invalid id");
