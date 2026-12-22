import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { ObjectId, type PlanOrderDoc } from "../db.js";
import { AppError, badRequest } from "../errors.js";
import { PLANS, PLAN_IDS, planPricePaise, type PlanId } from "../lib/plans.js";
import { planOrderJson } from "../lib/serialize.js";
import { parse } from "../lib/validate.js";
import { requireMember } from "../services/access.js";
import { activatePlanOrder } from "../services/plans.js";
import { createRazorpayOrder, verifyPaymentSignature } from "../services/razorpay.js";
import { me } from "../types.js";

type IdParams = { id: string };
const RANK: Record<PlanId, number> = { essentials: 1, premium: 2, platinum: 3 };

const planRoutes: FastifyPluginAsync = async (app) => {
  const { c } = app.db;
  const cfg = app.config;
  const razorpay = cfg.RAZORPAY_KEY_ID && cfg.RAZORPAY_KEY_SECRET
    ? { keyId: cfg.RAZORPAY_KEY_ID, keySecret: cfg.RAZORPAY_KEY_SECRET }
    : null;

  // Public price list
  app.get("/plans", async () => ({
    plans: PLAN_IDS.map((id) => {
      const p = PLANS[id];
      const price = planPricePaise(id, cfg.PILOT_DISCOUNT_PERCENT);
      return { ...p, pricePaise: price.base, gstPaise: price.gst, totalPaise: price.total, listPriceInr: p.priceInr };
    }),
    discountPercent: cfg.PILOT_DISCOUNT_PERCENT,
    checkout: razorpay ? "razorpay" : cfg.PILOT_FREE_ACTIVATION ? "pilot" : "unavailable",
  }));

  app.register(async (authed) => {
    authed.addHook("preHandler", app.authenticate);

    authed.get<{ Params: IdParams }>("/weddings/:id/plan/orders", async (req) => {
      const { wedding } = await requireMember(app.db, req.params.id, me(req));
      const orders = await c.planOrders.find({ weddingId: wedding._id }).sort({ createdAt: -1 }).limit(50).toArray();
      return { orders: orders.map(planOrderJson) };
    });

    // Any family member may buy — the plan belongs to the wedding, not the person.
    authed.post<{ Params: IdParams }>(
      "/weddings/:id/plan/checkout",
      { config: { rateLimit: { max: 10, timeWindow: "10 minutes" } } },
      async (req) => {
        const { wedding } = await requireMember(app.db, req.params.id, me(req));
        const { plan } = parse(z.object({ plan: z.enum(PLAN_IDS) }), req.body);
        const active = wedding.planStatus === "active" && wedding.plan;
        if (active && RANK[plan] < RANK[wedding.plan!]) {
          throw badRequest("downgrade", `You're already on ${PLANS[wedding.plan!].name}. Plans can be upgraded, not downgraded.`);
        }
        const [events, guests, seats] = await Promise.all([
          c.events.countDocuments({ weddingId: wedding._id }),
          c.guests.countDocuments({ weddingId: wedding._id }),
          c.members.countDocuments({ weddingId: wedding._id }),
        ]);
        const lim = PLANS[plan];
        if (events > lim.events || guests > lim.guests || seats > lim.seats) {
          throw badRequest(
            "over_limit",
            `${lim.name} allows ${lim.events} event(s), ${lim.guests} guests and ${lim.seats} family seats — you have ${events}, ${guests} and ${seats}. Pick a bigger plan or remove some first.`,
          );
        }

        const price = planPricePaise(plan, cfg.PILOT_DISCOUNT_PERCENT);
        const now = new Date();
        const order: PlanOrderDoc = {
          _id: new ObjectId(),
          weddingId: wedding._id,
          plan,
          amountPaise: price.total,
          currency: "INR",
          provider: razorpay ? "razorpay" : "pilot",
          providerOrderId: null,
          providerPaymentId: null,
          status: "created",
          createdBy: me(req)._id,
          createdAt: now,
          updatedAt: now,
        };

        if (!razorpay) {
          if (!cfg.PILOT_FREE_ACTIVATION) {
            throw new AppError(503, "checkout_unavailable", "Online payment isn't set up yet. Please contact us to activate your plan.");
          }
          await c.planOrders.insertOne({ ...order, amountPaise: 0 });
          await activatePlanOrder(app.db, order._id, null, me(req)._id);
          return { mode: "pilot", activated: true };
        }

        const rz = await createRazorpayOrder(razorpay, {
          amountPaise: price.total,
          receipt: order._id.toHexString(),
          notes: { wedding_id: wedding._id.toHexString(), plan, plan_order_id: order._id.toHexString() },
        }).catch((err) => {
          req.log.error({ err }, "razorpay order failed");
          throw new AppError(502, "payment_provider_error", "Couldn't start the payment. Please try again in a moment.");
        });
        order.providerOrderId = rz.id;
        await c.planOrders.insertOne(order);
        return {
          mode: "razorpay",
          keyId: razorpay.keyId,
          razorpayOrderId: rz.id,
          amountPaise: price.total,
          currency: "INR",
          planName: PLANS[plan].name,
          prefill: { name: me(req).fullName, email: me(req).email },
        };
      },
    );

    // Called by the browser after Razorpay Checkout succeeds. The webhook does the same thing as a backstop.
    authed.post<{ Params: IdParams }>("/weddings/:id/plan/verify", async (req) => {
      const { wedding } = await requireMember(app.db, req.params.id, me(req));
      if (!razorpay) throw badRequest("checkout_unavailable", "Online payment isn't configured");
      const body = parse(
        z.object({
          razorpay_order_id: z.string().min(1).max(100),
          razorpay_payment_id: z.string().min(1).max(100),
          razorpay_signature: z.string().min(1).max(200),
        }),
        req.body,
      );
      if (!verifyPaymentSignature(razorpay.keySecret, body.razorpay_order_id, body.razorpay_payment_id, body.razorpay_signature)) {
        throw badRequest("bad_signature", "We couldn't confirm this payment. If money was deducted, it will be confirmed automatically shortly.");
      }
      const order = await c.planOrders.findOne({ providerOrderId: body.razorpay_order_id, weddingId: wedding._id });
      if (!order) throw badRequest("order_not_found", "Payment order not found");
      await activatePlanOrder(app.db, order._id, body.razorpay_payment_id, me(req)._id);
      return { activated: true };
    });
  });
};

export default planRoutes;
