/**
 * Автосинхронизация Точки через JWT Bearer-токен (TOCHKA_JWT_TOKEN).
 *
 * Логика полностью соответствует рабочему скрипту scripts/sync_incremental.mjs:
 *   1. GET /accounts — список счетов; myNums для isOwn-фильтра.
 *   2. GET /accounts/{id}/balances — обновляем funds.balance по tochka_account_id
 *      (используем ClosingAvailable, как в скрипте).
 *   3. POST /statements + GET poll до Ready (cap 30 попыток × 2 с).
 *      GET-ответ: Data.Statement — МАССИВ; статус и операции из [0].
 *   4. Фильтруем isOwn (внутренние переводы → пропустить).
 *   5. INSERT ON CONFLICT DO NOTHING (external_id = 'tochka_' + transactionId).
 *      Доходы: isLoan → pnl_category='loan', Продамус/НКО → категория по паттерну.
 *      Расходы: pnl_category=NULL, needs_classification=true, needs_review=true.
 *   6. classifyTransactions — новые расходы с pnl_category IS NULL;
 *      UPDATE pnl_category/is_personal/classifier_confidence/needs_review.
 *      При сбое классификатора — не падать, операции остаются needs_review=true.
 *
 * Все запросы к БД ПОСЛЕДОВАТЕЛЬНО (pgBouncer transaction mode).
 * Логируются только метаданные (added/balancesUpdated/classified) — без текстов операций.
 */

import { z } from 'zod';
import { config } from '../../config.js';
import { sql } from '../../db/client.js';
import { childLogger } from '../../utils/logger.js';
import { toKopecks } from '../../utils/money.js';
import { classifyTransactions, type TxToClassify } from '../transactionClassifier.js';
import { fetchAndStoreFxRates } from '../cbr.js';
import { Agent, fetch as undiciFetch } from 'undici';
import { TOCHKA_CA } from './tochkaCa.js';

const log = childLogger({ handler: 'tochkaSync' });

// ── Константы ──────────────────────────────────────────────────────────────

const API_BASE = 'https://enter.tochka.com/uapi/open-banking/v1.0';

// Точка перешла на сертификат российского корневого CA (Минцифры), которому
// Node/Vercel не доверяют по умолчанию → TLS падал с «fetch failed». Свой
// dispatcher с этим CA — ТОЛЬКО для запросов к Точке (проверка сертификата
// остаётся включённой, просто расширяем список доверенных корней).
const tochkaDispatcher = new Agent({ connect: { ca: TOCHKA_CA } });

/** fetch к Точке через dispatcher с российским CA. */
type FetchWithDispatcher = RequestInit & { dispatcher?: unknown };
// fetch берём из ТОГО ЖЕ undici, что и Agent: глобальный fetch Node 24 (Vercel)
// несовместим с dispatcher из undici 5 → «fetch failed: invalid onError method».
function tochkaFetch(url: string, init: FetchWithDispatcher): Promise<Response> {
  return undiciFetch(url, { ...init, dispatcher: tochkaDispatcher } as unknown as Parameters<typeof undiciFetch>[1]) as unknown as Promise<Response>;
}
const MY_INN = '231149826704';

/** UUID ИП Карина Еремян (счета Точки с префиксом 40802). */
const ENTITY_IP_ID = '8355ee9e-11ed-4e73-8bcd-2dc0ff3c8068';
/** UUID ООО Ассургина (счета Точки с префиксом 40702). */
const ENTITY_OOO_ID = 'ce729bf9-649c-41c5-bbfd-ed0fb785c45d';
/** UUID направления ДПО (доходы ИП). */
const DIRECTION_DPO_ID = 'b17eb69e-4bd3-441f-8a0c-57734d56840c';
/** UUID направления Метанойя (доходы ООО). */
const DIRECTION_METANOIA_ID = 'ac773f21-0f0d-4772-8baf-15cac941c122';

/**
 * Доп-счёт ИП = карта Натальи Скрипниковой. Модель (по просьбе владельца):
 * — ПЕРЕВОД на эту карту = расход ФОТ (зарплата Наташи), фиксируем сразу.
 * — ЛИЧНЫЕ ТРАТЫ с самой карты НЕ тянем и не показываем (её лимит, не наш учёт).
 * Поэтому выписку доп-счёта в синке пропускаем целиком, а перевод ей ловим на
 * счёте-отправителе (Debit с получателем = этот номер). Сравнение — по номеру.
 */
const NATASHA_CARD_ACCOUNT = '40802810420000644796';

/** ООО — счёт с префиксом 40702; иначе ИП. Возвращает entity+direction для дохода. */
function entityForAccount(accountId: string): { entityId: string; incomeDirectionId: string } {
  const num = accountId.split('/')[0] ?? '';
  return num.startsWith('40702')
    ? { entityId: ENTITY_OOO_ID, incomeDirectionId: DIRECTION_METANOIA_ID }
    : { entityId: ENTITY_IP_ID, incomeDirectionId: DIRECTION_DPO_ID };
}

