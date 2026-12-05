import type { FastifyPluginAsync } from "fastify";
import { verifyWebhookSignature } from "../services/razorpay.js";
import { activatePlanOrder } from "../services/plans.js";

interface RazorpayWebhook {
  event: string;
  payload?: {
    payment?: { entity?: { id?: string; order_id?: string; status?: string } };
    order?: { entity?: { id?: string } };
  };
}

/**
 * Razorpay webhooks (plan purchases). Signature is checked over the raw body,
 * and each event id is processed once.
 */
const webhookRoutes: FastifyPluginAsync = async (app) => {
  // Keep the raw bytes for HMAC verification in this scope only.
  app.addContentTypeParser("application/json", { parseAs: "buffer", bodyLimit: 1024 * 1024 }, (_req, body, done) => {
    done(null, body);
  });

  app.post("/razorpay", async (req, reply) => {
    const secret = app.config.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) return reply.code(404).send({ error: "not_configured" });

    const raw = req.body as Buffer;
    const signature = String(req.headers["x-razorpay-signature"] ?? "");
    if (!signature || !verifyWebhookSignature(secret, raw, signature)) {
      req.log.warn("razorpay webhook: bad signature");
      return reply.code(400).send({ error: "bad_signature" });
    }

    let evt: RazorpayWebhook;
    try {
      evt = JSON.parse(raw.toString("utf8")) as RazorpayWebhook;
    } catch {
      return reply.code(400).send({ error: "bad_json" });
    }

    const eventId = String(req.headers["x-razorpay-event-id"] ?? "");
    if (eventId) {
      try {
        await app.db.c.webhookEvents.insertOne({ _id: `razorpay:${eventId}`, provider: "razorpay", receivedAt: new Date() });
      } catch (e) {
        if ((e as { code?: number }).code === 11000) return { ok: true, duplicate: true };
        throw e;
      }
    }

    if (evt.event === "payment.captured" || evt.event === "order.paid") {
      const payment = evt.payload?.payment?.entity;
      const orderId = payment?.order_id ?? evt.payload?.order?.entity?.id;
      if (orderId) {
        const order = await app.db.c.planOrders.findOne({ providerOrderId: orderId });
        if (order) await activatePlanOrder(app.db, order._id, payment?.id ?? null, null);
      }
    } else if (evt.event === "payment.failed") {
      const orderId = evt.payload?.payment?.entity?.order_id;
      if (orderId) {
        await app.db.c.planOrders.updateOne(
          { providerOrderId: orderId, status: "created" },
          { $set: { status: "failed", updatedAt: new Date() } },
        );
      }
    }
    return { ok: true };
  });
};

export default webhookRoutes;
