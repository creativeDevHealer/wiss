import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerEntryRedirect, GUEST_OK_ROUTES } from "../../src/lib/entry-routing";
import { MIN_PASSWORD_LENGTH, passwordLongEnough } from "../../src/lib/password-policy";

describe("entry routing: onboarding before sign-up", () => {
  const q = (s: string) => new URLSearchParams(s);

  it("a signed-out 'Sign up' starts with the questions, keeping language and campaign labels", () => {
    assert.equal(registerEntryRedirect("/register", q(""), false), "/onboarding");
    assert.equal(
      registerEntryRedirect("/register", q("lang=he&utm_source=facebook"), false),
      "/onboarding?lang=he&utm_source=facebook",
    );
  });

  it("a sign-up for a purpose (invitation, confirmation link) stays on /register", () => {
    assert.equal(registerEntryRedirect("/register", q("next=%2Finvite%2Fabc"), false), null);
    assert.equal(registerEntryRedirect("/register", q("invite=tok"), false), null);
  });

  it("signed-in visitors and other pages are untouched (existing login and accounts unaffected)", () => {
    assert.equal(registerEntryRedirect("/register", q(""), true), null);
    assert.equal(registerEntryRedirect("/login", q(""), false), null);
    assert.equal(registerEntryRedirect("/register/x", q(""), false), null);
  });

  it("the middleware lets visitors reach /onboarding and no longer lists it as signed-in only", () => {
    assert.deepEqual([...GUEST_OK_ROUTES], ["/onboarding"]);
    const middleware = readFileSync("src/middleware.ts", "utf8");
    const protectedLine = middleware.split("\n").find((l) => l.startsWith("const PROTECTED"))!;
    assert.ok(!protectedLine.includes('"/onboarding"'), protectedLine);
    assert.match(middleware, /registerEntryRedirect\(pathname, request\.nextUrl\.searchParams, signedIn\)/);
  });
});

describe("password policy: one six-character rule everywhere", () => {
  it("matches the identity provider's minimum", () => {
    assert.equal(MIN_PASSWORD_LENGTH, 6);
    assert.equal(passwordLongEnough("12345"), false);
    assert.equal(passwordLongEnough("123456"), true);
  });

  it("no place that sets a password still enforces the old ten", () => {
    const files = [
      "src/lib/server/api/auth.ts",
      "src/lib/server/api/account.ts",
      "src/app/(auth)/register/page.tsx",
      "src/app/(auth)/reset/confirm/page.tsx",
      "src/app/settings/tabs/SecurityTab.tsx",
      "src/components/onboarding/GuestSignup.tsx",
    ];
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      assert.ok(!/password[\w.]*\.length\s*[<>]=?\s*10\b|next\.length < 10|MIN_PASSWORD = 10|at least 10 characters/.test(text), f);
    }
  });

  it("the copy says six, in both languages", () => {
    for (const f of ["src/lib/i18n/dictionaries/he.ts", "src/lib/i18n/dictionaries/en.ts"]) {
      const text = readFileSync(f, "utf8");
      assert.ok(!/10 תווים|10 characters/.test(text), `${f} still mentions 10`);
      assert.ok(/6 תווים|6 characters/.test(text), `${f} states 6`);
    }
  });
});
