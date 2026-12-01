/** Relatório de horas em PDF para o contador. Nenhum cálculo de jornada aqui: só soma e organiza o que a API devolveu. */
import { api, type Schemas } from "../api/client";
import {
  DAY_STATUS_LABELS,
  DAY_TYPE_LABELS,
  FLAG_LABELS,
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
  const doc = new jsPDF({ orientation: "landscape", unit: "mm", format: "a4" });
  const margin = 12;
  const width = doc.internal.pageSize.getWidth();

  items.forEach((item, index) => {
    if (index > 0) doc.addPage();
    const { employee, schedules, bank } = item;
    const days = reportDays(bank.days);
    const over = overtimeBreakdown(bank.days);
    const totals = bank.totals;

    doc.setFont("helvetica", "bold").setFontSize(15);
    doc.text(`Relatório de horas - ${employee.name}`, margin, 15);
    doc.setFont("helvetica", "normal").setFontSize(9);
    doc.text(
      `Período: ${formatDate(period.from)} a ${formatDate(period.to)}   |   Matrícula: ${employee.registration_number}   |   Admissão: ${formatDate(employee.hire_date)}`,
      margin,
      21,
    );

    let y = 27;
    doc.setFont("helvetica", "bold").setFontSize(10);
    doc.text("Horário", margin, y);
    doc.setFont("helvetica", "normal").setFontSize(9);
    const lines = scheduleLines(schedules, period);
    if (employee.overtime_holiday_only) {
      lines.push(
        "Regra: só o feriado conta no banco de horas. Nos demais dias o horário é considerado cumprido (sem extras, faltantes ou atrasos).",
      );
    }
    for (const line of lines.length ? lines : ["Sem horário cadastrado no período."]) {
      const wrapped = doc.splitTextToSize(line, width - 2 * margin) as string[];
      y += 4.5;
      doc.text(wrapped, margin, y);
      y += (wrapped.length - 1) * 4;
    }

    y += 5;
    autoTable(doc, {
      startY: y,
      margin: { left: margin, right: margin },
      theme: "grid",
      styles: { fontSize: 8, cellPadding: 1.6, halign: "center" },
      headStyles: { fillColor: [55, 65, 81] },
      head: [
        [
          "Previstas",
          "Trabalhadas",
          "Extras (total)",
          "Extras dias comuns",
          "Extras em folga",
          "Extras em feriado",
          "Faltantes",
          "Atrasos",
          "Saídas antec.",
          "Faltas (dias)",
          "Noturnas",
        ],
      ],
      body: [
        [
          formatMinutes(totals.planned_minutes),
          formatMinutes(totals.worked_minutes),
          formatMinutes(over.total),
          formatMinutes(over.common),
          formatMinutes(over.dayOff),
          formatMinutes(over.holiday),
          formatMinutes(totals.missing_minutes),
          formatMinutes(totals.late_minutes),
          formatMinutes(totals.early_leave_minutes),
          String(totals.absences),
          formatMinutes(totals.night_minutes),
        ],
      ],
    });
    const afterTotals = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY;
    autoTable(doc, {
      startY: afterTotals + 2,
      margin: { left: margin, right: margin },
      theme: "grid",
      styles: { fontSize: 8, cellPadding: 1.6, halign: "center" },
      headStyles: { fillColor: [79, 70, 229] },
      head: [["Saldo anterior", "Saldo do período", "Lançamentos manuais", "Saldo final do banco de horas"]],
      body: [
        [
          formatMinutes(bank.opening_balance_minutes, true),
          formatMinutes(totals.balance_minutes, true),
          formatMinutes(bank.entries_minutes, true),
          formatMinutes(bank.closing_balance_minutes, true),
        ],
      ],
    });

    const punch = (d: Day, type: string) => {
      const p = d.punches.find((x) => x.type === type);
      return p ? formatTime(p.at) : "-";
    };
    autoTable(doc, {
      startY: (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 5,
      margin: { left: margin, right: margin, bottom: 14 },
      theme: "striped",
      styles: { fontSize: 7.5, cellPadding: 1.2 },
      headStyles: { fillColor: [55, 65, 81] },
      head: [
        [
          "Dia",
          "Tipo",
          "Entrada",
          "Saída almoço",
          "Volta almoço",
          "Saída",
          "Previsto",
          "Trabalhado",
          "Extra",
          "Faltante",
          "Saldo",
          "Observações",
        ],
      ],
      body: days.map((d) => [
        `${weekdayOf(d.date)} ${formatDate(d.date)}`,
        DAY_TYPE_LABELS[d.day_type] ?? d.day_type,
        punch(d, "ENTRY"),
        punch(d, "LUNCH_EXIT"),
        punch(d, "LUNCH_RETURN"),
        punch(d, "EXIT"),
        d.planned_minutes ? formatMinutes(d.planned_minutes) : "-",
        d.worked_minutes ? formatMinutes(d.worked_minutes) : "-",
        d.overtime_minutes ? formatMinutes(d.overtime_minutes) : "-",
        d.missing_minutes ? formatMinutes(d.missing_minutes) : "-",
        d.counts_for_bank ? formatMinutes(d.balance_minutes, true) : "-",
        [d.status !== "NONE" && d.status !== "OK" ? DAY_STATUS_LABELS[d.status] : "", ...d.flags.map((f) => FLAG_LABELS[f] ?? f)]
          .filter(Boolean)
          .join("; "),
      ]),
      columnStyles: { 0: { cellWidth: 26 }, 1: { cellWidth: 24 }, 11: { cellWidth: 62 } },
    });

    if (bank.entries.length > 0) {
      const ENTRY_KINDS: Record<string, string> = {
        OPENING_BALANCE: "Saldo inicial",
        COMPENSATION: "Folga compensada",
        PAYOUT: "Pagamento de horas",
        CORRECTION: "Correção",
      };
      autoTable(doc, {
        startY: (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 5,
        margin: { left: margin, right: margin, bottom: 14 },
        theme: "grid",
        styles: { fontSize: 7.5, cellPadding: 1.2 },
        headStyles: { fillColor: [79, 70, 229] },
        head: [["Data", "Lançamento manual", "Horas", "Motivo"]],
        body: bank.entries.map((e) => [
          formatDate(e.entry_date),
          ENTRY_KINDS[e.kind] ?? e.kind,
          formatMinutes(e.minutes, true),
          e.reason,
        ]),
      });
    }
  });

  const pages = doc.getNumberOfPages();
  const generated = new Date().toLocaleString("pt-BR");
  for (let page = 1; page <= pages; page++) {
    doc.setPage(page);
    doc.setFont("helvetica", "normal").setFontSize(7.5);
    const height = doc.internal.pageSize.getHeight();
    doc.text(
      `Horas calculadas pelo sistema de ponto: extras e faltantes = diferença entre trabalhado e previsto, após a tolerância de ${settings.tolerance_per_mark_minutes} min por batida e ${settings.tolerance_daily_minutes} min por dia. Feriado e folga trabalhados contam inteiros como extra. Gerado em ${generated}.`,
      margin,
      height - 8,
      { maxWidth: width - 2 * margin - 22 },
    );
    doc.text(`Página ${page}/${pages}`, width - margin, height - 8, { align: "right" });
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
