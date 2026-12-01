"""Cálculo por período e banco de horas (BUSINESS-RULES.md §5 e §9)."""

from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date, timedelta
from typing import Literal

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.calculation.overtime_policy import counted_as_planned_outside_holidays
from app.calculation.records import Punch
from app.calculation.weekly_day_off import calculate_days, week_start
from app.calculation.workday import ABSENT, INCOMPLETE, DayInput, DayResult, Rules
from app.core.clock import now_utc
from app.core.errors import AppError
from app.models import Employee, Holiday, HourBankEntry, TimeRecord
from app.schemas.timekeeping import HourBankEntryIn
from app.services import audit, employee_service, holiday_service, settings_service
from app.services.record_service import load_schedules

MAX_PERIOD_DAYS = 366


@dataclass(frozen=True)
class Totals:
    planned_minutes: int = 0
    worked_minutes: int = 0
    late_minutes: int = 0
    early_leave_minutes: int = 0
    missing_minutes: int = 0
    overtime_minutes: int = 0
    night_minutes: int = 0
    balance_minutes: int = 0
    absences: int = 0
    incomplete_days: int = 0


@dataclass(frozen=True)
class HourBank:
    days: list[DayResult]
    totals: Totals
    opening_balance_minutes: int
    entries: list[HourBankEntry]
    entries_minutes: int
    closing_balance_minutes: int


def validate_period(date_from: date, date_to: date) -> None:
    if date_from > date_to:
        raise AppError(
            422, "VALIDATION_ERROR", "A data inicial deve ser anterior ou igual à final."
        )
    if (date_to - date_from).days + 1 > MAX_PERIOD_DAYS:
        raise AppError(422, "VALIDATION_ERROR", f"O período máximo é de {MAX_PERIOD_DAYS} dias.")


@dataclass(frozen=True)
class CalcContext:
    """Configurações e feriados carregados uma vez e reaproveitados por vários funcionários."""

    rules: Rules
    holidays: Sequence[Holiday]
    tracking_start: date | None = None


def load_context(db: Session) -> CalcContext:
    company = settings_service.load(db)
    return CalcContext(
        rules=settings_service.rules(company),
        holidays=db.scalars(select(Holiday)).all(),
        tracking_start=company.tracking_start_date,
    )


def _calculate(
    db: Session,
    employee: Employee,
    date_from: date,
    date_to: date,
    ctx: CalcContext | None = None,
) -> list[DayResult]:
    """Resultado diário de `date_from` a `date_to`, inclusive. Sem limite de período (interno)."""
    ctx = ctx or load_context(db)
    rules = ctx.rules
    table = load_schedules(db, employee.id)
    # A folga semanal depende da semana inteira: o cálculo começa na segunda-feira e enxerga
    # até 6 dias depois do fim do período (BUSINESS-RULES.md §3.2).
    requested_from, date_from = date_from, week_start(date_from)
    holidays = holiday_service.expand(ctx.holidays, date_from, date_to + timedelta(days=6))
    punches: dict[date, list[Punch]] = defaultdict(list)
    for record in db.scalars(
        select(TimeRecord).where(
            TimeRecord.employee_id == employee.id,
            TimeRecord.voided_at.is_(None),
            TimeRecord.workday_date >= date_from,
            TimeRecord.workday_date <= date_to,
        )
    ):
        punches[record.workday_date].append(Punch(record.type, record.recorded_at))

    def employed(day: date) -> bool:
        return employee.hire_date <= day and (
            employee.termination_date is None or day <= employee.termination_date
        )

    tracking_start = ctx.tracking_start

    def tracked(day: date) -> bool:
        return tracking_start is None or day >= tracking_start

    def rotating(day: date) -> bool:
        schedule = table.vigente(day)
        return schedule is not None and schedule.weekly_day_off

    def is_candidate_day(day: date) -> bool:
        return (
            employed(day)
            and tracked(day)
            and day not in holidays
            and table.day_schedule(day) is not None
            and rotating(day)
        )

    def quota(day: date) -> int:
        schedule = table.vigente(day)
        anchor = schedule.double_off_week if schedule is not None else None
        if anchor is None:
            return 1
        weeks = (week_start(day) - anchor).days // 7
        return 2 if weeks % 2 == 0 else 1

    inputs = []
    day = date_from
    while day <= date_to:
        inputs.append(
            DayInput(
                day=day,
                schedule=table.day_schedule(day),
                employed=employed(day),
                holiday=day in holidays,
                punches=tuple(punches.get(day, ())),
                tracked=tracked(day),
            )
        )
        day += timedelta(days=1)
    results = calculate_days(inputs, rules, now_utc(), rotating, is_candidate_day, quota)
    if employee.overtime_holiday_only:
        results = [counted_as_planned_outside_holidays(r) for r in results]
    return [r for r in results if r.day >= requested_from]


def _totals(days: list[DayResult]) -> Totals:
    return Totals(
        planned_minutes=sum(d.planned_minutes for d in days),
        worked_minutes=sum(d.worked_minutes for d in days),
        late_minutes=sum(d.late_minutes for d in days),
        early_leave_minutes=sum(d.early_leave_minutes for d in days),
        missing_minutes=sum(d.missing_minutes for d in days if d.counts_for_bank),
        overtime_minutes=sum(d.overtime_minutes for d in days if d.counts_for_bank),
        night_minutes=sum(d.night_minutes for d in days),
        balance_minutes=sum(d.balance_minutes for d in days if d.counts_for_bank),
        absences=sum(1 for d in days if d.status == ABSENT),
        incomplete_days=sum(1 for d in days if d.status == INCOMPLETE),
    )