const STATEMENT_POLL_MAX = 30;
const STATEMENT_POLL_INTERVAL_MS = 2000;

/** Окно синхронизации: 14 дней назад в МСК. */
const SYNC_DAYS_BACK = 14;

// ── Публичный результат ────────────────────────────────────────────────────

export interface SyncTochkaResult {
  added: number;
  balancesUpdated: number;
  classified: number;
  dateTo: string;
}

// ── Zod-схемы ─────────────────────────────────────────────────────────────

/**
 * Один счёт из GET /accounts.
 * Используем accountId и ИНН из AccountId (для isOwn-проверки).
 */
const AccountSchema = z.object({
  accountId: z.string(),
  // Точка: accountId = "<номер>/<БИК>" или просто "<номер>"
});

const AccountsResponseSchema = z.object({
  Data: z.object({
    Account: z.array(AccountSchema).default([]),
  }),
});

/**
 * Баланс счёта из GET /accounts/{id}/balances.
 * Используем ClosingAvailable (как в скрипте).
 */
const BalanceItemSchema = z.object({
  Amount: z.object({
    amount: z.union([z.string(), z.number()]),
    currency: z.string().default('RUB'),
  }),
  type: z.string(),
});

const BalancesResponseSchema = z.object({
  Data: z.object({
    Balance: z.array(BalanceItemSchema).default([]),
  }),
});

/** Сторона транзакции (контрагент). */
const PartySchema = z.object({
  name: z.string().optional(),
  inn: z.string().optional(),
}).optional();

/** Реквизиты счёта контрагента. */
const AccountIdentificationSchema = z.object({
  identification: z.string().optional(),
}).optional();

/**
 * Одна операция в выписке.
 * Поля соответствуют реальному ответу Точки (Open Banking UK),
 * сверено со скриптом sync_incremental.mjs.
 */
const TxSchema = z.object({
  transactionId: z.string(),
  creditDebitIndicator: z.enum(['Credit', 'Debit']),
  Amount: z.object({
    amount: z.union([z.string(), z.number()]),
    currency: z.string().default('RUB'),
  }).optional(),
  // documentProcessDate — поле Точки (есть в скрипте); bookingDateTime — запасной
  documentProcessDate: z.string().optional(),
  bookingDateTime: z.string().optional(),
  description: z.string().optional().nullable(),
  DebtorParty: PartySchema,
  CreditorParty: PartySchema,
  DebtorAccount: AccountIdentificationSchema,
  CreditorAccount: AccountIdentificationSchema,
  // Банк получателя/плательщика: identification = БИК (RU.CBR.BIK).
  CreditorAgent: AccountIdentificationSchema.optional(),
  DebtorAgent: AccountIdentificationSchema.optional(),
});

type TxItem = z.infer<typeof TxSchema>;

/**
 * GET /accounts/{id}/statements/{sid}.
 * Data.Statement — МАССИВ (как в скрипте). Берём [0].
 */
const StatementPollResponseSchema = z.object({
  Data: z.object({
    Statement: z.array(
      z.object({
        status: z.string(),
        Transaction: z.array(TxSchema).default([]),
      })
    ).default([]),
  }),
});

/** POST /statements response. */
const StatementInitResponseSchema = z.object({
  Data: z.object({
    Statement: z.union([
      // Точка возвращает объект с statementId
      z.object({ statementId: z.string(), status: z.string().optional() }),
      // На случай если массив
      z.array(z.object({ statementId: z.string(), status: z.string().optional() })),
    ]),
  }),
});

