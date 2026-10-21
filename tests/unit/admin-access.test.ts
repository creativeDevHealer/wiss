import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { adminEmailAllowed, parseAdminEmails } from "../../src/lib/server/admin/access";

describe("platform-admin allowlist", () => {
  it("an empty or missing allowlist denies everyone", () => {
    assert.equal(adminEmailAllowed("a@b.com", []), false);
    assert.equal(adminEmailAllowed("a@b.com", parseAdminEmails(undefined)), false);
    assert.equal(adminEmailAllowed("a@b.com", parseAdminEmails("")), false);
    // A list of garbage (no @) parses to nothing and still denies.
    assert.equal(adminEmailAllowed("a@b.com", parseAdminEmails("notanemail, ,")), false);
  });

  it("matches the whole address, case-insensitively, with whitespace trimmed", () => {
    const list = parseAdminEmails(" Admin@Wiss.co.il , second@example.com ");
    assert.equal(adminEmailAllowed("admin@wiss.co.il", list), true);
    assert.equal(adminEmailAllowed("ADMIN@WISS.CO.IL", list), true);
    assert.equal(adminEmailAllowed(" second@example.com ", list), true);
  });

  it("grants nothing by prefix or domain", () => {
    const list = parseAdminEmails("admin@wiss.co.il");
    assert.equal(adminEmailAllowed("admin@wiss.co.il.evil.com", list), false);
    assert.equal(adminEmailAllowed("other@wiss.co.il", list), false);
    assert.equal(adminEmailAllowed("admin+x@wiss.co.il", list), false);
  });

  it("a missing email never passes", () => {
    const list = parseAdminEmails("admin@wiss.co.il");
    assert.equal(adminEmailAllowed(null, list), false);
    assert.equal(adminEmailAllowed(undefined, list), false);
    assert.equal(adminEmailAllowed("", list), false);
  });
});
