import { describe, expect, it } from "vitest";
import { TOO_MANY_REQUESTS, VERIFY_FIRST } from "./assistant";
import { countsTowardCap, DAILY_QUESTIONS, questionsToday, recordQuestion } from "./dailyCap";

const memory = () => {
  const data = new Map<string, string>();
  return { data, storage: () => ({ getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) }) };
};
const day1 = new Date("2026-11-07T23:59:00Z");
const day2 = new Date("2026-11-08T00:00:01Z");

describe("daily assistant cap", () => {
  it("counts questions per UTC day and starts again at midnight UTC", () => {
    const { storage } = memory();
    for (let i = 0; i < DAILY_QUESTIONS; i++) recordQuestion(day1, storage);
    expect(questionsToday(day1, storage)).toBe(DAILY_QUESTIONS);
    expect(questionsToday(day2, storage)).toBe(0);
    recordQuestion(day2, storage);
    expect(questionsToday(day2, storage)).toBe(1);
  });

  it("treats damaged values and blocked storage as zero, without throwing", () => {
    const { data, storage } = memory();
    data.set("alfred.questions", "{not json");
    expect(questionsToday(day1, storage)).toBe(0);
    const blocked = () => { throw new DOMException("blocked", "SecurityError"); };
    expect(questionsToday(day1, blocked)).toBe(0);
    expect(() => recordQuestion(day1, blocked)).not.toThrow();
  });

  it("counts answers and failures after a model call, not refusals before one", () => {
    expect(countsTowardCap(undefined)).toBe(true);
    expect(countsTowardCap("The model took too long.")).toBe(true);
    expect(countsTowardCap("Stopped.")).toBe(true);
    expect(countsTowardCap(TOO_MANY_REQUESTS)).toBe(false);
    expect(countsTowardCap(VERIFY_FIRST)).toBe(false);
  });
});