// ── Вспомогательные функции ────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** МСК-дата (UTC+3) в формате YYYY-MM-DD. */
function mskDateString(offsetDays = 0): string {
  const ms = Date.now() + 3 * 3600_000 + offsetDays * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Проверяет, является ли транзакция внутренней (собственные средства).
 * Логика из скрипта: ИНН контрагента совпадает с MY_INN, или
 * назначение содержит «собственных средств», или номер счёта контрагента
 * входит в наш набор номеров (myNums).
 */
function isOwn(tx: TxItem, myNums: Set<string>): boolean {
  const isCredit = tx.creditDebitIndicator === 'Credit';
  const party = isCredit ? tx.DebtorParty : tx.CreditorParty;
  const accountPart = isCredit
    ? tx.DebtorAccount?.identification
    : tx.CreditorAccount?.identification;

  if (party?.inn === MY_INN) return true;
  if (/собственных средств/i.test(tx.description ?? '')) return true;

  const accNum = (accountPart ?? '').split('/')[0] ?? '';
  if (accNum.length > 0 && myNums.has(accNum)) return true;

  return false;
}

/**
 * Проверяет, является ли ПРИХОД займом (деньги, которые бизнес взял в долг),
 * а не выручкой. ВАЖНО (бухгалтерия, 13.07.2026): «Фреш Кредит» — это НЕ заём,
 * а выручка: клиент купил в рассрочку через Фреш Кредит, а они переводят нам
 * полную сумму покупки. Поэтому такие приходы = обычный доход (pnl_category=NULL),
 * а не 'loan'. Реальных займов-приходов сейчас нет — функция возвращает false;
 * если появятся, добавить сюда точный паттерн контрагента-кредитора.
 */
function isLoan(_name: string | null | undefined): boolean {
  return false;
}

/**
 * Достаёт реальную дату операции из назначения платежа Точки.
 * Формат: «…дата операции:03/07/2026 19:33(МСК)…» → '2026-07-03'.
 * Нужна для карточных покупок: дата операции ≠ дата проводки в выписке.
 * Возвращает null, если в назначении даты операции нет.
 */
function extractOperationDate(desc: string): string | null {
  const m = /дата\s*операции[:\s]*(\d{2})\/(\d{2})\/(\d{4})/i.exec(desc);
  if (!m) return null;
  const dd = m[1]!, mm = m[2]!, yyyy = m[3]!;
  // Санити: месяц 01-12, день 01-31.
  if (Number(mm) < 1 || Number(mm) > 12 || Number(dd) < 1 || Number(dd) > 31) return null;
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Детерминированно определяет статью комиссии по назначению расхода Точки.
 * (Бухгалтерия, 14.07.2026): комиссии разносим по двум статьям —
 *   bank_services  — «Фин.услуги»: банковское обслуживание/РКО, тарифный пакет,
 *                    лицензия ПК «Сервис Точка», комиссия по зарплатному проекту;
 *   payment_commission — «Комиссии»: эквайринг/приём оплат.
 * Возвращает null, если операция не похожа на комиссию (уйдёт в классификатор).
 */
function detectFeeCategory(desc: string): string | null {
  const d = desc.toLowerCase();
  if (
    /тариф\S*\s*пакет|пк\s*сервис\s*точк|лицензионного вознаграждения за использование базовой лицензии|расчетно-кассов|зарплатн\S*\s*проект|за ведение сч/.test(d)
  ) {
    return 'bank_services';
  }
  if (/эквайринг|комисси\S*\s*за\s*при[её]м|комисси\S*\s*платежн/.test(d)) {
    return 'payment_commission';
  }
  return null;
}

/** Возвращает номер счёта (часть до '/') из accountId. */
function accountNumber(accountId: string): string {
  return accountId.split('/')[0] ?? accountId;
}

// ── HTTP-обёртка ───────────────────────────────────────────────────────────

async function apiGet(path: string, token: string): Promise<unknown> {
  const url = `${API_BASE}${path}`;
  const res = await tochkaFetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
  });
  if (!res.ok) {
    throw new Error(`Tochka GET ${path} → HTTP ${res.status}`);
  }
  return (await res.json()) as unknown;
}

async function apiPost(path: string, body: unknown, token: string): Promise<unknown> {
  const url = `${API_BASE}${path}`;
  const res = await tochkaFetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Tochka POST ${path} → HTTP ${res.status}`);
  }
  return (await res.json()) as unknown;
}

// ── Шаг 1: получить счета ─────────────────────────────────────────────────

async function fetchAccounts(token: string): Promise<string[]> {
  const raw = await apiGet('/accounts', token);
  const parsed = AccountsResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Tochka accounts schema error: ${parsed.error.message}`);
  }
  return parsed.data.Data.Account.map((a) => a.accountId);
}

// ── Шаг 2: обновить баланс фонда ─────────────────────────────────────────

async function syncFundBalance(accountId: string, token: string): Promise<boolean> {
  let raw: unknown;
  try {
    raw = await apiGet(`/accounts/${encodeURIComponent(accountId)}/balances`, token);
  } catch (err) {
    log.warn(
      { handler: 'tochkaSync', account_id: accountId, err: String(err) },
      'tochka_balance_fetch_failed'
    );
    return false;
  }

  const parsed = BalancesResponseSchema.safeParse(raw);
  if (!parsed.success) return false;

  const balances = parsed.data.Data.Balance;
  const closingAvail = balances.find((b) => b.type === 'ClosingAvailable');
  if (closingAvail === undefined) return false;

  let kop: bigint;
  try {
    kop = toKopecks(closingAvail.Amount.amount);
  } catch {
    return false;
  }

  // Деньги в обработке: Точка отдаёт Expected (сумма незавершённых операций).
  // ClosingAvailable = OpeningAvailable − Expected, поэтому направление берём по
  // знаку (Closing − Opening): если остаток уменьшился → расход в обработке (<0).
  let processing = 0n;
  const expected = balances.find((b) => b.type === 'Expected');
  const opening = balances.find((b) => b.type === 'OpeningAvailable');
  if (expected !== undefined) {
    try {
      const exp = toKopecks(expected.Amount.amount);
      if (exp !== 0n) {
        const open = opening !== undefined ? toKopecks(opening.Amount.amount) : kop;
        // kop (Closing) < open (Opening) → деньги уходят → расход в обработке (<0).
        processing = kop < open ? -exp : exp;
      }
    } catch {
      processing = 0n;
    }
  }

  const updated = await sql<{ id: string }[]>`
    UPDATE funds
    SET balance = ${kop}, processing_kopecks = ${processing}, updated_at = NOW()
    WHERE tochka_account_id = ${accountId}
      AND deleted_at IS NULL
    RETURNING id
  `;

  return updated.length > 0;
}

