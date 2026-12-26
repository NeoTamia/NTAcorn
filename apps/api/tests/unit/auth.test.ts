import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcornError } from "@neotamia/ntacorn-contracts";
import { originMatcher } from "@/auth/authenticators";
import { loadAuthSettings } from "@/auth/config";
import { createSmtpMailer, formatMessage, mailAddress } from "@/auth/mailer";
import { clientAddress, createRateLimiter, normalizeAddress, proxyMatcher } from "@/auth/rate-limit";
import { normalizeUserCode } from "@/auth/service";

// Units of lot U's authentication that need no database: settings, SMTP, rate limit, codes.

const secretFile = (value: string) => {
  const path = join(mkdtempSync(join(tmpdir(), "acorn-auth-unit-")), "secret");
  writeFileSync(path, `${value}\n`, { mode: 0o600 });
  return path;
};

describe("loadAuthSettings", () => {
  test("without anything, sign-in is off and the API is its own origin", async () => {
    const settings = await loadAuthSettings({}, { apiPort: 8080 });
    expect(settings).toMatchObject({
      secret: undefined,
      baseUrl: "http://localhost:8080",
      webUrl: "http://localhost:8080",
      adminTokenDisabled: false,
    });
    expect(settings.github ?? settings.google ?? settings.microsoft ?? settings.oidc ?? settings.smtp).toBeUndefined();
  });

  test("reads the install.sh contract: secret file, BETTER_AUTH_URL, ACORN_WEB_URL, bootstrap file", async () => {
    const settings = await loadAuthSettings(
      {
        BETTER_AUTH_SECRET_FILE: secretFile("ab".repeat(32)),
        BETTER_AUTH_URL: "https://api.acorn.example.com",
        ACORN_WEB_URL: "https://acorn.example.com",
        ACORN_BOOTSTRAP_TOKEN_FILE: "/run/secrets/bootstrap_token",
        CORS_ORIGINS: "https://acorn.example.com,https://*.preview.example.com",
      },
      { apiPort: 8080 }
    );
    expect(settings.secret).toBe("ab".repeat(32));
    expect(settings.baseUrl).toBe("https://api.acorn.example.com");
    expect(settings.webUrl).toBe("https://acorn.example.com");
    expect(settings.trustedOrigins).toEqual([
      "https://api.acorn.example.com",
      "https://acorn.example.com",
      "https://*.preview.example.com",
    ]);
    expect(settings.passkeys).toEqual({
      rpId: "acorn.example.com",
      rpName: "NTAcorn",
      origins: ["https://acorn.example.com"],
    });
    expect(settings.bootstrapTokenFile).toBe("/run/secrets/bootstrap_token");
  });

  test("a provider is on only with both halves of its client", async () => {
    const settings = await loadAuthSettings(
      {
        ACORN_AUTH_GITHUB_CLIENT_ID: "gh-id",
        ACORN_AUTH_GITHUB_CLIENT_SECRET_FILE: secretFile("gh-secret"),
        ACORN_AUTH_MICROSOFT_CLIENT_ID: "ms-id",
        ACORN_AUTH_MICROSOFT_CLIENT_SECRET_FILE: secretFile("ms-secret"),
      },
      { apiPort: 8080 }
    );
    expect(settings.github).toEqual({
      clientId: "gh-id",
      clientSecret: "gh-secret",
      webUrl: undefined,
      apiUrl: undefined,
    });
    expect(settings.microsoft).toEqual({ clientId: "ms-id", clientSecret: "ms-secret", tenantId: "common" });
    expect(settings.google).toBeUndefined();
    await expect(loadAuthSettings({ ACORN_AUTH_GOOGLE_CLIENT_ID: "half" }, { apiPort: 8080 })).rejects.toThrow(
      "must be set together"
    );
  });

  test("the OIDC issuer is kept exactly as configured, and its discovery defaults below it", async () => {
    const settings = await loadAuthSettings(
      {
        ACORN_AUTH_OIDC_ISSUER: "https://auth.neotamia.re/",
        ACORN_AUTH_OIDC_CLIENT_ID: "acorn",
        ACORN_AUTH_OIDC_CLIENT_SECRET_FILE: secretFile("oidc-secret"),
      },
      { apiPort: 8080 }
    );
    expect(settings.oidc).toMatchObject({
      id: "ntauth",
      name: "NTAuth",
      issuer: "https://auth.neotamia.re/",
      discoveryUrl: "https://auth.neotamia.re/.well-known/openid-configuration",
      scopes: ["openid", "profile", "email"],
    });
    await expect(
      loadAuthSettings({ ACORN_AUTH_OIDC_CLIENT_ID: "a", ACORN_AUTH_OIDC_CLIENT_SECRET: "b" }, { apiPort: 8080 })
    ).rejects.toThrow("ACORN_AUTH_OIDC_ISSUER is required");
    await expect(
      loadAuthSettings(
        {
          ACORN_AUTH_OIDC_ISSUER: "https://x.example",
          ACORN_AUTH_OIDC_CLIENT_ID: "a",
          ACORN_AUTH_OIDC_CLIENT_SECRET: "b",
          ACORN_AUTH_OIDC_ID: "github",
        },
        { apiPort: 8080 }
      )
    ).rejects.toThrow("ACORN_AUTH_OIDC_ID");
  });

  test("SMTP settings, the password from its file", async () => {
    const settings = await loadAuthSettings(
      {
        ACORN_SMTP_HOST: "smtp.example.com",
        ACORN_SMTP_FROM: "NTAcorn <acorn@example.com>",
        ACORN_SMTP_USER: "acorn",
        ACORN_SMTP_PASSWORD_FILE: secretFile("smtp-password"),
      },
      { apiPort: 8080 }
    );
    expect(settings.smtp).toEqual({
      host: "smtp.example.com",
      port: 587,
      security: "starttls",
      from: "NTAcorn <acorn@example.com>",
      username: "acorn",
      password: "smtp-password",
      heloName: undefined,
    });
    const mailpit = await loadAuthSettings(
      {
        ACORN_SMTP_HOST: "mailpit",
        ACORN_SMTP_PORT: "1025",
        ACORN_SMTP_SECURITY: "none",
        ACORN_SMTP_FROM: "a@b.example",
      },
      { apiPort: 8080 }
    );
    expect(mailpit.smtp).toMatchObject({ host: "mailpit", port: 1025, security: "none" });
    await expect(loadAuthSettings({ ACORN_SMTP_HOST: "smtp.example.com" }, { apiPort: 8080 })).rejects.toThrow(
      "ACORN_SMTP_FROM"
    );
  });

  test("refuses a short secret and a bad switch", async () => {
    await expect(loadAuthSettings({ BETTER_AUTH_SECRET: "short" }, { apiPort: 8080 })).rejects.toThrow("32");
    await expect(loadAuthSettings({ ACORN_TRUSTED_PROXIES: "caddy" }, { apiPort: 8080 })).rejects.toThrow(
      "ACORN_TRUSTED_PROXIES"
    );
    expect(
      (await loadAuthSettings({ ACORN_TRUSTED_PROXIES: "172.18.0.0/16, fd00::/8" }, { apiPort: 8080 })).trustedProxies
    ).toEqual(["172.18.0.0/16", "fd00::/8"]);
    await expect(loadAuthSettings({ ACORN_ADMIN_TOKEN_DISABLED: "yes" }, { apiPort: 8080 })).rejects.toThrow(
      "true or false"
    );
    expect((await loadAuthSettings({ ACORN_ADMIN_TOKEN_DISABLED: "true" }, { apiPort: 8080 })).adminTokenDisabled).toBe(
      true
    );
  });
});

