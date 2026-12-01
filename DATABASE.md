# DATABASE.md

# Modelo de Dados — PostgreSQL 16

> **Status:** §3 **implementada** (migrations `0001`, `0002`, `0004`); §4 **implementada** na Fase 2 (migration `0003`).
> §5 **implementada** na Fase 5 (migration `0005`). §6 (imutabilidade) na Fase 6 (migration `0006`).
> Este documento deve ser atualizado a cada migration.

---

## 1. Convenções

* Nomes em inglês, `snake_case`, tabelas no plural.
* Chave primária `id BIGINT GENERATED ALWAYS AS IDENTITY`.
* Todo instante é `timestamptz`. Datas de calendário (dia de jornada, feriado, vigência) são `date`.
* Durações são `integer` em **minutos**.
* Tabelas mutáveis têm `created_at` e `updated_at`.
* Enums são `text` com `CHECK`.
* Exclusão física apenas onde indicado; o padrão é desativar.
* Todas as alterações de schema via Alembic.

---

## 2. Diagrama (resumo)

```
admins ──< refresh_tokens
employees ─┬─< employee_schedules ──< employee_schedule_days
           ├─< time_records >──── devices
           ├─< time_record_adjustments
           ├─< hour_bank_entries
           ├─< biometric_templates
           └─< biometric_consents
holidays          settings          audit_logs
```

Funcionários **não** têm login: não existe vínculo entre `employees` e `admins`.

---

## 3. Tabelas — Fase 1

### admins
Únicos usuários com senha.

| Coluna | Tipo | Regras |
|---|---|---|
| id | bigint PK | |
| email | text | único (índice em `lower(email)`) |
| name | text | not null |
| password_hash | text | argon2id |
| is_active | boolean | default true |
| failed_login_count | integer | default 0 |
| locked_until | timestamptz | null |
| last_login_at | timestamptz | null |
| created_at / updated_at | timestamptz | |

O primeiro administrador é criado por comando de linha (`python -m app.cli create-admin`), nunca por migration
com senha fixa.

### refresh_tokens
| Coluna | Tipo | Regras |
|---|---|---|
| id | bigint PK | |
| admin_id | FK admins | |
| token_hash | text | SHA-256; único |
| family_id | uuid | detecção de reuso de token rotacionado |
| expires_at | timestamptz | |
| revoked_at | timestamptz | null |
| created_at | timestamptz | |
| user_agent / ip | text | |

### employees
| Coluna | Tipo | Regras |
|---|---|---|
| id | bigint PK | |
| registration_number | text | **único** (matrícula) |
| name | text | not null |
| cpf | text | único quando não nulo; 11 dígitos validados |
| hire_date | date | not null |
| termination_date | date | null; `>= hire_date` |
| status | text | `ACTIVE` / `INACTIVE` |
| payday | smallint | dia do pagamento, 1 a 31 (migration `0004`; `BUSINESS-RULES.md` §11) |
| overtime_holiday_only | boolean | default false — só o feriado conta no banco de horas (`BUSINESS-RULES.md` §9.4; migration `0012`) |
| created_at / updated_at | timestamptz | |

Índices: `lower(name)` (pesquisa), `status`.

### employee_schedules
Vigência do horário fixo do funcionário.

| Coluna | Tipo | Regras |
|---|---|---|
| id | bigint PK | |
| employee_id | FK employees | |
| valid_from | date | not null |
| valid_to | date | null = vigente; `>= valid_from` |
| weekly_day_off | boolean | default false — folga semanal em qualquer dia (`BUSINESS-RULES.md` §3.2; migration `0007`) |
| double_off_week | date | nulo — segunda-feira de uma semana com 2 folgas; as semanas seguintes alternam 1 e 2 (`BUSINESS-RULES.md` §3.2; migration `0009`) |
| created_by_admin_id | FK admins | null (criado por comando de linha) |
| created_at | timestamptz | |

Sem sobreposição por funcionário:
`EXCLUDE USING gist (employee_id WITH =, daterange(valid_from, valid_to, '[]') WITH &&)` (extensão `btree_gist`).

### employee_schedule_days
| Coluna | Tipo | Regras |
|---|---|---|
| schedule_id | FK employee_schedules (on delete cascade) | |
| weekday | smallint | 0=segunda … 6=domingo |
| start_time | time | entrada prevista |
| end_time | time | saída prevista; `end_time <= start_time` ⇒ termina no dia seguinte |
| lunch_minutes | smallint | duração prevista do almoço (padrão 60, `>= 0`); o almoço é livre, sem horário |