// ── Шаг 3: выписка (init + poll) ─────────────────────────────────────────

async function fetchStatementTransactions(
  accountId: string,
  startDate: string,
  endDate: string,
  token: string
): Promise<TxItem[] | null> {
  // 3a. Инициировать выписку
  const initRaw = await apiPost(
    '/statements',
    {
      Data: {
        Statement: {
          accountId,
          startDateTime: startDate,
          endDateTime: endDate,
        },
      },
    },
    token
  );

  const initParsed = StatementInitResponseSchema.safeParse(initRaw);
  if (!initParsed.success) {
    throw new Error(`Tochka statement init schema error: ${initParsed.error.message}`);
  }

  const stmtData = initParsed.data.Data.Statement;
  const statementId = Array.isArray(stmtData)
    ? stmtData[0]?.statementId
    : stmtData.statementId;

  if (statementId === undefined) {
    throw new Error(`Tochka statement init: no statementId in response`);
  }

  log.info(
    { handler: 'tochkaSync', account_id: accountId, statement_id: statementId },
    'tochka_statement_initiated'
  );

  // 3b. Поллинг до статуса Ready
  const pollPath = `/accounts/${encodeURIComponent(accountId)}/statements/${encodeURIComponent(statementId)}`;

  for (let attempt = 0; attempt < STATEMENT_POLL_MAX; attempt++) {
    if (attempt > 0) {
      await sleep(STATEMENT_POLL_INTERVAL_MS);
    }

    const pollRaw = await apiGet(pollPath, token);
    const pollParsed = StatementPollResponseSchema.safeParse(pollRaw);
    if (!pollParsed.success) {
      throw new Error(`Tochka statement poll schema error: ${pollParsed.error.message}`);
    }

    const stmtArr = pollParsed.data.Data.Statement;
    const first = stmtArr[0];

    log.info(
      {
        handler: 'tochkaSync',
        account_id: accountId,
        attempt: attempt + 1,
        status: first?.status ?? 'unknown',
      },
      'tochka_statement_poll'
    );

    if (first?.status === 'Ready') {
      return first.Transaction;
    }
  }

  log.warn(
    { handler: 'tochkaSync', account_id: accountId, max_attempts: STATEMENT_POLL_MAX },
    'tochka_statement_not_ready'
  );
  return null; // выписка не готова — пропускаем счёт
}

// ── Шаг 4+5: вставка операций ─────────────────────────────────────────────

/** Результат вставки одной операции. */
interface InsertResult {
  id: string;
  flowType: 'income' | 'expense';
  wasInserted: boolean;
}