/** A scripted SMTP server on a free port: records the commands and the message. */
async function fakeSmtp(options: { refuseRecipient?: boolean } = {}) {
  const commands: string[] = [];
  let data = "";
  let inData = false;
  const server = Bun.listen<{ buffer: string }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        socket.data = { buffer: "" };
        socket.write("220 fake ESMTP\r\n");
      },
      data(socket, chunk) {
        socket.data.buffer += chunk.toString();
        let index = socket.data.buffer.indexOf("\r\n");
        while (index >= 0) {
          const line = socket.data.buffer.slice(0, index);
          socket.data.buffer = socket.data.buffer.slice(index + 2);
          if (inData) {
            if (line === ".") {
              inData = false;
              socket.write("250 queued\r\n");
            } else data += `${line}\r\n`;
          } else {
            commands.push(line);
            if (line.startsWith("EHLO")) socket.write("250-fake\r\n250 AUTH PLAIN\r\n");
            else if (line.startsWith("AUTH PLAIN")) socket.write("235 ok\r\n");
            else if (line.startsWith("MAIL FROM")) socket.write("250 ok\r\n");
            else if (line.startsWith("RCPT TO"))
              socket.write(options.refuseRecipient ? "550 no such user\r\n" : "250 ok\r\n");
            else if (line === "DATA") {
              inData = true;
              socket.write("354 go\r\n");
            } else if (line === "QUIT") {
              socket.write("221 bye\r\n");
              socket.end();
            } else socket.write("500 unknown\r\n");
          }
          index = socket.data.buffer.indexOf("\r\n");
        }
      },
    },
  });
  return { port: server.port, commands, data: () => data, stop: () => server.stop(true) };
}