PK `(schedule_id, weekday)`. Dia ausente = folga. Toda vigência tem ao menos um dia.
A carga planejada é **calculada** (`saída − entrada − almoço`), não armazenada. O serviço valida turno de até 16 h e
almoço menor que o turno. Migration `0002` substituiu os antigos `lunch_start`/`lunch_end` por `lunch_minutes`.

### audit_logs
| Coluna | Tipo | Regras |
|---|---|---|
| id | bigint PK | |
| occurred_at | timestamptz | default now() |
| actor_type | text | `ADMIN` / `DEVICE` / `EMPLOYEE_FACE` / `SYSTEM` / `ANONYMOUS` |
| actor_admin_id | FK admins | null |
| actor_device_id | FK devices | null |
| actor_employee_id | FK employees | null (funcionário identificado pelo rosto) |
| action | text | ex.: `employee.update`, `auth.login_failed`, `record.rejected`, `kiosk.hour_bank_viewed` |
| entity_type / entity_id | text / bigint | |
| before / after | jsonb | sem dados sensíveis (ver `SECURITY.md`) |
| ip / user_agent / request_id | text | |

Somente INSERT: trigger recusa `UPDATE` e `DELETE` (migration `0006`, §6).
Índices: `(entity_type, entity_id)`, `occurred_at`.

### settings
`key text PK`, `value jsonb`, `updated_at`. Parâmetros configuráveis de `BUSINESS-RULES.md`
(tolerâncias, `max_shift_hours`, intervalo mínimo entre batidas, período noturno, tempo da tela do kiosk, fuso).
Alterações auditadas.

---

## 4. Tabelas — Fase 2

### devices
| Coluna | Tipo | Regras |
|---|---|---|
| id | bigint PK | |
| name | text | ex.: "Recepção" |
| token_hash | text | único; token exibido uma vez |
| is_active | boolean | |
| last_seen_at | timestamptz | |
| require_location | boolean | default false — só aceita batida perto do restaurante (`BUSINESS-RULES.md` §4.7; migration `0010`) |
| activation_hash / activation_expires_at | text / timestamptz | nulos — legado do link de uso único (não usados) |
| link_version | integer | default 0 — versão do link permanente do terminal; "Novo link" aumenta (migration `0011`) |
| created_at / updated_at | timestamptz | |

### time_records
| Coluna | Tipo | Regras |
|---|---|---|
| id | bigint PK | |
| employee_id | FK employees | |
| type | text | `ENTRY` / `LUNCH_EXIT` / `LUNCH_RETURN` / `EXIT` |
| recorded_at | timestamptz | **horário oficial** (servidor); em `ADJUSTMENT`, o horário informado |
| workday_date | date | dia de jornada (`BUSINESS-RULES.md` §4.4) |
| source | text | `KIOSK` / `ADJUSTMENT` |
| face_match_score | real | null em ajustes |
| device_id | FK devices | null em ajustes |
| ip | text | |
| voided_at | timestamptz | null — anulado por ajuste |
| voided_by_adjustment_id | FK time_record_adjustments | null |
| created_at | timestamptz | horário real de inserção |

Restrições:
* **Duplicidade:** índice único parcial `(employee_id, workday_date, type) WHERE voided_at IS NULL`.
* Índices: `(employee_id, recorded_at)`, `(workday_date)`.
* A única alteração permitida é preencher `voided_*` (serviço de ajustes) — garantido por trigger (§6).

### time_record_adjustments
| Coluna | Tipo | Regras |
|---|---|---|
| id | bigint PK | |
| employee_id | FK employees | |
| kind | text | `ADD` / `VOID` |
| record_id | FK time_records | registro criado (ADD) ou anulado (VOID) |
| reason | text | not null, mínimo 10 caracteres |
| created_by_admin_id | FK admins | not null |
| created_at | timestamptz | |

### holidays
| Coluna | Tipo | Regras |
|---|---|---|
| id | bigint PK | |
| date | date | |
| name | text | |
| recurring | boolean | repete todo ano no mesmo dia/mês |

