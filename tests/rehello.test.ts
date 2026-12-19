import { describe, expect, it } from "vitest";
import { rehelloOnError } from "@/client/useGame";

describe("live connection errors and hello", () => {
  it("re-checks while playing or waiting at the door", () => {
    for (const p of ["ok", "knocking", "full"] as const) expect(rehelloOnError(p)).toBe(true);
  });
  it("doesn't re-ask on every table change once the screen shows a taken name, bad key or no game", () => {
    // Each of those hellos counts as a wrong guess; a busy table used to lock the address out (429).
    for (const p of ["taken", "invalid", "no-game", "loading", "error"] as const) expect(rehelloOnError(p)).toBe(false);
  });
});