def period_totals(
    db: Session,
    employee: Employee,
    date_from: date,
    date_to: date,
    ctx: CalcContext | None = None,
) -> Totals:
    """Totais de um período, sem o limite de 366 dias (uso interno, ex.: ciclo de pagamento)."""
    return _totals(_calculate(db, employee, date_from, date_to, ctx))


def workdays(
    db: Session, employee_id: int, date_from: date, date_to: date
) -> tuple[list[DayResult], Totals]:
    validate_period(date_from, date_to)
    employee = employee_service.get(db, employee_id)
    days = _calculate(db, employee, date_from, date_to)
    return days, _totals(days)


def hour_bank(
    db: Session,
    employee_id: int,
    date_from: date,
    date_to: date,
    *,
    employee: Employee | None = None,
    ctx: CalcContext | None = None,
) -> HourBank:
    validate_period(date_from, date_to)
    employee = employee or employee_service.get(db, employee_id)

    # Saldo anterior: todos os dias desde a admissão até a véspera do período + lançamentos.
    # Um único cálculo cobre a admissão até o fim do período e é dividido na data inicial.
    start = min(employee.hire_date, date_from)
    all_days = _calculate(db, employee, start, date_to, ctx)
    opening_days = [d for d in all_days if d.day < date_from]
    days = [d for d in all_days if d.day >= date_from]
    all_entries = db.scalars(
        select(HourBankEntry)
        .where(HourBankEntry.employee_id == employee.id, HourBankEntry.entry_date <= date_to)
        .order_by(HourBankEntry.entry_date, HourBankEntry.id)
    ).all()
    before = [e for e in all_entries if e.entry_date < date_from]
    within = [e for e in all_entries if e.entry_date >= date_from]

    opening = sum(d.balance_minutes for d in opening_days if d.counts_for_bank) + sum(
        e.minutes for e in before
    )
    totals = _totals(days)
    entries_minutes = sum(e.minutes for e in within)
    return HourBank(
        days=days,
        totals=totals,
        opening_balance_minutes=opening,
        entries=list(within),
        entries_minutes=entries_minutes,
        closing_balance_minutes=opening + totals.balance_minutes + entries_minutes,
    )


def list_entries(db: Session, employee_id: int) -> list[HourBankEntry]:
    employee_service.get(db, employee_id)
    return list(
        db.scalars(
            select(HourBankEntry)
            .where(HourBankEntry.employee_id == employee_id)
            .order_by(HourBankEntry.entry_date, HourBankEntry.id)
        ).all()
    )


def add_entry(
    db: Session, employee_id: int, data: HourBankEntryIn, actor: audit.Actor
) -> HourBankEntry:
    employee_service.get(db, employee_id)
    if actor.admin_id is None:
        raise AppError(403, "FORBIDDEN", "Somente administradores fazem lançamentos.")
    entry = HourBankEntry(
        employee_id=employee_id,
        entry_date=data.entry_date,
        minutes=data.minutes,
        kind=data.kind,
        reason=data.reason,
        created_by_admin_id=actor.admin_id,
    )
    db.add(entry)
    db.flush()
    audit.record(
        db,
        actor=actor,
        action="hour_bank.entry_create",
        entity_type="employee",
        entity_id=employee_id,
        after={
            "entry_id": entry.id,
            "entry_date": data.entry_date,
            "minutes": data.minutes,
            "kind": data.kind,
            "reason": data.reason,
        },
    )
    db.commit()
    return entry


RESET_REASON = "Banco de horas zerado pelo administrador"


def reset_balance(
    db: Session, employee_id: int, reset_date: date, reason: str | None, actor: audit.Actor
) -> HourBankEntry:
    """Zera o saldo acumulado até `reset_date` com um lançamento de correção (BUSINESS-RULES §9.3).

    Não apaga nada: o histórico continua igual e o lançamento fica registrado e auditado.
    """
    balance = hour_bank(db, employee_id, reset_date, reset_date).closing_balance_minutes
    if balance == 0:
        raise AppError(409, "CONFLICT", "O saldo do banco de horas já está zerado nesta data.")
    return add_entry(
        db,
        employee_id,
        HourBankEntryIn(
            entry_date=reset_date,
            minutes=-balance,
            kind="CORRECTION",
            reason=reason or f"{RESET_REASON} (saldo anterior {balance:+d} min)",
        ),
        actor,
    )


def summary(
    db: Session,
    *,
    date_from: date,
    date_to: date,
    q: str | None,
    status: Literal["ACTIVE", "INACTIVE"] | None,
    page: int,
    page_size: int,
) -> tuple[list[tuple[Employee, HourBank]], int]:
    """Banco de horas de todos os funcionários no período (paginado por funcionário)."""
    validate_period(date_from, date_to)
    employees, total = employee_service.list_employees(
        db, q=q, status=status, sort="name", page=page, page_size=page_size
    )
    ctx = load_context(db)
    return [
        (e, hour_bank(db, e.id, date_from, date_to, employee=e, ctx=ctx)) for e in employees
    ], total
