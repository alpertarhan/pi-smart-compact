import { describe, expect, it } from "bun:test";
import { SecretScrubber } from "../../shared/src/domain/scrub.ts";
import { createServices } from "../src/infra/services.ts";
import { trackedComplete } from "../src/utils/cache.ts";

describe("SecretScrubber", () => {
  it("redacts high-confidence credentials and is idempotent", () => {
    const awsKey = String.fromCharCode(65, 75, 73, 65) + "ABCDEFGHIJKLMNOP";
    const apiToken = "abcdefghijklmnop" + "qrstuvwxyz123456";
    const source = [
      "AWS=" + awsKey,
      "token=" + apiToken,
      "Authorization: Bearer " + apiToken,
      "jwt eyJabcdefghijk.abcdefghijklmnop.abcdefghijklmnop",
    ].join("\n");
    const scrubber = new SecretScrubber(true, false);
    const once = scrubber.scrubText(source).value;
    const twice = scrubber.scrubText(once).value;
    expect(once).not.toContain(awsKey);
    expect(once).not.toContain(apiToken);
    expect(twice).toBe(once);
  });

  it("redacts a complete and a truncated private key", () => {
    const begin = "-----BEGIN " + "RSA PRIVATE KEY-----";
    const end = "-----END " + "RSA PRIVATE KEY-----";
    const body = "MIIEowIBAAKCAQEAsyntheticBodyLineOne\nsyntheticBodyLineTwoAbCdEf";
    const scrubber = new SecretScrubber(true, false);
    const complete = scrubber.scrubText("before\n" + begin + "\n" + body + "\n" + end + "\nafter").value;
    expect(complete).not.toContain("syntheticBody");
    expect(complete).toContain("after");
    const truncated = scrubber.scrubText("before\n" + begin + "\n" + body).value;
    expect(truncated).not.toContain("syntheticBody");
    expect(truncated).toContain("before");
    const cut = scrubber.scrubText(begin + "\n" + body + "\n[output truncated]\nconst next = 1;").value;
    expect(cut).not.toContain("syntheticBody");
    expect(cut).toContain("const next = 1;");
  });

  it("redacts a truncated key that carries header lines", () => {
    const scrubber = new SecretScrubber(true, false);
    const body = "b3BlbnNzaC1rZXktdjEAAAAAsyntheticBodyLine\nsyntheticSecondLineAbCdEf";
    for (const [begin, header] of [
      ["OPENSSH", "Comment: bob@example.com"],
      ["RSA", "Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF"],
    ]) {
      const text = "-----BEGIN " + begin + " PRIVATE KEY-----\n" + header + "\n\n" + body + "\n[output truncated]\nconst next = 1;";
      const out = scrubber.scrubText(text).value;
      expect(out).not.toContain("syntheticBody");
      expect(out).not.toContain("syntheticSecond");
      expect(out).toContain("const next = 1;");
    }
    const bare = scrubber.scrubText("-----BEGIN " + "RSA PRIVATE KEY-----\n[output truncated]\nconst next = 1;").value;
    expect(bare).toContain("const next = 1;");
  });

  it("does not redact benign short lookalikes", () => {
    const result = new SecretScrubber(true, false).scrubText(
      "sk-example and token=userToken and version 7.20.0",
    ).value;
    expect(result).toBe("sk-example and token=userToken and version 7.20.0");
  });

  it("redacts common provider secrets and credential-bearing connection URIs", () => {
    const google = "AIza" + "A".repeat(35);
    const stripe =
      String.fromCharCode(115, 107, 95) + "live_1234567890abcdefghijk";
    const source = [
      "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      "STRIPE_SECRET_KEY=" + stripe,
      "GOOGLE_API_KEY=" + google,
      "DATABASE_URL=postgres://admin:SuperSecretPassword123@db.example/app",
    ].join("\n");
    const value = new SecretScrubber(true, false).scrubText(source).value;
    expect(value).not.toContain("wJalrXUtnFEMI");
    expect(value).not.toContain("sk_live_");
    expect(value).not.toContain(google);
    expect(value).not.toContain("SuperSecretPassword123");
    expect(value).toContain(
      "postgres://admin:[REDACTED:password]@db.example/app",
    );
  });

  it("uses object keys as secret evidence without redacting token counters", () => {
    const source = {
      AWS_SECRET_ACCESS_KEY: "short-but-secret",
      clientSecret: "another-secret",
      maxTokens: 8192,
      tokenRatioEstimate: 3.8,
    };
    const value = new SecretScrubber(true, false).scrubValue(source).value;
    expect(value.AWS_SECRET_ACCESS_KEY).toBe("[REDACTED:credential]");
    expect(value.clientSecret).toBe("[REDACTED:credential]");
    expect(value.maxTokens).toBe(8192);
    expect(value.tokenRatioEstimate).toBe(3.8);
  });

  it("keeps PII disabled by default and supports opt-in", () => {
    const text = "Contact dev@example.com";
    expect(new SecretScrubber(true, false).scrubText(text).value).toContain(
      "dev@example.com",
    );
    expect(new SecretScrubber(true, true).scrubText(text).value).not.toContain(
      "dev@example.com",
    );
  });

  it("keeps keys named like Object.prototype members and a __proto__ key", () => {
    const scrubber = new SecretScrubber(true, false);
    const value = scrubber.scrubValue(JSON.parse('{"constructor":"abcdefghijkl","toString":"abcdefghijkl","__proto__":{"a":"b"}}')).value as Record<string, unknown>;
    expect(Object.entries(value).filter(([key]) => key !== "__proto__")).toEqual([
      ["constructor", "abcdefghijkl"],
      ["toString", "abcdefghijkl"],
    ]);
    expect(Object.hasOwn(value, "__proto__")).toBe(true);
  });

  it("scrubs nested tool-call arguments without mutating the source", () => {
    const source = {
      messages: [
        {
          content: [
            {
              type: "toolCall",
              arguments: { token: "ghp_abcdefghijklmnopqrstuvwxyz1234567890" },
            },
          ],
        },
      ],
    };
    const result = new SecretScrubber().scrubValue(source).value;
    expect(result.messages[0].content[0].arguments.token).toContain("REDACTED");
    expect(source.messages[0].content[0].arguments.token).toContain("ghp_");
  });

  it("does not redact non-string or short values under secret-bearing keys", () => {
    const result = new SecretScrubber(true, false).scrubValue({
      pin: { x: 1, y: 2 },
      token: { parser: true },
      password: 12345678,
      access_token: "short",
    });
    expect(result.value).toEqual({
      pin: { x: 1, y: 2 },
      token: { parser: true },
      password: 12345678,
      access_token: "short",
    });
    expect(result.findings.length).toBe(0);
  });

  it("still redacts long string values under secret-bearing keys", () => {
    const result = new SecretScrubber(true, false).scrubValue({
      access_token: "abcdefghijklmnopqrstuvwxyz123456",
    });
    expect((result.value as Record<string, string>).access_token).toBe(
      "[REDACTED:credential]",
    );
  });

  it("spares dotted env references from the credential regex", () => {
    const kept = new SecretScrubber(true, false).scrubText(
      "token: process.env.API_KEY",
    ).value;
    expect(kept).toBe("token: process.env.API_KEY");
    const redacted = new SecretScrubber(true, false).scrubText(
      "access_token: abcdefghijklmnopqrstuvwxyz123456",
    ).value;
    expect(redacted).toContain("[REDACTED:credential]");
  });

  it("redacts quoted JSON keys, fine-grained GitHub tokens and Basic auth", () => {
    const scrubber = new SecretScrubber(true, false);
    expect(scrubber.scrubText('{"client_secret": "GOCSPX-abcdefghijklmnopqrst"}').value)
      .not.toContain("GOCSPX-");
    expect(scrubber.scrubText('{"api_key": "abcdefghij1234567890"}').value)
      .not.toContain("abcdefghij1234567890");
    expect(scrubber.scrubText("t github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz0123456789abcd").value)
      .toContain("[REDACTED:github-token]");
    const basic = scrubber.scrubText("Authorization: Basic dXNlcjpwYXNzd29yZA==").value;
    expect(basic).toContain("[REDACTED:basic-auth]");
    expect(basic).not.toContain("dXNlcj");
    expect(scrubber.scrubText("Basic authentication is described in RFC 7617").value)
      .toBe("Basic authentication is described in RFC 7617");
  });

  it("redacts short passwords in assignments but spares code that computes them", () => {
    const scrubber = new SecretScrubber(true, false);
    expect(scrubber.scrubText("DB_PASSWORD=hunter2").value).toContain("[REDACTED:credential]");
    expect(scrubber.scrubText("password: s3cret!").value).toContain("[REDACTED:credential]");
    expect(scrubber.scrubText("const password: string = req.body.password").value)
      .toBe("const password: string = req.body.password");
    expect(scrubber.scrubText("const secret = crypto.randomBytes(32).toString()").value)
      .toBe("const secret = crypto.randomBytes(32).toString()");
    expect(scrubber.scrubText("{ password: hashPassword(pw) }").value)
      .toBe("{ password: hashPassword(pw) }");
  });

  it("keeps quotes, never re-reads a placeholder and leaves expressions alone", () => {
    const scrubber = new SecretScrubber(true, false);
    expect(scrubber.scrubText("DB_PASSWORD=supersecret123456").value).toBe("DB_PASSWORD=[REDACTED:credential]");
    expect(scrubber.scrubText('{"password": "hunter2"}').value).toBe('{"password": "[REDACTED:credential]"}');
    expect(scrubber.scrubText('{"api_key": "abcdefghij1234567890"}').value).toBe('{"api_key": "[REDACTED:credential]"}');
    expect(scrubber.scrubText("const password = await readSecret()").value).toBe("const password = await readSecret()");
    expect(scrubber.scrubText("password = crypto.randomBytes(32).toString('hex')").value)
      .toBe("password = crypto.randomBytes(32).toString('hex')");
    expect(scrubber.scrubText("Authorization: basic dXNlcjpwYXNzd29yZA==").value).toContain("[REDACTED:basic-auth]");
  });

  it("checks reference-shaped values in linear time", () => {
    const value = "password=a" + ".b(c)".repeat(2_000) + "!";
    const started = performance.now();
    new SecretScrubber(true, false).scrubText(value);
    expect(performance.now() - started).toBeLessThan(250);
  });

  it("redacts YAML passwords but keeps types, literals, calls and punctuation", () => {
    const scrubber = new SecretScrubber(true, false);
    const s = (text: string) => scrubber.scrubText(text).value;
    expect(s("password: hunter2")).toBe("password: [REDACTED:credential]");
    expect(s("passwd: monkey1")).toContain("[REDACTED:credential]");
    expect(s("{ password: hashedPassword }")).toBe("{ password: hashedPassword }");
    expect(s("password: string;")).toBe("password: string;");
    expect(s("password = null")).toBe("password = null");
    expect(s("const password = hash(pw, salt)")).toBe("const password = hash(pw, salt)");
    expect(s("DB_PASSWORD=hunter2;")).toBe("DB_PASSWORD=[REDACTED:credential];");
    expect(s("{password: hunter2hunter2}")).toBe("{password: [REDACTED:credential]}");
    // Index access and interpolation cut at a quote are code; a long value with an unclosed paren is not.
    expect(s("password: body['password']")).toBe("password: body['password']");
    expect(s('logger.info(`password: ${password}`)')).toBe('logger.info(`password: ${password}`)');
    expect(s("DB_PASSWORD=SuperSecret(2024")).toMatch(/^DB_PASSWORD=\[REDACTED:[a-z-]+\]$/);
    expect(s("API_KEY=abcdefghij(klmnopqrstuvwxyz")).not.toContain("klmnop");
    expect(s("(token=abcdefghijklmnopqrstuvwxyz)")).toMatch(/^\(token=\[REDACTED:[a-z-]+\]\)$/);
  });

  it("stays fast on long hyphen-joined runs", () => {
    const run = "a1-".repeat(60_000) + " the end";
    const started = performance.now();
    new SecretScrubber(true, false).scrubText(run);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  describe("further credential shapes", () => {
    const scrub = (text: string) => new SecretScrubber(true, false).scrubText(text).value;
    const azureKey = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";
    const cookieSecret = "abcdefghijklmnopqrstuvwxyz123456";

    it("redacts a URL password with an empty username or a raw @", () => {
      expect(scrub("redis://:s3cretpassword@cache:6379/0")).not.toContain("s3cretpassword");
      expect(scrub("redis://:s3cretpassword@cache:6379/0")).toContain("@cache:6379/0");
      const raw = scrub("postgres://app:p@ss@db:5432/x");
      expect(raw).not.toContain("p@ss");
      expect(raw).toContain("@db:5432/x");
    });

    it("leaves URLs with a port or a scoped path alone", () => {
      for (const text of ["https://registry.npmjs.org:443/@scope/pkg", "git@github.com:org/repo.git", "ssh://git@github.com:22/org/repo.git", "contact a@b.com"]) {
        expect(scrub(text)).toBe(text);
      }
    });

    it("redacts Authorization: token and Proxy-Authorization", () => {
      expect(scrub("Authorization: token 0123456789abcdef0123456789abcdef01234567")).not.toContain("0123456789abcdef");
      expect(scrub("Proxy-Authorization: Token 0123456789abcdef0123456789")).not.toContain("0123456789abcdef");
      expect(scrub("Authorization: token is required here")).toBe("Authorization: token is required here");
    });

    it("redacts Cookie and Set-Cookie values", () => {
      expect(scrub("Cookie: sessionid=" + cookieSecret)).not.toContain(cookieSecret);
      const set = scrub("Set-Cookie: __Host-sid=" + cookieSecret + "; Path=/");
      expect(set).not.toContain(cookieSecret);
      expect(set.startsWith("Set-Cookie: ")).toBe(true);
      expect(scrub("Cookie: consent banner is shown")).toBe("Cookie: consent banner is shown");
    });

    it("keeps code that mentions a Cookie variable and redacts real cookie headers", () => {
      expect(scrub("const cookie: Record<string, string> = parse(line);")).toBe("const cookie: Record<string, string> = parse(line);");
      expect(scrub("let Cookie: string = name + '=' + token;")).toBe("let Cookie: string = name + '=' + token;");
      for (const line of ["Cookie: sessionid=" + cookieSecret, "Set-Cookie: __Host-sid=" + cookieSecret, "Cookie: a=1; b=" + cookieSecret, "cookie: sid=" + cookieSecret]) {
        expect(scrub(line)).toContain("[REDACTED:cookie]");
        expect(scrub(line)).not.toContain(cookieSecret);
      }
    });

    it("redacts an uppercase ;PWD= in a connection string but not the shell PWD", () => {
      expect(scrub("Server=db;User Id=sa;PWD=hunter2;")).toBe("Server=db;User Id=sa;PWD=[REDACTED:credential];");
      expect(scrub("PWD=/home/x")).toBe("PWD=/home/x");
      expect(scrub("cd /tmp; echo $PWD=/home/x")).toBe("cd /tmp; echo $PWD=/home/x");
    });

    it("redacts a JSON-quoted Cookie header and keeps the quotes", () => {
      expect(scrub('{"Cookie": "sid=' + cookieSecret + '"}')).toBe('{"Cookie": "sid=[REDACTED:cookie]"}'.replace("sid=[REDACTED:cookie]", "[REDACTED:cookie]"));
      expect(scrub('{"Cookie": "consent banner"}')).toBe('{"Cookie": "consent banner"}');
    });

    it("redacts a double-quoted cookie value whole", () => {
      expect(scrub('Cookie: sid="' + cookieSecret + '"')).not.toContain(cookieSecret);
      expect(scrub('Set-Cookie: a="' + cookieSecret + '"; Path=/')).not.toContain(cookieSecret);
    });

    it("redacts SharedAccessKey: value but not prose or type names", () => {
      expect(scrub("SharedAccessKey: " + azureKey)).toBe("SharedAccessKey: [REDACTED:credential]");
      expect(scrub("SharedAccessKey: string")).toBe("SharedAccessKey: string");
    });

    it("redacts PGPASSWORD and MYSQL_PWD", () => {
      expect(scrub("PGPASSWORD=hunter2 psql")).not.toContain("hunter2");
      expect(scrub("PGPASSWORD=hunter2 psql")).toContain(" psql");
      expect(scrub("MYSQL_PWD=hunter2 mysql")).not.toContain("hunter2");
      expect(scrub("PGPASSWORD=$DB_PASS psql")).toBe("PGPASSWORD=$DB_PASS psql");
    });

    it("redacts Pwd in a connection string but not the PWD variable", () => {
      const conn = scrub("Server=db;User Id=sa;Pwd=Hunter2!;Database=x");
      expect(conn).not.toContain("Hunter2!");
      expect(conn).toContain("Database=x");
      expect(scrub("PWD=/home/x")).toBe("PWD=/home/x");
      expect(scrub("export PWD=/home/x; cd /tmp")).toBe("export PWD=/home/x; cd /tmp");
    });

    it("stays linear on repeated markers", () => {
      const started = performance.now();
      for (const marker of ["Cookie: ", "a://:", ";Pwd ", "AccountKey "]) scrub(marker.repeat(40_000));
      expect(performance.now() - started).toBeLessThan(1_000);
    });

    it("redacts an Azure storage AccountKey and keeps the rest of the string", () => {
      const text = scrub("AccountKey=" + azureKey + ";EndpointSuffix=core.windows.net");
      expect(text).not.toContain(azureKey);
      expect(text).toContain(";EndpointSuffix=core.windows.net");
      expect(scrub("AccountKey=")).toBe("AccountKey=");
    });
  });

  it("stays fast on repeated BEGIN markers without an END line", () => {
    const run = "-----BEGIN PRIVATE KEY-----\n".repeat(20_000);
    const started = performance.now();
    const scrubbed = new SecretScrubber(true, false).scrubText(run);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(scrubbed.value).not.toContain("BEGIN PRIVATE KEY");
  });

  it("redacts formatted phone numbers but not timestamps or build numbers", () => {
    const phones = (text: string) =>
      new SecretScrubber(false, true).scrubText(text).findings.find((finding) => finding.kind === "phone")?.count ?? 0;
    for (const phone of ["+90 532 123 45 67", "+1 (555) 123-4567", "(555) 123-4567", "555-123-4567", "0532 123 45 67"])
      expect(phones("call " + phone + " now")).toBe(1);
    for (const other of [
      "2026-12-05 14:30:00",
      "2026-12-05 143000",
      "built 20261205 at 1739570400",
      "build 1234567890 ok",
      "id 20261205-123456",
      "v1.2.3-4567890123",
    ])
      expect(phones(other)).toBe(0);
  });

  it("redacts npm _authToken, SendGrid, Google OAuth and curl user:password credentials", () => {
    const scrub = (text: string) => new SecretScrubber(true, false).scrubText(text).value;
    const npm = "//registry.npmjs.org/:_authToken=" + "s3cr3t" + "Tok3n";
    expect(scrub(npm)).toBe("//registry.npmjs.org/:_authToken=[REDACTED:credential]");
    expect(scrub("//r.example/:_authToken=${NPM_TOKEN}")).toBe("//r.example/:_authToken=${NPM_TOKEN}");
    const sendgrid = "SG." + "a1B2c3D4e5F6g7H8i9J0kL" + "." + "a1B2c3D4e5F6g7H8i9J0kL1m2N3o4P5q6R7s8T9u0V";
    expect(scrub("key " + sendgrid)).not.toContain("a1B2c3D4");
    const oauth = "ya29." + "a0AfH6SMBx1234567890abcdefGHIJKL";
    expect(scrub("token " + oauth)).not.toContain("a0AfH6SMB");
    expect(scrub("curl -u admin:hunter2 https://x")).toBe("curl -u admin:[REDACTED:credential] https://x");
    expect(scrub("curl --user admin:hunter2 https://x")).not.toContain("hunter2");
    expect(scrub("curl -u admin:$PASS https://x")).toBe("curl -u admin:$PASS https://x");
    expect(scrub("docker run -u 1000:1000 img")).toBe("docker run -u 1000:1000 img");
  });

  it("payment-card counts only Luhn-valid numbers", () => {
    const timestamp = new SecretScrubber(false, true).scrubText(
      "at 1739570400000 ms",
    );
    expect(
      timestamp.findings.some((finding) => finding.kind === "payment-card"),
    ).toBe(false);
    const card = new SecretScrubber(false, true).scrubText(
      "card 4111111111111119 x, 4111111111111111 y",
    );
    expect(
      card.findings.find((finding) => finding.kind === "payment-card")?.count,
    ).toBe(1);
  });
});

describe("trackedComplete secret boundary", () => {
  it("sends only scrubbed request content to the provider", async () => {
    let observed = "";
    const services = createServices({
      scrubber: new SecretScrubber(true, false),
      llm: {
        complete: async (_model, context) => {
          observed = JSON.stringify(context);
          return {
            role: "assistant",
            content: [{ type: "text", text: "ok" }],
            usage: { input: 1, output: 1 },
            stopReason: "stop",
          } as any;
        },
      },
    });
    await trackedComplete(
      "single-pass",
      { id: "test", provider: "openai", contextWindow: 128_000, maxTokens: 4096 } as any,
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "token=abcdefghijklmnopqrstuvwxyz123456" },
            ],
          },
        ],
      } as any,
      {},
      services,
    );
    expect(observed).toContain("REDACTED");
    expect(observed).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
  });
});
