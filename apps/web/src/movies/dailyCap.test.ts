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

  it("counts answers and failures, not refusals before the first model call", () => {
    expect(countsTowardCap(undefined, 1)).toBe(true);
    expect(countsTowardCap("The model took too long.", 0)).toBe(true);
    expect(countsTowardCap("Stopped.", 0)).toBe(true);
    expect(countsTowardCap(TOO_MANY_REQUESTS, 0)).toBe(false);
    expect(countsTowardCap(VERIFY_FIRST, 0)).toBe(false);
    expect(countsTowardCap(TOO_MANY_REQUESTS, 2)).toBe(true);
    expect(countsTowardCap(VERIFY_FIRST, 1)).toBe(true);
  });
});
