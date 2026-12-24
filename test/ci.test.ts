import { describe, expect, test } from "bun:test";

import { type CiBox, isOurs, plan } from "../src/ci.ts";

const box = (id: string, phase: CiBox["phase"], ageMs = 1000, repo = "o/a"): CiBox => ({ id, repo, runner: "1", phase, ageMs });
const TEN_MINUTES = 600_000;

describe("isOurs", () => {
  test("takes only jobs that ask for openscale and nothing we lack", () => {
    expect(isOurs(["self-hosted", "openscale"])).toBe(true);
    expect(isOurs(["OpenScale"])).toBe(true);
    expect(isOurs(["ubuntu-latest"])).toBe(false);
    expect(isOurs(["self-hosted"])).toBe(false);
    expect(isOurs(["openscale", "gpu"])).toBe(false);
  });
});

describe("plan", () => {
  test("starts one box per queued job, and none for a job a waiting box covers", () => {
    expect(plan(new Map([["o/a", 2]]), [], 4).start).toEqual(["o/a", "o/a"]);
    expect(plan(new Map([["o/a", 2]]), [box("w", "waiting")], 4).start).toEqual(["o/a"]);
  });

  test("a box that is running, or waits in another repo, covers nothing", () => {
    const boxes = [box("r", "running"), box("w", "waiting", 1000, "o/b")];
    expect(plan(new Map([["o/a", 1]]), boxes, 4).start).toEqual(["o/a"]);
  });

  test("never goes past the limit, and a finished box frees its place at once", () => {
    const boxes = [box("r1", "running"), box("d", "done")];
    const { stop, start } = plan(new Map([["o/a", 5]]), boxes, 2);
    expect(stop.map((b) => b.id)).toEqual(["d"]);
    expect(start).toHaveLength(1);
  });

  test("deletes a box that has waited too long, unless a job is queued for it", () => {
    const boxes = [box("old", "waiting", TEN_MINUTES), box("new", "waiting"), box("busy", "running", TEN_MINUTES)];
    expect(plan(new Map([["o/a", 0]]), boxes, 4).stop.map((b) => b.id)).toEqual(["old"]);
    expect(plan(new Map([["o/a", 1]]), boxes, 4)).toEqual({ stop: [], start: [] });
  });
});
