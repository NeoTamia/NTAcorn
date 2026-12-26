import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { AcornError } from "@neotamia/ntacorn-contracts";
import type { SmtpSettings } from "./config";

// Outgoing mail of the invitations (spec M4 4.3): a minimal SMTP client (RFC 5321) with STARTTLS
// (RFC 3207), implicit TLS and AUTH PLAIN (RFC 4954). No dependency is approved for mail, and NTAcorn
// only sends short text messages. Errors carry the SMTP reply code only, never the server's text,
// which may echo addresses.

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

const TIMEOUT_MS = 15_000;

/** The address of `Name <address>` or of a bare address. */
export function mailAddress(value: string): string {
  const match = /<([^<>\s]+@[^<>\s]+)>\s*$/.exec(value);
  return (match?.[1] ?? value).trim();
}

/** RFC 2047 encoded word for a non-ASCII header value. */
function encodeHeader(value: string): string {
  // oxlint-disable-next-line no-control-regex -- printable ASCII is sent as is
  return /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value).toString("base64")}?=`;
}

/** The message as sent after DATA: headers, a base64 UTF-8 body, lines of 76 characters. */
export function formatMessage(from: string, message: MailMessage, now = new Date()): string {
  const domain = mailAddress(from).split("@")[1] ?? "localhost";
  const body = Buffer.from(message.text.replaceAll(/\r?\n/g, "\r\n"))
    .toString("base64")
    .replaceAll(/(.{76})/g, "$1\r\n");
  return [
    `From: ${from}`,
    `To: ${message.to}`,
    `Subject: ${encodeHeader(message.subject)}`,
    `Date: ${now.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    body,
  ].join("\r\n");
}

/** Replies of an SMTP server, one complete (possibly multiline) reply at a time. */
class ReplyReader {
  private buffer = "";
  private waiting: ((reply: { code: number; lines: string[] }) => void) | undefined;
  private failure: Error | undefined;
  private failed: ((error: Error) => void) | undefined;
  private replies: { code: number; lines: string[] }[] = [];
  private lines: string[] = [];

  attach(socket: Socket | TLSSocket): void {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.push(chunk));
    socket.on("error", () => this.fail(new AcornError("INTERNAL_ERROR", "The SMTP connection failed")));
    socket.on("close", () => this.fail(new AcornError("INTERNAL_ERROR", "The SMTP server closed the connection")));
  }

  detach(socket: Socket | TLSSocket): void {
    socket.removeAllListeners("data");
    socket.removeAllListeners("error");
    socket.removeAllListeners("close");
  }

  private push(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\r\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 2);
      this.lines.push(line.slice(4));
      // `250-...` continues a reply, `250 ...` ends it.
      if (line[3] !== "-") {
        this.replies.push({ code: Number(line.slice(0, 3)), lines: this.lines });
        this.lines = [];
      }
      index = this.buffer.indexOf("\r\n");
    }
    this.deliver();
  }

  private deliver(): void {
    const reply = this.replies[0];
    if (reply && this.waiting) {
      this.replies.shift();
      const resolve = this.waiting;
      this.waiting = undefined;
      this.failed = undefined;
      resolve(reply);
    }
  }

  private fail(error: Error): void {
    this.failure ??= error;
    const reject = this.failed;
    this.waiting = undefined;
    this.failed = undefined;
    reject?.(error);
  }

  next(): Promise<{ code: number; lines: string[] }> {
    return new Promise((resolve, reject) => {
      if (this.failure && this.replies.length === 0) {
        reject(this.failure);
        return;
      }
      this.waiting = resolve;
      this.failed = reject;
      this.deliver();
    });
  }
}

function opened(socket: Socket | TLSSocket, event: "connect" | "secureConnect"): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once(event, () => resolve());
    socket.once("error", () => reject(new AcornError("INTERNAL_ERROR", "Cannot reach the SMTP server")));
  });
}

/** An SMTP mailer for the settings. Each message opens its own connection. */
export function createSmtpMailer(settings: SmtpSettings): Mailer {
  return {
    async send(message) {
      if (/[\r\n]/.test(message.to) || /[\r\n]/.test(message.subject))
        throw new AcornError("VALIDATION_ERROR", "A mail header holds a line break");
      let socket: Socket | TLSSocket =
        settings.security === "tls"
          ? connectTls({ host: settings.host, port: settings.port, servername: settings.host })
          : connectTcp({ host: settings.host, port: settings.port });
      socket.setTimeout(TIMEOUT_MS, () => socket.destroy());
      await opened(socket, settings.security === "tls" ? "secureConnect" : "connect");
      let reader = new ReplyReader();
      reader.attach(socket);
      const expect = async (codes: number[], step: string) => {
        const reply = await reader.next();
        if (!codes.includes(reply.code))
          throw new AcornError("INTERNAL_ERROR", `The SMTP server refused ${step} (${reply.code})`);
        return reply;
      };
      const command = async (line: string, codes: number[], step: string) => {
        socket.write(`${line}\r\n`);
        return expect(codes, step);
      };
      try {
        await expect([220], "the connection");
        const helo = settings.heloName ?? "localhost";
        let ehlo = await command(`EHLO ${helo}`, [250], "EHLO");
        if (settings.security === "starttls") {
          if (!ehlo.lines.some(line => /^STARTTLS\b/i.test(line)))
            throw new AcornError("INTERNAL_ERROR", "The SMTP server does not offer STARTTLS");
          await command("STARTTLS", [220], "STARTTLS");
          reader.detach(socket);
          const plain = socket;
          socket = connectTls({ socket: plain, servername: settings.host });
          await opened(socket, "secureConnect");
          reader = new ReplyReader();
          reader.attach(socket);
          ehlo = await command(`EHLO ${helo}`, [250], "EHLO");
        }
        if (settings.username) {
          const credentials = Buffer.from(`\0${settings.username}\0${settings.password ?? ""}`).toString("base64");
          await command(`AUTH PLAIN ${credentials}`, [235], "the credentials");
        }
        await command(`MAIL FROM:<${mailAddress(settings.from)}>`, [250], "the sender");
        await command(`RCPT TO:<${mailAddress(message.to)}>`, [250, 251], "the recipient");
        await command("DATA", [354], "DATA");
        // Dot-stuffing (RFC 5321 4.5.2): a line starting with a dot gets a second one.
        const data = formatMessage(settings.from, message).replaceAll(/^\./gm, "..");
        await command(`${data}\r\n.`, [250], "the message");
        await command("QUIT", [221], "QUIT").catch(() => undefined);
      } finally {
        reader.detach(socket);
        socket.destroy();
      }
    },
  };
}

/** Without SMTP the invitation link is only returned to the inviter (CreateInvitationResult.acceptUrl). */
export const noMailer: Mailer = {
  async send() {
    throw new AcornError("UNSUPPORTED", "No SMTP server is configured (ACORN_SMTP_HOST)");
  },
};
