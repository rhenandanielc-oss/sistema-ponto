/** Relatório de horas em PDF para o contador. Nenhum cálculo de jornada aqui: só soma e organiza o que a API devolveu. */
import { api, type Schemas } from "../api/client";
import {
  WEEKDAYS,
  formatDate,
  formatMinutes,
  formatTime,
  shortTime,
  weekdayOf,
} from "./format";

type Day = Schemas["DayOut"];
type Schedule = Schemas["ScheduleOut"];

export interface ReportItem {
  employee: Schemas["EmployeeDetail"];
  schedules: Schedule[];
  bank: Schemas["HourBankOut"];
}

export interface ReportPeriod {
  from: string;
  to: string;
}

export interface ReportSettings {
  tolerance_per_mark_minutes: number;
  tolerance_daily_minutes: number;
}

/** Dias que contam no relatório (fora do contrato e antes do início do controle ficam de fora). */
export function reportDays(days: Day[]): Day[] {
  return days.filter((d) => d.day_type !== "NOT_EMPLOYED" && d.day_type !== "BEFORE_TRACKING");
}

/** Horas extras separadas por origem: dias comuns, folga trabalhada e feriado. */
export function overtimeBreakdown(days: Day[]) {
  let holiday = 0;
  let dayOff = 0;
  let common = 0;
  for (const d of days) {
    if (!d.counts_for_bank || d.overtime_minutes <= 0) continue;
    if (d.day_type === "HOLIDAY") holiday += d.overtime_minutes;
    else if (d.flags.includes("DAY_OFF_WORK")) dayOff += d.overtime_minutes;
    else common += d.overtime_minutes;
  }
  return { common, dayOff, holiday, total: common + dayOff + holiday };
}