async function insertTransaction(
  tx: TxItem,
  today: string,
  sourceId: string,
  createdBy: bigint,
  accountId: string
): Promise<InsertResult> {
  const isCredit = tx.creditDebitIndicator === 'Credit';
  const flowType: 'income' | 'expense' = isCredit ? 'income' : 'expense';
  // Юрлицо и направление определяем по счёту: 40702 → ООО/Метанойя, иначе ИП/ДПО.
  const { entityId, incomeDirectionId } = entityForAccount(accountId);

  // Сумма
  const rubStr = tx.Amount?.amount ?? '0';
  const rub = Number(rubStr);
  if (!(rub > 0)) {
    return { id: '', flowType, wasInserted: false };
  }
  const kop = BigInt(Math.round(rub * 100));

  // Комиссия эквайринга: в приходных зачислениях по терминалу банк указывает
  // СПРАВОЧНО удержанную комиссию («…Справочно: сумма комиссии 1579.9 руб.…»).
  // Модель как у Продамуса: доход = ВАЛОВЫЙ (зачисление + комиссия), а комиссию
  // проводим отдельным расходом payment_commission — чтобы видеть валовую выручку
  // (для расчёта ЗП) и уплаченную комиссию. Зачисления по QR/СБП и прямые B2B
  // комиссию справочно не содержат — остаются как есть (income = зачисление).
  let commissionKop = 0n;
  if (isCredit) {
    const m = /Справочно:\s*сумма комиссии\s*(\d+(?:[.,]\d+)?)\s*руб/i.exec(tx.description ?? '');
    if (m?.[1]) {
      const cRub = Number(m[1].replace(',', '.'));
      if (cRub > 0) commissionKop = BigInt(Math.round(cRub * 100));
    }
  }
  const incomeKop = kop + commissionKop; // валовый доход (зачисление + комиссия)

  // Дата операции. ВАЖНО (бухгалтерия, 14.07.2026): карточные покупки в Точке
  // проходят по ДАТЕ ОПЕРАЦИИ (когда списалось с карты), а в выписке дата
  // проводки/зачисления может быть на несколько дней позже (банк проводит
  // пакетом). Приложение Точки показывает дату операции — берём её в приоритете.
  // Реальная дата лежит в назначении: «…дата операции:03/07/2026 19:33(МСК)…».
  const opDate = extractOperationDate(tx.description ?? '');
  const dateRaw = tx.documentProcessDate ?? tx.bookingDateTime;
  const occurredAt =
    opDate ?? (dateRaw ? (dateRaw.length >= 10 ? dateRaw.slice(0, 10) : today) : today);
  const occTs = `${occurredAt}T12:00:00Z`;

  // Контрагент
  const who = ((isCredit ? tx.DebtorParty?.name : tx.CreditorParty?.name) ?? '').slice(0, 200);
  const desc = (tx.description ?? '').slice(0, 300);
  const externalId = `tochka_${tx.transactionId}`;

  // Категория дохода и pnl_category (логика из скрипта)
  let pnlCategory: string | null = null;
  let catCode: string;
  let needsClassification: boolean;
  let needsReview: boolean;

  if (isCredit) {
    const loan = isLoan(who);
    if (loan) {
      pnlCategory = 'loan';
      catCode = 'other_income';
    } else if (/продамус/i.test(who)) {
      catCode = 'prodamus_course';
    } else if (/платежи и расч/i.test(who)) {
      catCode = 'prodamus_club';
    } else {
      catCode = 'other_income';
    }
    needsClassification = false;
    needsReview = false;
  } else {
    // Расход. Банковское обслуживание/эквайринг определяем детерминированно по
    // назначению (не гоняем через ИИ) — иначе банковское обслуживание уезжает в
    // «Подписки», а комиссия эквайринга — в «Прочее».
    const fee = detectFeeCategory(desc);
    if (fee !== null) {
      pnlCategory = fee;
      catCode = 'other_expense';
      needsClassification = false;
      needsReview = false;
    } else {
      // pnl_category будет назначена классификатором после вставки
      catCode = 'other_expense';
      pnlCategory = null;
      needsClassification = true;
      needsReview = true;
    }
  }

  // Перевод НА карту Наташи (Debit, получатель = доп-счёт ИП) → ФОТ (её ЗП),
  // без жёлтого флага. Личные траты с самой карты не тянем вовсе (см. цикл синка).
  let counterpartyOut = who;
  let descOut = desc;
  const creditorNum = (tx.CreditorAccount?.identification ?? '').split('/')[0] ?? '';
  if (!isCredit && creditorNum === NATASHA_CARD_ACCOUNT) {
    pnlCategory = 'payroll';
    needsClassification = false;
    needsReview = false;
    counterpartyOut = 'Наташа Скрипникова (ЗП)';
    descOut = 'Наташа Скрипникова (ЗП)';
  }

  // Резолвим category_id по коду (ПОСЛЕДОВАТЕЛЬНО)
  const catRows = await sql<{ id: string }[]>`
    SELECT id FROM categories WHERE code = ${catCode} LIMIT 1
  `;
  const categoryId = catRows[0]?.id ?? null;

  // direction_id: для доходов — направление юрлица, для расходов — null
  const directionId: string | null = isCredit ? incomeDirectionId : null;

  const rows = await sql<{ id: string; inserted: boolean }[]>`
    INSERT INTO transactions (
      flow_type, amount, currency, amount_rub, fx_rate,
      entity_id, direction_id, category_id, source_id,
      occurred_at, description, counterparty, pnl_category,
      external_id, created_by,
      verified, needs_classification, needs_review, needs_owner_review
    ) VALUES (
      ${flowType},
      ${isCredit ? incomeKop : kop},
      'RUB',
      ${isCredit ? incomeKop : kop},
      NULL,
      ${entityId},
      ${directionId},
      ${categoryId},
      ${sourceId},
      ${occTs},
      ${descOut || null},
      ${counterpartyOut || null},
      ${pnlCategory},
      ${externalId},
      ${createdBy},
      false,
      ${needsClassification},
      ${needsReview},
      false
    )
    ON CONFLICT (external_id) WHERE external_id IS NOT NULL AND deleted_at IS NULL
    DO UPDATE SET occurred_at = EXCLUDED.occurred_at, updated_at = NOW()
      WHERE transactions.occurred_at IS DISTINCT FROM EXCLUDED.occurred_at
    RETURNING id, (xmax = 0) AS inserted
  `;

  // inserted=true только для НОВОЙ строки (xmax=0). Если это была само-починка
  // даты у существующей операции (occurred_at подтянут к дате операции) —
  // inserted=false: не считаем как новую и не задваиваем комиссию.
  const inserted = rows[0]?.inserted === true;
  const id = rows[0]?.id ?? '';

  // Комиссия эквайринга — отдельный расход payment_commission (только если доход
  // реально вставлен). external_id с суффиксом _comm для дедупа/идемпотентности.
  if (inserted && commissionKop > 0n) {
    await sql`
      INSERT INTO transactions (
        flow_type, amount, currency, amount_rub, fx_rate,
        entity_id, direction_id, category_id, source_id,
        occurred_at, description, counterparty, pnl_category,
        external_id, created_by,
        verified, needs_classification, needs_review, needs_owner_review
      ) VALUES (
        'expense', ${commissionKop}, 'RUB', ${commissionKop}, NULL,
        ${entityId}, NULL, NULL, ${sourceId},
        ${occTs}, ${'Комиссия эквайринга (Точка)'}, ${'Комиссия эквайринга Точки'}, 'payment_commission',
        ${`${externalId}_comm`}, ${createdBy},
        false, false, false, false
      )
      ON CONFLICT (external_id) WHERE external_id IS NOT NULL AND deleted_at IS NULL
      DO NOTHING
    `;
  }

  return { id, flowType, wasInserted: inserted };
}

