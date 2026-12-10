import nodemailer from "nodemailer";
import {
  MailDeliveryError,
  type MailTransport,
  type OutgoingMail,
} from "@/api/lib/mail/types";

export interface SmtpTransportOptions {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  password?: string;
}

// NOTE: retryable only when the message provably never reached the server, because a retry of
// one that did is a duplicate in the recipient's mailbox. nodemailer reports every failure with
// `command: "CONN"`, so the stage cannot be read from it; what can be read is how the connection
// failed. Never delivered: the name did not resolve, the connect itself failed (`syscall:
// "connect"`: refused, unreachable), the connection or the greeting timed out, or the server
// answered with a 4xx, a temporary refusal by definition (RFC 5321). Anything else, a connection
// that closed or went silent mid-session, may have come after the server accepted `DATA` (measured:
// a close after the message is the same `ECONNECTION` as a close after `MAIL FROM`), so it is not
// retryable. Neither are EAUTH and a 5xx: retrying a wrong password or a rejected recipient
// changes nothing.
const BEFORE_SESSION_TIMEOUTS = new Set([
  "CONNECT_TIMEOUT",
  "GREETING_TIMEOUT",
]);

function isNeverDelivered(error: unknown): boolean {
  const { code, syscall, timeoutType, responseCode } = error as {
    code?: string;
    syscall?: string;
    timeoutType?: string;
    responseCode?: number;
  };
  if (responseCode !== undefined) {
    return responseCode >= 400 && responseCode < 500;
  }
  if (code === "EDNS") return true;
  if (code === "ESOCKET" && syscall === "connect") return true;
  if (code === "ETIMEDOUT") {
    return (
      timeoutType !== undefined && BEFORE_SESSION_TIMEOUTS.has(timeoutType)
    );
  }
  return false;
}

// NOTE: SMTP is the convenience path (Mailpit in dev, a provider that only
// speaks SMTP, an existing relay). It has no idempotency key, so nothing here
// retries: a timeout after DATA may well have delivered, and a blind retry is a
// duplicate in the recipient's mailbox. Connection-level failures before the
// server accepted anything are reported as retryable for a caller with its
// own queue, and only those: see `isNeverDelivered`.
export function createSmtpTransport(
  options: SmtpTransportOptions,
): MailTransport {
  const transporter = nodemailer.createTransport({
    host: options.host,
    port: options.port,
    secure: options.secure,
    ...(options.user
      ? { auth: { user: options.user, pass: options.password ?? "" } }
      : {}),
    // NOTE: nodemailer's defaults are 2 minutes for the connection and 10 for
    // the socket, long enough to pin a request worker on an unreachable host.
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  });

  return {
    provider: "smtp",
    async send(message: OutgoingMail) {
      try {
        const info = await transporter.sendMail({
          from: message.from,
          to: message.to,
          subject: message.subject,
          html: message.html,
          text: message.text,
          ...(message.replyTo ? { replyTo: message.replyTo } : {}),
        });
        return { id: info.messageId ?? null };
      } catch (error) {
        const responseCode = (error as { responseCode?: number }).responseCode;
        const code = (error as { code?: string }).code;
        throw new MailDeliveryError(
          `SMTP send failed${code ? ` (${code})` : ""}: ${error instanceof Error ? error.message : String(error)}`,
          "smtp",
          isNeverDelivered(error),
          responseCode,
        );
      }
    },
  };
}