describe("SMTP mailer", () => {
  test("sends a base64 UTF-8 message with AUTH PLAIN, and dot-stuffs nothing it should not", async () => {
    const smtp = await fakeSmtp();
    try {
      const mailer = createSmtpMailer({
        host: "127.0.0.1",
        port: smtp.port,
        security: "none",
        from: "NTAcorn <acorn@example.com>",
        username: "acorn",
        password: "pw",
      });
      await mailer.send({ to: "ada@example.com", subject: "Invitation à NTAcorn", text: "Hello\n.\nBye" });
      expect(smtp.commands).toEqual([
        "EHLO localhost",
        `AUTH PLAIN ${Buffer.from("\0acorn\0pw").toString("base64")}`,
        "MAIL FROM:<acorn@example.com>",
        "RCPT TO:<ada@example.com>",
        "DATA",
        "QUIT",
      ]);
      const message = smtp.data();
      expect(message).toContain("To: ada@example.com");
      expect(message).toContain(`Subject: =?UTF-8?B?${Buffer.from("Invitation à NTAcorn").toString("base64")}?=`);
      const body = message.split("\r\n\r\n")[1]?.replaceAll("\r\n", "") ?? "";
      expect(Buffer.from(body, "base64").toString()).toBe("Hello\r\n.\r\nBye");
    } finally {
      smtp.stop();
    }
  });

  test("a refusal carries the reply code only", async () => {
    const smtp = await fakeSmtp({ refuseRecipient: true });
    try {
      const mailer = createSmtpMailer({ host: "127.0.0.1", port: smtp.port, security: "none", from: "a@example.com" });
      const error = await mailer.send({ to: "nobody@example.com", subject: "x", text: "x" }).catch(caught => caught);
      expect(error).toBeInstanceOf(AcornError);
      expect(error.message).toBe("The SMTP server refused the recipient (550)");
    } finally {
      smtp.stop();
    }
  });

  test("refuses header injection", async () => {
    const mailer = createSmtpMailer({ host: "127.0.0.1", port: 1, security: "none", from: "a@example.com" });
    await expect(mailer.send({ to: "a@example.com\r\nBcc: b@example.com", subject: "x", text: "x" })).rejects.toThrow(
      "line break"
    );
  });

  test("addresses and headers", () => {
    expect(mailAddress("NTAcorn <acorn@example.com>")).toBe("acorn@example.com");
    expect(mailAddress("acorn@example.com")).toBe("acorn@example.com");
    expect(formatMessage("a@example.com", { to: "b@example.com", subject: "Plain", text: "x" })).toContain(
      "Subject: Plain\r\n"
    );
  });
});

