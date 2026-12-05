import type { FastifyBaseLogger } from "fastify";

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  send(mail: Mail): Promise<void>;
}

/** Resend when configured; otherwise logs the email (development). */
export function createMailer(opts: { apiKey?: string; from: string; log: FastifyBaseLogger }): Mailer {
  if (!opts.apiKey) {
    return {
      async send(mail) {
        opts.log.info({ to: mail.to, subject: mail.subject }, `[dev mail]\n${mail.text}`);
      },
    };
  }
  return {
    async send(mail) {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${opts.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: opts.from, to: [mail.to], subject: mail.subject, text: mail.text }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        opts.log.error({ status: res.status, body: await res.text() }, "email send failed");
        throw new Error("Email could not be sent");
      }
    },
  };
}
