import { describe, expect, it } from "vitest";

import type { Schemas } from "../api/client";
import { overtimeBreakdown, reportDays, scheduleLines, weekdayRange } from "./report";

type Day = Schemas["DayOut"];
type Schedule = Schemas["ScheduleOut"];

const day = (over: Partial<Day>): Day => ({
  date: "2026-11-02",
  day_type: "WORKDAY",
  status: "OK",
  flags: [],
  expected_start: null,
  expected_end: null,
  planned_minutes: 480,
  worked_minutes: 480,
  break_minutes: 60,
  late_minutes: 0,
  early_leave_minutes: 0,
  missing_minutes: 0,
  overtime_minutes: 0,
  night_minutes: 0,
  night_minutes_reduced: 0,
  balance_minutes: 0,
  counts_for_bank: true,
  punches: [],
  ...over,
});

const sched = (over: Partial<Schedule>): Schedule => ({
  id: 1,
  valid_from: "2026-11-01",
  valid_to: null,
  weekly_day_off: false,
  double_off_week: null,
  created_at: "2026-11-01T00:00:00-03:00",
  days: [0, 1, 2, 3, 4].map((weekday) => ({
    weekday,
    start_time: "07:00:00",
    end_time: "15:30:00",
    lunch_minutes: 60,
    planned_minutes: 450,
  })),
  ...over,
});

describe("relatório em PDF", () => {
  it("abrevia os dias da semana", () => {
    expect(weekdayRange([0, 1, 2, 3, 4])).toBe("Seg a Sex");
    expect(weekdayRange([0, 2, 5])).toBe("Seg, Qua e Sáb");
    expect(weekdayRange([5])).toBe("Sáb");
    expect(weekdayRange([0, 1, 2, 3, 4, 5])).toBe("Seg a Sáb");
  });

  it("resume o horário com a folga fixa ou variável", () => {
    const [fixed] = scheduleLines([sched({})], { from: "2026-11-01", to: "2026-11-30" });
    expect(fixed).toContain("Seg a Sex 07:00-15:30 (almoço 60 min)");
    expect(fixed).toContain("folga fixa: Sáb e Dom");

    const [variable] = scheduleLines([sched({ weekly_day_off: true })], { from: "2026-11-01", to: "2026-11-30" });
    expect(variable).toContain("uma folga por semana, em qualquer dia");

    const [alternating] = scheduleLines([sched({ weekly_day_off: true, double_off_week: "2026-11-02" })], {
      from: "2026-11-01",
      to: "2026-11-30",
    });
    expect(alternating).toContain("alternando 2 e 1");
  });

  it("lista só as versões do horário que valem no período", () => {
    const lines = scheduleLines(
      [sched({ id: 1, valid_from: "2026-09-01", valid_to: "2026-10-31" }), sched({ id: 2, valid_from: "2026-11-01" })],
      { from: "2026-11-01", to: "2026-11-30" },
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^01\/11\/2026 em diante/);
  });

  it("separa as horas extras de dias comuns, folga e feriado", () => {
    const result = overtimeBreakdown([
      day({ overtime_minutes: 60, balance_minutes: 60 }),
      day({ overtime_minutes: 120, flags: ["DAY_OFF_WORK"], day_type: "DAY_OFF" }),
      day({ overtime_minutes: 480, flags: ["HOLIDAY_WORK"], day_type: "HOLIDAY" }),
      day({ overtime_minutes: 30, counts_for_bank: false }),
    ]);
    expect(result).toEqual({ common: 60, dayOff: 120, holiday: 480, total: 660 });
  });

  it("não mostra dias fora do contrato nem antes do início do controle", () => {
    const shown = reportDays([
      day({ day_type: "NOT_EMPLOYED" }),
      day({ day_type: "BEFORE_TRACKING" }),
      day({ day_type: "WORKDAY" }),
    ]);
    expect(shown).toHaveLength(1);
  });
});