describe("rate limit", () => {
  test("counts per key within the window, then resets", () => {
    let now = 0;
    const limiter = createRateLimiter(() => now);
    const rule = { window: 60, max: 2 };
    limiter.consume("a", rule);
    limiter.consume("a", rule);
    expect(() => limiter.consume("a", rule)).toThrow("Too many attempts");
    limiter.consume("b", rule);
    now = 60_000;
    limiter.consume("a", rule);
  });

  test("X-Forwarded-For is believed from a trusted proxy only, read from the right", () => {
    const caddy = proxyMatcher(["172.18.0.0/16", "fd00::/8"]);
    const request = new Request("http://localhost/", { headers: { "x-forwarded-for": "198.51.100.7, 203.0.113.5" } });
    // The socket is acorn-caddy: the last hop it appended is the client.
    expect(clientAddress(request, "::ffff:172.18.0.3", caddy)).toBe("203.0.113.5");
    // Any other peer writes what it wants: its own address counts.
    expect(clientAddress(request, "203.0.113.66", caddy)).toBe("203.0.113.66");
    expect(clientAddress(request, "203.0.113.66")).toBe("203.0.113.66");
    // Trusted hops are skipped.
    const chain = new Request("http://localhost/", { headers: { "x-forwarded-for": "198.51.100.7, 172.18.0.9" } });
    expect(clientAddress(chain, "172.18.0.3", caddy)).toBe("198.51.100.7");
    expect(clientAddress(chain, "fd12::1", caddy)).toBe("198.51.100.7");
    // No socket: built in the process (app.handle).
    expect(clientAddress(request)).toBe("198.51.100.7");
    expect(clientAddress(new Request("http://localhost/"))).toBe("unknown");
  });

  test("trusted proxies are addresses or CIDR ranges", () => {
    const trusted = proxyMatcher(["10.0.0.0/8", "192.168.1.10", "2001:db8::/32"]);
    expect(trusted("10.1.2.3")).toBe(true);
    expect(trusted("11.0.0.1")).toBe(false);
    expect(trusted("192.168.1.10")).toBe(true);
    expect(trusted("192.168.1.11")).toBe(false);
    expect(trusted("2001:db8:1::5")).toBe(true);
    expect(trusted("2001:db9::5")).toBe(false);
    expect(() => proxyMatcher(["10.0.0.0/33"])).toThrow("ACORN_TRUSTED_PROXIES");
    expect(() => proxyMatcher(["caddy"])).toThrow("ACORN_TRUSTED_PROXIES");
    expect(normalizeAddress("::ffff:10.0.0.1")).toBe("10.0.0.1");
    expect(normalizeAddress("not an address")).toBeUndefined();
  });
});

describe("codes and origins", () => {
  test("user codes are matched whatever the case and dash", () => {
    expect(normalizeUserCode("bcdf-ghjk")).toBe("BCDF-GHJK");
    expect(normalizeUserCode("BCDFGHJK")).toBe("BCDF-GHJK");
  });

  test("trusted origins accept exact entries and subdomain wildcards", () => {
    const trusted = originMatcher(["https://acorn.example.com", "https://*.ntacorn.localhost"]);
    expect(trusted("https://acorn.example.com")).toBe(true);
    expect(trusted("https://web.ntacorn.localhost")).toBe(true);
    expect(trusted("https://web.lot-u.ntacorn.localhost")).toBe(true);
    expect(trusted("https://ntacorn.localhost.evil.example")).toBe(false);
    expect(trusted("http://web.ntacorn.localhost")).toBe(false);
    expect(trusted("https://acorn.example.com.evil.example")).toBe(false);
  });
});
