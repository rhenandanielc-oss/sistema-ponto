"""Funcionário cujas horas extras só contam em feriado (BUSINESS-RULES.md §9.4).

Uso típico: cargo de chefia, que trabalha além do horário sem receber hora extra, exceto no feriado.
Fora do feriado o saldo positivo do dia é descartado; horas faltantes continuam contando.
"""

from dataclasses import replace

from app.calculation.workday import HOLIDAY, DayResult

OVERTIME_NOT_COUNTED = "OVERTIME_NOT_COUNTED"


def without_overtime_outside_holidays(result: DayResult) -> DayResult:
    if result.day_type == HOLIDAY or result.balance_minutes <= 0:
        return result
    return replace(
        result,
        overtime_minutes=0,
        balance_minutes=0,
        flags=(*result.flags, OVERTIME_NOT_COUNTED),
    )
