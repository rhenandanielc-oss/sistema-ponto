"""Funcionário em que só o feriado conta no banco de horas (BUSINESS-RULES.md §9.4).

Uso típico: cargo de chefia, que trabalha além do horário sem receber hora extra (exceto no feriado)
e cujo horário é tratado como cumprido. Fora do feriado, todo dia vale "como previsto": saldo,
extras, horas faltantes, atrasos e faltas de dia inteiro não contam (uma falta real é lançada à
mão no banco de horas). No feriado o cálculo é o normal: o trabalhado é todo hora extra.
"""

from dataclasses import replace

from app.calculation.workday import ABSENT, HOLIDAY, NONE, DayResult

COUNTED_AS_PLANNED = "COUNTED_AS_PLANNED"


def counted_as_planned_outside_holidays(result: DayResult) -> DayResult:
    if result.day_type == HOLIDAY:
        return result
    untouched = (
        result.balance_minutes == 0
        and result.late_minutes == 0
        and result.early_leave_minutes == 0
        and result.status != ABSENT
    )
    if untouched:
        return result
    return replace(
        result,
        status=NONE if result.status == ABSENT else result.status,
        late_minutes=0,
        early_leave_minutes=0,
        missing_minutes=0,
        overtime_minutes=0,
        balance_minutes=0,
        flags=(*result.flags, COUNTED_AS_PLANNED),
    )
