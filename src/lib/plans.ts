export const PLAN_IDS = ["essentials", "premium", "platinum"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export interface PlanLimits {
  events: number;
  guests: number;
  /** Family seats including the owner (both families can share one paid plan). */
  seats: number;
  months: number;
}

export interface Plan extends PlanLimits {
  id: PlanId;
  name: string;
  /** List price in whole rupees, before GST. */
  priceInr: number;
  features: string[];
}

export const PLANS: Record<PlanId, Plan> = {
  essentials: {
    id: "essentials",
    name: "Essentials",
    priceInr: 1999,
    events: 1,
    guests: 150,
    seats: 2,
    months: 6,
    features: [
      "1 event",
      "Guest list up to 150",
      "Owner + 1 family member",
      "6 months hosting",
      "UPI QR & Shagun ledger",
      "WhatsApp sharing",
      "CSV & PDF export",
    ],
  },
  premium: {
    id: "premium",
    name: "Premium",
    priceInr: 3999,
    events: 4,
    guests: 300,
    seats: 3,
    months: 12,
    features: [
      "Up to 4 events (Mehendi, Sangeet…)",
      "Guest list up to 300",
      "Owner + 2 family members",
      "12 months hosting",
      "Gifts-by-event analytics",
      "All themes",
      "Email support",
    ],
  },
  platinum: {
    id: "platinum",
    name: "Platinum",
    priceInr: 6999,
    events: 6,
    guests: 600,
    seats: 4,
    months: 18,
    features: [
      "Up to 6 events",
      "Guest list up to 600",
      "Owner + 3 family members",
      "18 months hosting",
      "Priority setup help",
      "VIP support",
    ],
  },
};

/** While no plan is active the family can draft freely; limits are checked when a plan is bought. */
export const DRAFT_LIMITS: PlanLimits = { events: 6, guests: 600, seats: 4, months: 0 };

export const GST_RATE = 0.18;

export function isPlanId(v: unknown): v is PlanId {
  return typeof v === "string" && (PLAN_IDS as readonly string[]).includes(v);
}

/** Price in paise including GST, after any pilot discount. */
export function planPricePaise(plan: PlanId, discountPercent: number): { base: number; gst: number; total: number } {
  const baseRupees = Math.round(PLANS[plan].priceInr * (1 - discountPercent / 100));
  const base = baseRupees * 100;
  const gst = Math.round(base * GST_RATE);
  return { base, gst, total: base + gst };
}
