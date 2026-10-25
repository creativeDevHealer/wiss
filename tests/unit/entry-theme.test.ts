import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { THEME_BOOT_SCRIPT, isLightEntry, entryTheme } from "../../src/lib/entry-theme";

function boot(pathname: string, preference: string | null, blocked = false) {
  let theme: string | null = "light";
  runInNewContext(THEME_BOOT_SCRIPT, {
    location: { pathname },
    localStorage: { getItem() { if (blocked) throw new Error("Storage unavailable"); return preference; } },
    document: { documentElement: {
      setAttribute(_key: string, value: string) { theme = value; },
      removeAttribute() { theme = null; },
    } },
  });
  return theme;
}

describe("Entry screen theme", () => {
  it("opens every entry screen light despite a saved dark/system preference", () => {
    for (const path of ["/register", "/login"]) {
      for (const saved of ["dark", "system", "light", null]) {
        assert.equal(isLightEntry(path), true);
        assert.equal(boot(path, saved), "light");
      }
    }
  });
  it("keeps the app preference when leaving onboarding", () => {
    for (const path of ["/dashboard", "/settings", "/meetings/123", "/onboarding-other"]) {
      assert.equal(isLightEntry(path), false);
      assert.equal(boot(path, "dark"), "dark");
      assert.equal(boot(path, "system"), null);
      assert.equal(boot(path, null), "light");
    }
  });
  it("stays light when browser storage is blocked", () => {
    assert.equal(boot("/onboarding", "dark", true), "dark");
    assert.equal(boot("/register", "system", true), "light");
    assert.equal(boot("/dashboard", null, true), "light");
  });
});

it("keeps onboarding dark regardless of the stored preference", () => { for (const saved of ["dark", "light", "system", null]) { assert.equal(entryTheme("/onboarding"), "dark"); assert.equal(boot("/onboarding", saved), "dark"); } });