/** "Seg a Sex", "Seg, Qua e Sáb"... a partir dos dias da semana (0 = segunda). */
export function weekdayRange(weekdays: number[]): string {
  const sorted = [...weekdays].sort((a, b) => a - b);
  const runs: number[][] = [];
  for (const w of sorted) {
    const last = runs[runs.length - 1];
    if (last && w === (last[last.length - 1] ?? -2) + 1) last.push(w);
    else runs.push([w]);
  }
  const names = runs.flatMap((run) => {
    const first = WEEKDAYS[run[0] ?? 0]?.short ?? "";
    const end = WEEKDAYS[run[run.length - 1] ?? 0]?.short ?? "";
    if (run.length >= 3) return [`${first} a ${end}`];
    return run.map((w) => WEEKDAYS[w]?.short ?? "");
  });
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} e ${names[names.length - 1]}` : (names[0] ?? "");
}

/** Resumo do horário vigente em cada trecho do período, uma frase por versão do horário. */
export function scheduleLines(schedules: Schedule[], period: ReportPeriod): string[] {
  return schedules
    .filter((s) => s.valid_from <= period.to && (!s.valid_to || s.valid_to >= period.from))
    .sort((a, b) => a.valid_from.localeCompare(b.valid_from))
    .map((s) => {
      const groups = new Map<string, number[]>();
      for (const d of s.days) {
        const key = `${shortTime(d.start_time)}-${shortTime(d.end_time)} (almoço ${d.lunch_minutes} min)`;
        groups.set(key, [...(groups.get(key) ?? []), d.weekday]);
      }
      const times = [...groups.entries()].map(([key, days]) => `${weekdayRange(days)} ${key}`).join("; ");
      const off = s.weekly_day_off
        ? s.double_off_week
          ? "folga semanal em qualquer dia, alternando 2 e 1 por semana"
          : "uma folga por semana, em qualquer dia"
        : `folga fixa: ${weekdayRange(WEEKDAYS.map((w) => w.value).filter((w) => !s.days.some((d) => d.weekday === w))) || "nenhuma"}`;
      const range = `${formatDate(s.valid_from)} ${s.valid_to ? `a ${formatDate(s.valid_to)}` : "em diante"}`;
      return `${range}: ${times}; ${off}.`;
    });
}

export async function loadReportItem(employeeId: number, period: ReportPeriod): Promise<ReportItem> {
  const [employee, schedules, bank] = await Promise.all([
    api<Schemas["EmployeeDetail"]>(`/employees/${employeeId}`),
    api<Schedule[]>(`/employees/${employeeId}/schedules`),
    api<Schemas["HourBankOut"]>(`/employees/${employeeId}/hour-bank`, {
      query: { date_from: period.from, date_to: period.to },
    }),
  ]);
  return { employee, schedules, bank };
}

const FILE_SAFE = /[^a-zA-Z0-9_-]+/g;

/** Gera e baixa o PDF (uma seção por funcionário). A biblioteca só é carregada ao clicar. */
export async function downloadReport(
  items: ReportItem[],
  period: ReportPeriod,
  settings: ReportSettings,
  fileLabel?: string,
): Promise<string> {
  const [{ jsPDF }, { default: autoTable }] = await Promise.all([import("jspdf"), import("jspdf-autotable")]);
  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const margin = 14;
  const width = doc.internal.pageSize.getWidth();
  const hours = (minutes: number) => (minutes ? formatMinutes(minutes) : "-");

  items.forEach((item, index) => {
    if (index > 0) doc.addPage();
    const { employee, bank } = item;
    const totals = bank.totals;

    doc.setFont("helvetica", "bold").setFontSize(15);
    doc.text(`Relatório de horas - ${employee.name}`, margin, 17);
    doc.setFont("helvetica", "normal").setFontSize(9);
    doc.text(
      `Período: ${formatDate(period.from)} a ${formatDate(period.to)}   |   Matrícula: ${employee.registration_number}`,
      margin,
      23,
    );

    // Dia a dia: horas de entrada, almoço e saída, com previstas, trabalhadas, extras e faltantes do dia.
    const punch = (d: Day, type: string) => {
      const p = d.punches.find((x) => x.type === type);
      return p ? formatTime(p.at) : "-";
    };
    // Horas a pagar = previstas (horas fixas) + extras - faltantes (BUSINESS-RULES.md §11).
    const toPay = totals.planned_minutes + totals.overtime_minutes - totals.missing_minutes;
    autoTable(doc, {
      startY: 28,
      margin: { left: margin, right: margin, bottom: 16 },
      theme: "striped",
      styles: { fontSize: 8, cellPadding: 1.5, halign: "center" },
      headStyles: { fillColor: [55, 65, 81] },
      footStyles: { fillColor: [229, 231, 235], textColor: [17, 24, 39], fontStyle: "bold" },
      columnStyles: { 0: { halign: "left", cellWidth: 30 } },
      head: [
        ["Dia", "Entrada", "Saída almoço", "Volta almoço", "Saída", "Previstas", "Trabalhadas", "Extras", "Faltantes"],
      ],
      body: reportDays(bank.days).map((d) => [
        `${weekdayOf(d.date)} ${formatDate(d.date)}`,
        punch(d, "ENTRY"),
        punch(d, "LUNCH_EXIT"),
        punch(d, "LUNCH_RETURN"),
        punch(d, "EXIT"),
        hours(d.planned_minutes),
        hours(d.worked_minutes),
        hours(d.overtime_minutes),
        hours(d.missing_minutes),
      ]),
      foot: [
        [
          { content: "Total do período", colSpan: 5, styles: { halign: "left" } },
          formatMinutes(totals.planned_minutes),
          formatMinutes(totals.worked_minutes),
          formatMinutes(totals.overtime_minutes),
          formatMinutes(totals.missing_minutes),
        ],
      ],
      showFoot: "lastPage",
    });

    // Resumo do que pagar: previstas + extras - faltantes (BUSINESS-RULES.md §11).
    const summaryWidth = 92;
    autoTable(doc, {
      startY: (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 6,
      margin: { left: width - margin - summaryWidth, right: margin, bottom: 16 },
      tableWidth: summaryWidth,
      theme: "grid",
      styles: { fontSize: 10, cellPadding: 2.2 },
      headStyles: { fillColor: [79, 70, 229] },
      columnStyles: { 0: { halign: "left" }, 1: { halign: "right", cellWidth: 28 } },
      head: [["Resumo do período", "Horas"]],
      body: [
        ["Previstas (horas fixas)", formatMinutes(totals.planned_minutes)],
        ["+ Extras", formatMinutes(totals.overtime_minutes)],
        ["- Faltantes", formatMinutes(totals.missing_minutes)],
      ],
      foot: [["= Horas a pagar", { content: formatMinutes(toPay), styles: { halign: "right" } }]],
      footStyles: { fillColor: [229, 231, 235], textColor: [17, 24, 39], fontStyle: "bold", fontSize: 11 },
      showFoot: "lastPage",
    });
  });

  const pages = doc.getNumberOfPages();
  const generated = new Date().toLocaleString("pt-BR");
  for (let page = 1; page <= pages; page++) {
    doc.setPage(page);
    doc.setFont("helvetica", "normal").setFontSize(7.5);
    const height = doc.internal.pageSize.getHeight();
    doc.text(
      `Extras e faltantes: diferença entre trabalhado e previsto, após a tolerância de ${settings.tolerance_per_mark_minutes} min por batida e ${settings.tolerance_daily_minutes} min por dia. Feriado e folga trabalhados contam inteiros como extra. Gerado em ${generated}.`,
      margin,
      height - 11,
      { maxWidth: width - 2 * margin - 18 },
    );
    doc.text(`Página ${page}/${pages}`, width - margin, height - 11, { align: "right" });
  }

  const slug = (fileLabel ?? (items.length === 1 ? items[0]?.employee.name : "todos") ?? "funcionario").replace(
    FILE_SAFE,
    "-",
  );
  const name = `relatorio-horas-${slug}-${period.from}_a_${period.to}.pdf`;
  doc.save(name);
  return name;
}

export async function loadSettings(): Promise<ReportSettings> {
  return api<ReportSettings>("/settings");
}
