import { describe, expect, it } from "vitest";
import {
  createRedactRegExp,
  SECRET_DETECT_RULES,
  SECRET_REDACT_RULES,
} from "../../src/lib/secret-patterns";

function detectFirst(text: string): string | null {
  for (const rule of SECRET_DETECT_RULES) {
    if (rule.detectPattern.test(text)) {
      return rule.category;
    }
  }
  return null;
}

function redactAll(text: string): string {
  let out = text;
  for (const rule of SECRET_REDACT_RULES) {
    out = out.replace(createRedactRegExp(rule), rule.replacement);
  }
  return out;
}

describe("src/lib/secret-patterns", () => {
  const fgApi = ["fg", "0123456789abcdef", "A".repeat(24)].join("_");
  const legacyGcf = ["gcf", "0123456789abcdef", "A".repeat(24)].join("_");
  const fgConfirm = ["fgct", "B".repeat(16)].join("_");
  const legacyConfirm = ["gcfct", "B".repeat(16)].join("_");
  const googleVal = `AIza${"C".repeat(35)}`;
  const openaiVal = `sk-proj-${"D".repeat(24)}`;
  const ghClassic = `ghp_${"E".repeat(24)}`;
  const ghPat = `github_pat_${"F".repeat(24)}`;
  const awsId = `AKIA${"G".repeat(16)}`;
  const pemBegin = (label: string) => `-----BEGIN ${label}PRIVATE KEY-----`;
  const pemEnd = (label: string) => `-----END ${label}PRIVATE KEY-----`;
  const bearerHeader = (val: string) => `${"Bea"}${"rer"} ${val}`;

  it("never puts /g or /y flag on any detectPattern and freezes rule metadata", () => {
    expect(Object.isFrozen(SECRET_DETECT_RULES)).toBe(true);
    expect(Object.isFrozen(SECRET_REDACT_RULES)).toBe(true);

    for (const rule of SECRET_DETECT_RULES) {
      expect(rule.detectPattern.global, `${rule.id} must not be /g`).toBe(false);
      expect(rule.detectPattern.sticky, `${rule.id} must not be /y`).toBe(false);
      expect(Object.isFrozen(rule)).toBe(true);
      expect(Object.isFrozen(rule.redactPattern)).toBe(true);
    }
  });

  it("keeps bearer_token last for detection and first for redaction", () => {
    expect(SECRET_DETECT_RULES[SECRET_DETECT_RULES.length - 1]?.id).toBe("bearer_token");
    expect(SECRET_REDACT_RULES[0]?.id).toBe("bearer_token");

    const bearerWithFg = bearerHeader(fgApi);
    expect(detectFirst(bearerWithFg)).toBe("flaregraph_api_key");
    expect(redactAll(bearerWithFg)).toBe(bearerHeader("[REDACTED]"));
  });

  it("returns fresh RegExp instances from createRedactRegExp so lastIndex never leaks", () => {
    const rule = SECRET_REDACT_RULES[0];
    expect(rule).toBeDefined();
    if (!rule) {
      return;
    }
    const r1 = createRedactRegExp(rule);
    const r2 = createRedactRegExp(rule);
    expect(r1).not.toBe(r2);

    const sample = bearerHeader("x".repeat(24));
    expect(r1.exec(sample)).not.toBeNull();
    expect(r1.lastIndex).toBeGreaterThan(0);
    expect(r2.lastIndex).toBe(0);
    expect(r2.exec(sample)).not.toBeNull();
  });

  it("detects all secret categories including trailing '=' on bearer and ignores clean prose", () => {
    const cases: Array<[string, string]> = [
      [fgApi, "flaregraph_api_key"],
      [legacyGcf, "legacy_graphiti_api_key"],
      [fgConfirm, "confirm_token"],
      [legacyConfirm, "confirm_token"],
      [googleVal, "google_api_key"],
      [openaiVal, "openai_api_key"],
      [ghClassic, "github_token"],
      [ghPat, "github_pat"],
      [awsId, "aws_access_key"],
      [`${pemBegin("RSA ")}\nabc`, "private_key"],
      [bearerHeader(`${"H".repeat(20)}==`), "bearer_token"],
    ];

    for (const [sample, expected] of cases) {
      expect(detectFirst(sample), `expected ${expected}`).toBe(expected);
    }

    expect(detectFirst(bearerHeader("short"))).toBeNull();
    expect(detectFirst("Bearer tokens are sent in HTTP Authorization headers.")).toBeNull();
    expect(detectFirst("FlareGraph stores bi-temporal facts in D1 and Vectorize.")).toBeNull();
    expect(detectFirst(`${pemBegin(`${"A".repeat(40)} `)}\nabc`)).toBeNull();
  });

  it("preserves distinct fgct_ and gcfct_ replacements and redacts short Bearer tokens", () => {
    const mixed = `new=${fgConfirm} old=${legacyConfirm}`;
    const redacted = redactAll(mixed);
    expect(redacted).toBe("new=fgct_[REDACTED] old=gcfct_[REDACTED]");

    expect(redactAll(bearerHeader("short123"))).toBe(bearerHeader("[REDACTED]"));
    expect(redactAll(bearerHeader("[REDACTED_SECRET]"))).toBe(bearerHeader("[REDACTED_SECRET]"));
    expect(redactAll(`g=${googleVal} o=${openaiVal} gh=${ghClassic} p=${ghPat} a=${awsId}`)).toBe(
      "g=AIza[REDACTED] o=sk-[REDACTED] gh=ghp_[REDACTED] p=github_pat_[REDACTED] a=AKIA[REDACTED]",
    );
    expect(redactAll(`n=${fgApi} l=${legacyGcf}`)).toBe("n=fg_[REDACTED] l=gcf_[REDACTED]");
  });

  it("redacts complete PEM blocks (<=16 KB), truncated PEM headers, and escaped-newline bodies", () => {
    const completePem = `${pemBegin("RSA ")}\n${"M".repeat(64)}\n${pemEnd("RSA ")}`;
    expect(redactAll(`before ${completePem} after`)).toBe("before [REDACTED_PRIVATE_KEY] after");

    const truncatedRealNewlines = `${pemBegin("EC ")}\nMIIEowIBAAKCAQEA\nabcdef==`;
    const redactedTruncated = redactAll(truncatedRealNewlines);
    expect(redactedTruncated).toBe("[REDACTED_PRIVATE_KEY]");
    expect(detectFirst(redactedTruncated)).toBeNull();

    const truncatedEscaped = `err=${pemBegin("RSA ")}\\nMIIEowIBAAKCAQEA\\nABCDEF`;
    expect(redactAll(truncatedEscaped)).toBe("err=[REDACTED_PRIVATE_KEY]");

    const bareHeader = pemBegin("");
    expect(redactAll(bareHeader)).toBe("[REDACTED_PRIVATE_KEY]");

    // Two adjacent PEMs where the first is unclosed: both are redacted independently
    const unclosedThenComplete = `${pemBegin("RSA ")}\nPARTIAL\n${pemBegin("EC ")}\nBODY\n${pemEnd("EC ")}`;
    const redactedBoth = redactAll(unclosedThenComplete);
    expect(redactedBoth).not.toContain("PARTIAL");
    expect(redactedBoth).not.toContain("BODY");
    expect(detectFirst(redactedBoth)).toBeNull();
    expect(redactedBoth).toContain("[REDACTED_PRIVATE_KEY]");

    // Oversized (>16 KB) complete block still redacts header and bounded body instead of leaking header
    const oversizedPem = `${pemBegin("RSA ")}\n${"A".repeat(16500)}\n${pemEnd("RSA ")}`;
    const redactedOversized = redactAll(oversizedPem);
    expect(detectFirst(redactedOversized)).toBeNull();
    expect(redactedOversized).toContain("[REDACTED_PRIVATE_KEY]");
  });

  it("matches and redacts trailing hyphens and underscores on all 6 hyphen-allowing rules", () => {
    const cases: Array<{ ruleId: string; secret: string; replacement: string }> = [
      {
        ruleId: "flaregraph_api_key",
        secret: `fg_0123456789abcdef_${"A".repeat(20)}--`,
        replacement: "fg_[REDACTED]",
      },
      {
        ruleId: "legacy_graphiti_api_key",
        secret: `gcf_0123456789abcdef_${"A".repeat(20)}-_`,
        replacement: "gcf_[REDACTED]",
      },
      {
        ruleId: "confirm_token",
        secret: `fgct_${"B".repeat(10)}-`,
        replacement: "fgct_[REDACTED]",
      },
      {
        ruleId: "legacy_confirm_token",
        secret: `gcfct_${"B".repeat(10)}--`,
        replacement: "gcfct_[REDACTED]",
      },
      {
        ruleId: "google_api_key",
        secret: `AIza${"C".repeat(33)}-`,
        replacement: "AIza[REDACTED]",
      },
      {
        ruleId: "openai_api_key",
        secret: `sk-proj-${"D".repeat(20)}--`,
        replacement: "sk-[REDACTED]",
      },
    ];

    for (const { ruleId, secret, replacement } of cases) {
      const detectRule = SECRET_DETECT_RULES.find((r) => r.id === ruleId);
      const redactRule = SECRET_REDACT_RULES.find((r) => r.id === ruleId);
      expect(detectRule, `missing detect rule ${ruleId}`).toBeDefined();
      expect(redactRule, `missing redact rule ${ruleId}`).toBeDefined();
      if (!detectRule || !redactRule) {
        continue;
      }
      for (const wrapped of [`${secret}`, `(${secret})`, `err ${secret} done`]) {
        expect(detectRule.detectPattern.test(wrapped), `${ruleId} should detect ${wrapped}`).toBe(
          true,
        );
        const match = detectRule.detectPattern.exec(wrapped);
        expect(match?.[0], `${ruleId} detect must consume trailing hyphen/underscore`).toBe(secret);
        const out = wrapped.replace(createRedactRegExp(redactRule), redactRule.replacement);
        expect(out, `${ruleId} redact must not leak trailing chars`).toBe(
          wrapped.replace(secret, replacement),
        );
      }
      // Must not match a prefix when immediately followed by another identifier/token character
      expect(detectRule.detectPattern.test(`prefix${secret}`)).toBe(false);
    }
  });

  it("detects and redacts GitHub App installation JWT tokens and handles underscore boundaries for GitHub/AWS rules", () => {
    const ghAppToken = `ghs_123456_${"hdrAAA".repeat(2)}.${"payBBB".repeat(2)}.${"sigCCC".repeat(2)}`;
    const ghClassicUnderscore = `ghp_${"E".repeat(36)}_x`;
    const awsUnderscore = `AKIA${"G".repeat(16)}_x`;
    const awsAlnumTail = `AKIA${"G".repeat(16)}a`;

    expect(detectFirst(ghAppToken)).toBe("github_token");
    expect(redactAll(`token=${ghAppToken}`)).toBe("token=ghs_[REDACTED]");

    expect(detectFirst(ghClassicUnderscore)).toBe("github_token");
    expect(redactAll(ghClassicUnderscore)).toBe("ghp_[REDACTED]_x");

    expect(detectFirst(awsUnderscore)).toBe("aws_access_key");
    expect(redactAll(awsUnderscore)).toBe("AKIA[REDACTED]_x");

    expect(detectFirst(awsAlnumTail)).toBeNull();
    expect(redactAll(awsAlnumTail)).toBe(awsAlnumTail);
  });

  it("handles truncated encrypted PEMs, PGP private key blocks, underscore-prefixed tokens, and colon-delimited Bearer tokens", () => {
    const pemBegin = ["-----", "BEGIN"].join("");
    const pemEnd = ["-----", "END"].join("");
    const encPemReal = `${pemBegin} RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF\n\nMIIEowIBAAKCAQEAs3cr3t`;
    const encPemEscaped = `${pemBegin} RSA PRIVATE KEY-----\\nProc-Type: 4,ENCRYPTED\\nDEK-Info: AES-128-CBC,0123456789ABCDEF\\n\\nMIIEowIBAAKCAQEAs3cr3t`;
    for (const sample of [encPemReal, encPemEscaped]) {
      expect(detectFirst(sample)).toBe("private_key");
      const out = redactAll(sample);
      expect(out).not.toContain("DEK-Info");
      expect(out).not.toContain("MIIEowIBAAKCAQEAs3cr3t");
      expect(out).toBe("[REDACTED_PRIVATE_KEY]");
    }

    const pgpFull = `${pemBegin} PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG v2\n\nlQOYBFabc123\n${pemEnd} PGP PRIVATE KEY BLOCK-----`;
    const pgpTrunc = `${pemBegin} PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG v2\n\nlQOYBFabc123`;
    const pgpRealVersion = `${pemBegin} PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG v2.2.40\nComment: alice@example.com\n\nlQOYBFsecretBody123456`;
    const encPemSpaced = `${pemBegin} RSA PRIVATE KEY-----\nProc-Type: 4, ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF\n\nMIIEowIBAAKCAQEAs3cr3t`;
    for (const sample of [pgpFull, pgpTrunc, pgpRealVersion, encPemSpaced]) {
      expect(detectFirst(sample)).toBe("private_key");
      const out = redactAll(sample);
      expect(out).not.toContain("lQOYBFabc123");
      expect(out).not.toContain("lQOYBFsecretBody123456");
      expect(out).not.toContain("DEK-Info");
      expect(out).not.toContain("MIIEowIBAAKCAQEAs3cr3t");
      expect(out).toBe("[REDACTED_PRIVATE_KEY]");
    }

    const underscorePrefixed = [
      `_${fgApi}`,
      `prefix_${ghPat}`,
      `prefix_${ghClassic}`,
      `_${googleVal}`,
      `_${openaiVal}`,
      `_${awsId}`,
      `_${fgConfirm}`,
    ];
    for (const sample of underscorePrefixed) {
      expect(detectFirst(sample), `should detect ${sample}`).not.toBeNull();
      expect(redactAll(sample), `should redact ${sample}`).toContain("[REDACTED]");
    }

    // Alphanumeric prefixes stay rejected
    expect(detectFirst(`prefix${fgApi}`)).toBeNull();
    expect(detectFirst(`X${awsId}`)).toBeNull();

    const colonBearer = `${"Bea"}${"rer"} ${"A".repeat(24)}:tailsecret999`;
    expect(detectFirst(colonBearer)).toBe("bearer_token");
    expect(redactAll(colonBearer)).toBe("Bearer [REDACTED]");
    expect(redactAll(`${"Bea"}${"rer"} abc123:tailsecret999`)).toBe("Bearer [REDACTED]");
    expect(redactAll(`${"Bea"}${"rer"} ${"A".repeat(24)}: failed`)).toBe(
      "Bearer [REDACTED]: failed",
    );
  });
});