### hour_bank_entries
| Coluna | Tipo | Regras |
|---|---|---|
| id | bigint PK | |
| employee_id | FK employees | |
| entry_date | date | |
| minutes | integer | ≠ 0 (positivo = crédito, negativo = débito) |
| kind | text | `OPENING_BALANCE` / `COMPENSATION` / `PAYOUT` / `CORRECTION` |
| reason | text | not null |
| created_by_admin_id | FK admins | |
| created_at | timestamptz | |

Imutável (trigger, §6): correção = novo lançamento compensatório.

### Resultados de cálculo
**Decisão:** na v1 os resultados diários **não são persistidos** — são calculados sob demanda a partir dos registros.
Medido na Fase 6 (`DEPLOY.md` §9): suficiente para centenas de funcionários. Para milhares, adicionar cache
`daily_summaries` invalidado por ajuste/feriado/horário.

---

## 5. Tabelas — Fase 5 (biometria)

Detalhes em `BIOMETRICS.md`. Migration `0005`.

### biometric_consents
`id`, `employee_id`, `term_version`, `granted_at`, `revoked_at`, `recorded_by_admin_id`.
Índice único parcial: no máximo um consentimento vigente (`revoked_at IS NULL`) por funcionário.

### biometric_templates
| Coluna | Tipo | Regras |
|---|---|---|
| id | bigint PK | |
| employee_id | FK employees | |
| model_version | text | ex.: `sface-2021dec`; templates de modelos diferentes não são comparáveis |
| ciphertext | bytea | embedding float32 (128) cifrado com AES-256-GCM; id do funcionário como dado associado |
| nonce | bytea | 12 bytes aleatórios |
| key_id | text | identifica a chave (`BIOMETRIC_KEY_ID`) |
| quality_score | real | informativo |
| created_at | timestamptz | |
| deleted_at | timestamptz | exclusão lógica imediata; expurgo físico após 30 dias (`purge-biometrics`) |

Índice parcial `(employee_id) WHERE deleted_at IS NULL`. **Nunca** existe coluna de imagem facial.

### kiosk_identifications
Token de identificação emitido após o reconhecimento facial.

| Coluna | Tipo | Regras |
|---|---|---|
| id | bigint PK | |
| token_hash | text | SHA-256 do token; único |
| employee_id | FK employees | funcionário reconhecido |
| device_id | FK devices | só vale neste terminal |
| score | real | similaridade do reconhecimento (copiada para a batida) |
| expires_at | timestamptz | criação + 60 s |
| used_at | timestamptz | preenchido quando uma batida consome o token |
| created_at | timestamptz | |

---

## 6. Imutabilidade do histórico — Fase 6

Migration `0006`. Triggers `BEFORE UPDATE OR DELETE` levantam erro (`insufficient_privilege`):

| Tabela | Regra |
|---|---|
| `audit_logs` | sem `UPDATE` e sem `DELETE` |
| `time_record_adjustments` | sem `UPDATE` e sem `DELETE` |
| `hour_bank_entries` | sem `UPDATE` e sem `DELETE` |
| `time_records` | sem `DELETE`; `UPDATE` só para anular (preencher `voided_at` e `voided_by_adjustment_id` de uma batida ainda não anulada, sem mudar nenhuma outra coluna) |

`TRUNCATE` não é bloqueado (usado só pelos testes). Limpezas automáticas (`maintenance`) apagam apenas
`biometric_templates` expurgáveis, `kiosk_identifications` e `refresh_tokens` vencidos há mais de 7 dias.

---

## 7. Consumo do funcionário — migration `0008`

Regras em `BUSINESS-RULES.md` §12. Valores em centavos.

### consumption_items
| Coluna | Tipo | Regras |
|---|---|---|
| id | bigint PK | |
| name | text | único (índice em `lower(name)`) |
| price_cents | integer | `> 0` |
| is_active | boolean | default true |
| created_at / updated_at | timestamptz | |

### consumption_entries
| Coluna | Tipo | Regras |
|---|---|---|
| id | bigint PK | |
| employee_id | FK employees | |
| entry_date | date | data do consumo (define o ciclo de pagamento) |
| item_id | FK consumption_items | null em consumo avulso |
| description | text | nome do item no momento do lançamento |
| quantity | integer | `> 0` |
| unit_price_cents | integer | `> 0`; copiado do item |
| created_by_admin_id | FK admins | not null |
| created_at | timestamptz | |
| canceled_at / canceled_by_admin_id / cancel_reason | | cancelamento; `canceled_at` e `cancel_reason` juntos |

Índice `(employee_id, entry_date)`. Lançamentos não são apagados.
