import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../../src/observability/logger";
import { redactObject, redactText } from "../../src/observability/redact";

describe("src/observability: secret redaction & structured logger", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("redacts Google AIza and OpenAI sk- API keys in redactText()", () => {
    const syntheticGoogle = ["AIza", "A".repeat(35)].join("");
    const syntheticOpenAi = ["sk", "proj", "B".repeat(28)].join("-");
    const redacted = redactText(`Upstream failed with ${syntheticGoogle} and ${syntheticOpenAi}`);
    expect(redacted).not.toContain(syntheticGoogle);
    expect(redacted).not.toContain(syntheticOpenAi);
    expect(redacted).toContain("AIza[REDACTED]");
    expect(redacted).toContain("sk-[REDACTED]");
  });

  it("redacts fg_, fgct_, gcf_, gcfct_, AIza, sk-, and Bearer tokens in redactText()", () => {
    const synFg = ["fg", "0123456789abcdef", "A".repeat(32)].join("_");
    const synGcf = ["gcf", "abcdef0123456789", "B".repeat(32)].join("_");
    const synFgct = ["fgct", "C".repeat(24)].join("_");
    const synGcfct = ["gcfct", "D".repeat(24)].join("_");
    const synAiza = ["AIza", "E".repeat(35)].join("");
    const synSk = ["sk", "proj", "F".repeat(28)].join("-");
    const synTokFrag = ["tok", "G"].join("_");
    const synBearer = `Bearer ${synTokFrag.repeat(6)}`;
    const redactedSample = redactText(
      [synFg, synGcf, synFgct, synGcfct, synAiza, synSk, synBearer].join(" | "),
    );
    for (const secret of [synFg, synGcf, synFgct, synGcfct, synAiza, synSk, synTokFrag]) {
      expect(redactedSample).not.toContain(secret);
    }
    expect(redactedSample).toContain("fg_[REDACTED]");
    expect(redactedSample).toContain("gcf_[REDACTED]");
    expect(redactedSample).toContain("fgct_[REDACTED]");
    expect(redactedSample).toContain("gcfct_[REDACTED]");
    expect(redactedSample).toContain("AIza[REDACTED]");
    expect(redactedSample).toContain("sk-[REDACTED]");
    expect(redactedSample).toContain("Bearer [REDACTED]");
  });

  it("strips all secret fields and tokens in redactText, redactObject, and createLogger while preserving keyId", () => {
    const sampleKeyId = "0123456789abcdef";
    const sampleFgKey = ["fg", sampleKeyId, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklm01234"].join(
      "_",
    );
    const sampleConfirmToken = ["gcfct", "eyJlIjoxNzk2NjAwNjAwMDAwfQ"].join("_");
    const sampleJwt = ["eyJhbGciOiJSUzI1NiJ9", "eyJzdWIiOiJ1c2VyIn0", "signature"].join(".");
    const dummyGoogleKey = ["AIza", "SyDummySecretValue"].join("");
    const cfAccessVal = ["cf", "sec", "value"].join("-");
    const cookieVal = ["sess", "abc123"].join("=");
    const openaiVal = ["oai", "sec", "123"].join("-");
    const geminiVal = ["gem", "sec", "456"].join("-");
    const queryVal = ["qry", "sec", "val"].join("-");

    const rawText = [
      `Authorization: Bearer ${sampleFgKey}`,
      `CF-Access-Client-Secret=${cfAccessVal}`,
      `Cf-Access-Jwt-Assertion=${sampleJwt}`,
      `Cookie: ${cookieVal}; csrf=xyz`,
      `x-api-key: ${openaiVal}`,
      `x-goog-api-key: ${geminiVal}`,
      `confirm_token=${sampleConfirmToken}`,
      `https://generativelanguage.googleapis.com/v1beta/models?key=${dummyGoogleKey}`,
      `inline token ${sampleFgKey}`,
      `keyId=${sampleKeyId}`,
    ].join(" | ");

    const redactedText = redactText(rawText);
    expect(redactedText).not.toContain(sampleFgKey);
    expect(redactedText).not.toContain(cfAccessVal);
    expect(redactedText).not.toContain(sampleJwt);
    expect(redactedText).not.toContain(cookieVal);
    expect(redactedText).not.toContain(openaiVal);
    expect(redactedText).not.toContain(geminiVal);
    expect(redactedText).not.toContain(sampleConfirmToken);
    expect(redactedText).not.toContain(dummyGoogleKey);
    expect(redactedText).toContain("[REDACTED]");
    expect(redactedText).toContain(`keyId=${sampleKeyId}`);

    const redactedObj = redactObject({
      keyId: sampleKeyId,
      tenantId: "tenant-1",
      headers: {
        Authorization: `Bearer ${sampleFgKey}`,
        "CF-Access-Client-Secret": cfAccessVal,
        "Cf-Access-Jwt-Assertion": sampleJwt,
        Cookie: cookieVal,
        "x-api-key": openaiVal,
        "x-goog-api-key": geminiVal,
      },
      body: {
        confirm_token: sampleConfirmToken,
        endpoint: `https://api.example.test/embed?key=${queryVal}`,
      },
      nestedError: new Error(`Failed with ${sampleFgKey}`),
    });

    expect(redactedObj.keyId).toBe(sampleKeyId);
    expect(redactedObj.tenantId).toBe("tenant-1");
    expect(redactedObj.headers.Authorization).toBe("[REDACTED]");
    expect(redactedObj.headers["CF-Access-Client-Secret"]).toBe("[REDACTED]");
    expect(redactedObj.headers["Cf-Access-Jwt-Assertion"]).toBe("[REDACTED]");
    expect(redactedObj.headers.Cookie).toBe("[REDACTED]");
    expect(redactedObj.headers["x-api-key"]).toBe("[REDACTED]");
    expect(redactedObj.headers["x-goog-api-key"]).toBe("[REDACTED]");
    expect(redactedObj.body.confirm_token).toBe("[REDACTED]");
    expect(redactedObj.body.endpoint).toBe("https://api.example.test/embed?key=[REDACTED]");
    expect((redactedObj.nestedError as unknown as { message: string }).message).not.toContain(
      sampleFgKey,
    );

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const logger = createLogger({ keyId: sampleKeyId, tenantId: "tenant-1" });
    logger.info(`Auth check with ${sampleFgKey}`, {
      Authorization: `Bearer ${sampleFgKey}`,
      confirm_token: sampleConfirmToken,
      "x-goog-api-key": geminiVal,
    });
    logger.error("Failed request", {
      "CF-Access-Client-Secret": cfAccessVal,
      "Cf-Access-Jwt-Assertion": sampleJwt,
      Cookie: cookieVal,
      "x-api-key": openaiVal,
      url: `https://example.test/?key=${queryVal}`,
    });

    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledTimes(1);

    const infoLine = logSpy.mock.calls[0]?.[0] as string;
    const errLine = errSpy.mock.calls[0]?.[0] as string;

    const parsedInfo = JSON.parse(infoLine) as Record<string, unknown>;
    expect(parsedInfo.keyId).toBe(sampleKeyId);
    expect(parsedInfo.Authorization).toBe("[REDACTED]");
    expect(parsedInfo.confirm_token).toBe("[REDACTED]");
    expect(parsedInfo["x-goog-api-key"]).toBe("[REDACTED]");
    expect(infoLine).not.toContain(sampleFgKey);
    expect(infoLine).not.toContain(sampleConfirmToken);
    expect(infoLine).not.toContain(geminiVal);

    const parsedErr = JSON.parse(errLine) as Record<string, unknown>;
    expect(parsedErr.keyId).toBe(sampleKeyId);
    expect(parsedErr["CF-Access-Client-Secret"]).toBe("[REDACTED]");
    expect(parsedErr["Cf-Access-Jwt-Assertion"]).toBe("[REDACTED]");
    expect(parsedErr.Cookie).toBe("[REDACTED]");
    expect(parsedErr["x-api-key"]).toBe("[REDACTED]");
    expect(parsedErr.url).toBe("https://example.test/?key=[REDACTED]");
    expect(errLine).not.toContain(cfAccessVal);
    expect(errLine).not.toContain(sampleJwt);
    expect(errLine).not.toContain(cookieVal);
    expect(errLine).not.toContain(openaiVal);
    expect(errLine).not.toContain(queryVal);
  });

  it("redacts confirm_token_secret, gemini_api_key, openai_api_key, openai_compat_api_key, and x-confirm-token", () => {
    const secrets = {
      confirm_token_secret: "cts_val_123",
      gemini_api_key: "gem_val_456",
      openai_api_key: "oai_val_789",
      openai_compat_api_key: "oaic_val_012",
      "x-confirm-token": "xct_val_345",
    };

    const objOut = redactObject(secrets);
    for (const key of Object.keys(secrets) as Array<keyof typeof secrets>) {
      expect(objOut[key]).toBe("[REDACTED]");
    }

    const headerText = Object.entries(secrets)
      .map(([k, v]) => `${k}=${v}`)
      .join(" ");
    const redactedHeaders = redactText(headerText);
    for (const [k, v] of Object.entries(secrets)) {
      expect(redactedHeaders).not.toContain(v);
      expect(redactedHeaders).toContain(`${k}=[REDACTED]`);
    }

    const redactedJson = redactText(JSON.stringify(secrets));
    for (const [k, v] of Object.entries(secrets)) {
      expect(redactedJson).not.toContain(v);
      expect(redactedJson).toContain(`"${k}":"[REDACTED]"`);
    }
  });

  it("redacts quoted values after unquoted keys, internal/escaped quotes, arbitrary Authorization schemes, and preserves __proto__ own keys", () => {
    const cases: Array<[string, string]> = [
      ['password: "hunter2"', "hunter2"],
      ['token="hunter2"', "hunter2"],
      ["api_key='hunter2'", "hunter2"],
      ['{"password":"it\'s-hunter2"}', "hunter2"],
      ['{"password":"ab\\"cd-hunter2"}', "hunter2"],
      ["Authorization: Token hunter2abc", "hunter2abc"],
    ];

    for (const [input, secret] of cases) {
      const out = redactText(input);
      expect(out, `failed to redact ${input}`).not.toContain(secret);
      expect(out, `missing [REDACTED] for ${input}`).toContain("[REDACTED]");
    }

    const parsedProto = JSON.parse('{"__proto__":{"a":1,"secret":"s1"},"b":2}') as Record<
      string,
      unknown
    >;
    const redactedProto = redactObject(parsedProto);
    expect(Object.getPrototypeOf(redactedProto)).toBeNull();
    expect(Object.hasOwn(redactedProto, "__proto__")).toBe(true);
    const protoProp = Object.getOwnPropertyDescriptor(redactedProto, "__proto__")?.value as Record<
      string,
      unknown
    >;
    expect(protoProp.a).toBe(1);
    expect(protoProp.secret).toBe("[REDACTED]");
    expect(redactedProto.b).toBe(2);
  });

  it("redacts quoted/bracketed/braced prefixes, JSON-escaped nested pairs, query params, and all added secret field names", () => {
    const val = "sec987654321";
    const textCases: string[] = [
      `"api_key=${val}"`,
      `'api_key=${val}'`,
      `[token=${val}]`,
      `[api_key="${val}"]`,
      `"api_key='${val}'"`,
      `err="x-api-key: ${val}"`,
      `[x-goog-api-key=${val}]`,
      `{api_key: ${val}}`,
      `[authorization: Basic ${val}]`,
      `"authorization: Token ${val}"`,
      `{authorization: Basic ${val}}`,
      `{"nested":"{\\"api_key\\":\\"${val}\\"}"}`,
      `{"msg":"{\\"token\\":\\"${val}\\"}"}`,
      `{"msg":"{\\"password\\":\\"${val}\\"}"}`,
      `{"msg":"{\\"api_key\\": \\"${val}\\"}"}`,
      `body={\\"api_key\\":\\"${val}\\"}`,
      `{"msg":"x-api-key: ${val}"}`,
      JSON.stringify({ err: JSON.stringify({ api_key: val }) }),
      JSON.stringify({ err: JSON.stringify({ token: `ab"cd${val}` }) }),
      JSON.stringify({ err: JSON.stringify({ api_key: `ab\\cd${val}` }) }),
      JSON.stringify({ err: JSON.stringify({ token: `a"b\\c\nd${val}` }) }),
      `https://example.test/cb?access_token=${val}&other=ok`,
    ];
    for (const raw of textCases) {
      const out = redactText(raw);
      expect(out, `failed to redact ${raw}`).not.toContain(val);
      expect(out, `missing [REDACTED] for ${raw}`).toContain("[REDACTED]");
    }
    expect(redactText(`proxy-authorization=Basic ${val}`)).toBe("proxy-authorization=[REDACTED]");
    expect(redactText(`https://example.test/cb?access_token=${val}&other=ok`)).toContain(
      "other=ok",
    );

    const addedNames = [
      "apiKey",
      "apikey",
      "access_token",
      "refresh_token",
      "client_secret",
      "confirmToken",
      "cf_access_client_secret",
      "set-cookie",
      "proxy-authorization",
      "x-auth-token",
    ] as const;
    for (const name of addedNames) {
      expect(redactText(`${name}=${val}`), `redactText missed ${name}`).not.toContain(val);
      expect(redactText(JSON.stringify({ [name]: val })), `json missed ${name}`).not.toContain(val);
      const objOut = redactObject({ [name]: val, keyId: "keep-me" });
      expect(objOut[name], `redactObject missed ${name}`).toBe("[REDACTED]");
      expect(objOut.keyId).toBe("keep-me");
    }

    // Long unclosed quote completes quickly without backtracking hang
    const longUnclosed = `{"nested":"{\\"api_key\\":\\"${"a".repeat(5000)}`;
    expect(typeof redactText(longUnclosed)).toBe("string");
  });

  it("redacts camelCase/prefixed names, 3x JSON strings, structured/numeric/truncated values, Digest/SigV4, bare Basic, URL userinfo, and secret object keys while preserving non-secrets (SEC-019)", () => {
    const secretVal = "superSecretVal98765";
    const tripleJson = JSON.stringify({
      outer: JSON.stringify({ mid: JSON.stringify({ api_key: secretVal }) }),
    });

    const cases: string[] = [
      `accessToken=${secretVal}`,
      `refreshToken="${secretVal}"`,
      `clientSecret: ${secretVal}`,
      `private_key: "${secretVal}"`,
      `DB_PASSWORD=${secretVal}`,
      `CLOUDFLARE_API_TOKEN=${secretVal}`,
      tripleJson,
      `tokens=["${secretVal}"]`,
      `api_key={"nested":"${secretVal}"}`,
      `secret=1234567890`,
      `password="${secretVal}`,
      `Authorization: Digest username="u", response="${secretVal}"`,
      `Authorization: AWS4-HMAC-SHA256 Credential=${secretVal}`,
      `Basic dXNlcjpwYXNzMTIzNDU=`,
      `https://alice:${secretVal}@example.com/path`,
      `dbPassword=${secretVal}`,
      `oauthClientSecret=${secretVal}`,
      `{"aws_secret_access_key":"${"a1B2/+=c".repeat(5)}"}`,
      JSON.stringify({ outer: JSON.stringify({ api_key: 1234567890 }) }).replace(
        "1234567890",
        secretVal.slice(0, 10).replace(/\D/g, "9"),
      ),
      JSON.stringify({ outer: JSON.stringify({ api_key: [secretVal] }) }),
      JSON.stringify({ outer: JSON.stringify({ api_key: { x: secretVal } }) }),
      `{"api_key":{"a":{"b":"${secretVal}"}}}`,
      `{"tokens":["a]b","${secretVal}"]}`,
    ];

    for (const raw of cases) {
      const out = redactText(raw);
      expect(out, `failed to redact ${raw}`).not.toContain(secretVal);
      expect(out, `missing [REDACTED] for ${raw}`).toContain("[REDACTED]");
    }
    expect(redactText(`{"aws_secret_access_key":"${"a1B2/+=c".repeat(5)}"}`)).not.toContain(
      "a1B2/+=c",
    );
    expect(
      redactObject({ aws_secret_access_key: "a1B2/+=c".repeat(5) }).aws_secret_access_key,
    ).toBe("[REDACTED]");
    expect(redactText("Basic dXNlcjpwYXNzMTIzNDU=")).not.toContain("dXNlcjpwYXNzMTIzNDU=");
    expect(redactText("Basic authentication failed")).toBe("Basic authentication failed");
    expect(redactText("Basic configuration")).toBe("Basic configuration");
    expect(redactText("Authorization: \nnext")).toBe("Authorization: \nnext");
    expect(redactText("secret=1234567890")).not.toContain("1234567890");

    // Secret strings used as object keys in redactObject() are redacted too
    const fgKey = ["fg", "0123456789abcdef", "A".repeat(24)].join("_");
    const objOut = redactObject({ [fgKey]: "val", max_tokens: 4096, tokenizer: "cl100k" });
    expect(JSON.stringify(objOut)).not.toContain(fgKey);
    expect(objOut.max_tokens).toBe(4096);
    expect(objOut.tokenizer).toBe("cl100k");

    // Non-secret keys and normal URLs stay intact
    expect(redactText("max_tokens=4096 tokenizer=o200k")).toBe("max_tokens=4096 tokenizer=o200k");
    expect(redactText("https://example.com/api/v1")).toBe("https://example.com/api/v1");
  });

  it("redacts URL fragments, any-scheme and protocol-relative userinfo, key-name variants, pretty-printed containers, and multi-word values (SEC-006)", () => {
    const val = "SEC006secretVal";
    const awsSecret = "a1B2/+=c".repeat(5);
    const pgpBegin = ["-----BEGIN", "PGP PRIVATE KEY BLOCK-----"].join(" ");
    const cases: string[] = [
      // URL fragments and query/fragment parameter variants
      `https://app.example.com/cb#access_token=${val}&state=ok`,
      `https://app.example.com/cb#id_token=${val}`,
      `https://api.example.com/x?api-key=${val}&ok=1`,
      `https://api.example.com/x?private-key=${val}`,
      `https://api.example.com/x?client_secret=${val}`,
      // Userinfo for non-HTTP schemes and protocol-relative URLs
      `postgres://user:${val}@db.example.com:5432/app`,
      `redis://:${val}@cache.example.com:6379/0`,
      `mongodb+srv://admin:${val}@cluster0.example.net/db`,
      `see //user:${val}@cdn.example.com/path`,
      `amqp://u:p@ss${val}@mq.example.com/vhost`,
      // Key-name variants
      `secretKey=${val}`,
      `secret_key: ${val}`,
      `auth=${val}`,
      `credential=${val}`,
      `credentials: ${val}`,
      `passwd=${val}`,
      `pwd=${val}`,
      `DB_PWD=${val}`,
      `api-key=${val}`,
      `private-key: ${val}`,
      `awsSecretAccessKey=${val}`,
      `aws-secret-access-key=${val}`,
      `awsSecretAccessKey: "${awsSecret}"`,
      JSON.stringify({ secretKey: val }),
      JSON.stringify({ "api-key": val }),
      JSON.stringify({ credentials: val }),
      // Pretty-printed JSON containers with whitespace/newlines around the colon
      JSON.stringify({ api_key: { nested: val } }, null, 2),
      JSON.stringify({ tokens: [val] }, null, 2),
      `{\n  "credentials"\n  :\n  {\n    "user": "${val}"\n  }\n}`,
      `password =\n["${val}"]`,
      JSON.stringify({ err: JSON.stringify({ api_key: { a: val } }, null, 2) }),
      // Unquoted values with spaces are consumed fully
      `password=correct horse ${val} staple`,
      `token: abc ${val}`,
      // Truncated PGP with free-form armor
      `${pgpBegin}\nComment: <a@b.example> #1\n\n${val}`,
    ];
    for (const raw of cases) {
      const out = redactText(raw);
      expect(out, `failed to redact ${raw}`).not.toContain(val);
      expect(out, `failed to redact ${raw}`).not.toContain(awsSecret);
      expect(out, `missing [REDACTED] for ${raw}`).toContain("[REDACTED");
    }

    // Exact shapes keep surrounding context intact.
    expect(redactText(`postgres://user:${val}@db.example.com/app`)).toBe(
      "postgres://[REDACTED]@db.example.com/app",
    );
    expect(redactText(`https://h.example/cb#access_token=${val}&state=ok`)).toBe(
      "https://h.example/cb#access_token=[REDACTED]&state=ok",
    );
    expect(redactText(`password=correct horse ${val} user=bob`)).toBe(
      "password=[REDACTED] user=bob",
    );
    expect(redactText(`max_tokens: token=${val}`)).toBe("max_tokens: token=[REDACTED]");

    // redactObject agrees with redactText on the new key names.
    const objOut = redactObject({
      secretKey: val,
      auth: val,
      credential: val,
      credentials: val,
      passwd: val,
      pwd: val,
      "api-key": val,
      "private-key": val,
      awsSecretAccessKey: val,
      "aws-secret-access-key": val,
      keyId: "keep-me",
    });
    expect(JSON.stringify(objOut)).not.toContain(val);
    expect(objOut.keyId).toBe("keep-me");

    // Non-secret text stays intact.
    for (const safe of [
      "https://example.com/search?q=hello#section",
      "https://example.com?email=a@b.example",
      "mailto:alice@example.com",
      "author=alice oauth_version=1 max_tokens=4096 tokenizer=o200k",
      "// comment @mention",
    ]) {
      expect(redactText(safe), safe).toBe(safe);
    }
  });

  it("redacts long alphanumeric text in linear time without regex backtracking", () => {
    const long = "a".repeat(64_000);
    const started = performance.now();
    const redacted = redactText(long);
    const elapsed = performance.now() - started;
    expect(redacted).toBe(long);
    expect(elapsed).toBeLessThan(500);
  });
});