// ── Шаг 6: классификация расходов ─────────────────────────────────────────

/**
 * Выбирает новые расходы без pnl_category за период и прогоняет через
 * classifyTransactions. Обновляет pnl_category, is_personal,
 * classifier_confidence, needs_review.
 * Никогда не бросает — при сбое классификатора возвращает 0.
 */
async function classifyNewExpenses(
  startDate: string,
  endDate: string
): Promise<number> {
  // Выбираем расходы с pnl_category IS NULL за период (ПОСЛЕДОВАТЕЛЬНО)
  const rows = await sql<{
    id: string;
    counterparty: string | null;
    amount_rub: bigint;
    description: string | null;
  }[]>`
    SELECT id, counterparty, amount_rub, description
    FROM transactions
    WHERE flow_type = 'expense'
      AND pnl_category IS NULL
      AND deleted_at IS NULL
      AND occurred_at >= ${startDate}
      AND occurred_at <= ${endDate}
  `;

  if (rows.length === 0) return 0;

  const toClassify: TxToClassify[] = rows.map((r) => ({
    id: r.id,
    counterparty: r.counterparty,
    amount: Number(r.amount_rub),
    description: r.description,
    inn: null,
    flowType: 'expense' as const,
  }));

  let results;
  try {
    results = await classifyTransactions(toClassify);
  } catch (err) {
    log.warn(
      { handler: 'tochkaSync', count: toClassify.length, err: String(err) },
      'tochka_classify_failed'
    );
    return 0;
  }

  let classified = 0;
  for (const r of results) {
    if (r.pnlCategory === 'other_business' && r.confidence === 0) {
      // fallback — оставляем needs_review=true, не считаем за «классифицированную»
      continue;
    }
    // Обновляем ПОСЛЕДОВАТЕЛЬНО
    await sql`
      UPDATE transactions
      SET pnl_category         = ${r.pnlCategory},
          is_personal          = ${r.isPersonal},
          classifier_confidence = ${r.confidence},
          needs_review         = ${r.confidence < 0.7}
      WHERE id = ${r.id}
        AND deleted_at IS NULL
    `;
    classified++;
  }

  log.info(
    { handler: 'tochkaSync', total: rows.length, classified },
    'tochka_classify_done'
  );

  return classified;
}

// ── Валидация входа (публичная функция) ───────────────────────────────────

const SyncTochkaInputSchema = z.object({}).optional();

// ── Главная экспортируемая функция ─────────────────────────────────────────

/**
 * Синхронизирует транзакции Точки за последние 14 дней.
 *
 * @throws Error если TOCHKA_JWT_TOKEN не задан.
 *
 * @returns {SyncTochkaResult} Сводка: добавлено операций, обновлено балансов фондов,
 *   классифицировано расходов, дата до которой синхронизировали.
 */
