import { describe, expect, test } from "bun:test";

// NOTE: #116. The preload clears both storages before every test, so what one test writes never
// reaches the next, in this file or another, whatever order they run in.
describe("each test starts with empty storage", () => {
  test("a test writes a preference to both storages", () => {
    localStorage.setItem("@app:sidebar-collapsed", "true");
    sessionStorage.setItem("@app:probe", "1");
    expect(localStorage.length).toBe(1);
    expect(sessionStorage.length).toBe(1);
  });

  test("the next test finds neither", () => {
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });
});