export async function syncTochka(
  _input?: z.input<typeof SyncTochkaInputSchema>
): Promise<SyncTochkaResult> {
  // Zod-валидация входа (нет обязательных параметров, но паттерн обязателен)
  SyncTochkaInputSchema.parse(_input);

  const token = config.TOCHKA_JWT_TOKEN;
  if (!token) {
    throw new Error('TOCHKA_JWT_TOKEN не настроен');
  }

  const createdBy: bigint = config.OWNER_TG_ID;

  // Флаг: в этом синке пришла выплата от Продамуса → деньги «в пути» дошли.
  // Сумма выплат Продамуса, пришедших в этом синке (нетто, в копейках). По ней
  // гасим pending-продажи старые-первыми — ровно на пришедшую сумму, а не все скопом.
  let prodamusPayoutKop = 0n;

  // Даты окна синхронизации в МСК
  const today = mskDateString(0);
  const startDate = mskDateString(-SYNC_DAYS_BACK);

  log.info(
    { handler: 'tochkaSync', start_date: startDate, end_date: today },
    'tochka_sync_start'
  );

  // Обновляем курсы валют ЦБ РФ (для конвертации валютных доходов Lava: USD/EUR).
  // Не фатально: при сбое ЦБ продолжаем синк (используются последние известные курсы).
  try {
    await fetchAndStoreFxRates();
  } catch (err) {
    log.warn({ handler: 'tochkaSync', err: String(err) }, 'tochka_fx_refresh_failed');
  }

  // Резолвим source_id по коду 'tochka' ОДИН РАЗ
  const srcRows = await sql<{ id: string }[]>`
    SELECT id FROM sources WHERE code = 'tochka' LIMIT 1
  `;
  const sourceId = srcRows[0]?.id;
  if (sourceId === undefined) {
    throw new Error('Источник "tochka" не найден в таблице sources');
  }

  // Шаг 1: счета
  const accountIds = await fetchAccounts(token);
  if (accountIds.length === 0) {
    log.warn({ handler: 'tochkaSync' }, 'tochka_no_accounts');
    return { added: 0, balancesUpdated: 0, classified: 0, dateTo: today };
  }

  // Множество номеров счетов для isOwn-проверки (только числовая часть до '/')
  const myNums = new Set(accountIds.map(accountNumber));

  let added = 0;
  let balancesUpdated = 0;

  // Обрабатываем каждый счёт ПОСЛЕДОВАТЕЛЬНО
  for (const accountId of accountIds) {
    // Шаг 2: баланс фонда
    const balUpdated = await syncFundBalance(accountId, token);
    if (balUpdated) balancesUpdated++;

    // Карту Наташи (доп-счёт ИП) НЕ тянем: её личные траты не учитываем и не
    // показываем. Зарплата Наташи = перевод ЕЙ на карту — он ловится ниже на
    // счёте-отправителе (Debit с получателем = этот доп-счёт) как ФОТ.
    if (accountNumber(accountId) === NATASHA_CARD_ACCOUNT) continue;

    // Шаг 3: выписка
    let txItems: TxItem[] | null;
    try {
      txItems = await fetchStatementTransactions(
        accountId,
        startDate,
        today,
        token
      );
    } catch (err) {
      log.warn(
        { handler: 'tochkaSync', account_id: accountId, err: String(err) },
        'tochka_statement_error'
      );
      continue;
    }

    if (txItems === null) {
      // Выписка не готова — пропускаем счёт
      continue;
    }

    // Шаги 4+5: фильтрация и вставка
    for (const tx of txItems) {
      // Перевод на карту Наташи (Debit, получатель = доп-счёт) — это её ЗП,
      // НЕ считаем внутренним переводом (иначе бы пропустили) → пойдёт в ФОТ.
      const creditorNum = (tx.CreditorAccount?.identification ?? '').split('/')[0] ?? '';
      const toNatashaCard =
        tx.creditDebitIndicator === 'Debit' && creditorNum === NATASHA_CARD_ACCOUNT;

      // Пропускаем внутренние переводы (кроме перевода на карту Наташи = ЗП)
      if (isOwn(tx, myNums) && !toNatashaCard) continue;

      // Пропускаем ЗАЧИСЛЕНИЯ от Продамуса: доход Продамуса учитывается
      // по каждой продаже (вебхук/выгрузка) с разбивкой ДПО→ООО / клуб→ИП.
      // Банковское зачисление — это выплата уже учтённых продаж (иначе двойной счёт).
      // НО факт прихода выплаты = деньги «в пути» дошли → потом переведём их в completed.
      if (tx.creditDebitIndicator === 'Credit' && /продамус/i.test(tx.DebtorParty?.name ?? '')) {
        prodamusPayoutKop += BigInt(Math.round(Number(tx.Amount?.amount ?? '0') * 100));
        continue;
      }

      // Пропускаем ЗАЧИСЛЕНИЯ от Lava.top (юрлицо «Lavalane Ltd», приходят как
      // «пополнение карты …7820»): доход Lava уже учтён по продажам (выгрузка/
      // вебхук). Это выплата уже учтённых продаж — иначе двойной счёт.
      if (
        tx.creditDebitIndicator === 'Credit' &&
        /lavalane|lava\.?top/i.test(`${tx.DebtorParty?.name ?? ''} ${tx.description ?? ''}`)
      ) {
        log.info({ handler: 'tochkaSync', amount: tx.Amount?.amount }, 'lava_payout_skipped');
        continue;
      }

      // Проверяем, что сумма положительная (как в скрипте)
      const rubStr = tx.Amount?.amount ?? '0';
      const rub = Number(rubStr);
      if (!(rub > 0)) continue;

      let result: InsertResult;
      try {
        result = await insertTransaction(tx, today, sourceId, createdBy, accountId);
      } catch (err) {
        log.warn(
          { handler: 'tochkaSync', tx_id: tx.transactionId, err: String(err) },
          'tochka_tx_insert_error'
        );
        continue;
      }

      if (result.wasInserted) {
        added++;
      }
    }
  }

  // Деньги в пути: пришла выплата Продамуса на сумму prodamusPayoutKop (нетто).
  // Гасим pending-продажи СТАРЫЕ-ПЕРВЫМИ ровно на пришедшую сумму (по нетто =
  // валовый доход − комиссия), а не все скопом — иначе «в пути» ложно обнулялось бы,
  // ведь Продамус держит деньги несколько дней и платит батчами. Доход и его
  // комиссию (prodamus_comm_<order>) переводим в completed вместе.
  if (prodamusPayoutKop > 0n) {
    try {
      // Кандидаты: pending-доходы Продамуса, старые первыми, с их комиссией.
      const pend = await sql<{ id: string; ext: string; amount_rub: bigint; comm_id: string | null; comm_amt: bigint | null }[]>`
        SELECT i.id, i.external_id AS ext, i.amount_rub,
               c.id AS comm_id, c.amount_rub AS comm_amt
        FROM transactions i
        LEFT JOIN transactions c
          ON c.external_id = 'prodamus_comm_' || SUBSTRING(i.external_id FROM 10)
         AND c.deleted_at IS NULL
        WHERE i.deleted_at IS NULL
          AND i.flow_type = 'income'
          AND i.tx_status = 'pending'
          AND i.source_id = (SELECT id FROM sources WHERE code = 'prodamus')
        ORDER BY i.occurred_at ASC, i.external_id ASC
      `;
      let remaining = prodamusPayoutKop;
      const toSettle: string[] = [];
      for (const p of pend) {
        const net = BigInt(p.amount_rub) - BigInt(p.comm_amt ?? 0n);
        if (net <= 0n) continue;
        // Гасим, пока пришедшей суммы хватает на нетто этой продажи (с небольшим
        // допуском в полкопейки на округление).
        if (remaining + 1n < net) break;
        remaining -= net;
        toSettle.push(p.id);
        if (p.comm_id) toSettle.push(p.comm_id);
      }
      if (toSettle.length > 0) {
        await sql`
          UPDATE transactions SET tx_status = 'completed', updated_at = NOW()
          WHERE id = ANY(${toSettle}) AND deleted_at IS NULL
        `;
      }
      log.info(
        { handler: 'tochkaSync', payout_kop: prodamusPayoutKop.toString(), settled: toSettle.length },
        'prodamus_in_transit_settled'
      );
    } catch (err) {
      log.warn({ handler: 'tochkaSync', err: String(err) }, 'prodamus_settle_failed');
    }
  }

  // Шаг 6: классификация новых расходов
  let classified = 0;
  try {
    classified = await classifyNewExpenses(startDate, today);
  } catch (err) {
    // classifyNewExpenses сам не бросает, но на всякий случай
    log.warn(
      { handler: 'tochkaSync', err: String(err) },
      'tochka_classify_outer_error'
    );
  }

  log.info(
    { handler: 'tochkaSync', added, balancesUpdated, classified, dateTo: today },
    'tochka_sync_done'
  );

  return { added, balancesUpdated, classified, dateTo: today };
}

// ── Поиск реквизитов контрагента по выписке Точки ──────────────────────────

export interface CounterpartyRequisites {
  name: string;
  inn: string | null;
  account: string | null; // 20-значный р/с
  bik: string | null;      // 9-значный БИК
}

/**
 * Ищет реквизиты получателя по его прошлым ИСХОДЯЩИМ платежам в выписке Точки
 * (Debit → CreditorParty/CreditorAccount). Возвращает полное имя, ИНН, р/с, БИК.
 * Берёт первый счёт, где нашёлся платёж с полными реквизитами (быстрее, чем
 * сканировать все 9 счетов). Окно — 90 дней. null, если не найден.
 */
export async function fetchCounterpartyRequisites(
  namePattern: string
): Promise<CounterpartyRequisites | null> {
  const token = config.TOCHKA_JWT_TOKEN;
  if (!token) return null;
  const pat = namePattern.trim().toLowerCase();
  if (pat.length < 3) return null;

  let accounts: string[];
  try {
    accounts = await fetchAccounts(token);
  } catch {
    return null;
  }
  const start = mskDateString(-90);
  const end = mskDateString(0);

  for (const acc of accounts) {
    let txs: TxItem[] | null = null;
    try {
      txs = await fetchStatementTransactions(acc, start, end, token);
    } catch {
      continue;
    }
    if (!txs) continue;

    // Перебираем от свежих к старым (выписка обычно по возрастанию даты — берём
    // последнее совпадение).
    let match: TxItem | null = null;
    for (const tx of txs) {
      if (tx.creditDebitIndicator !== 'Debit') continue;
      const nm = (tx.CreditorParty?.name ?? '').toLowerCase();
      if (nm.includes(pat)) match = tx; // перезаписываем — останется самое позднее
    }
    if (match === null) continue;

    // Счёт получателя — CreditorAccount.identification; БИК — CreditorAgent.identification.
    const account = (match.CreditorAccount?.identification ?? '').split('/')[0] ?? '';
    const bik = (match.CreditorAgent?.identification ?? '').split('/')[0] ?? '';
    if (account.length >= 18 && bik.length === 9) {
      return {
        name: match.CreditorParty?.name ?? namePattern,
        inn: match.CreditorParty?.inn ?? null,
        account,
        bik,
      };
    }
  }
  return null;
}
