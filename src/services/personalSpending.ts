/**
 * Анализ личных трат Карины по карте «Карина пластик» …7820.
 *
 * Категории (по мерчанту из описания Точки): Озон, Wildberries, Заправка,
 * Кафе/рестораны, Продукты, Детские, Прочее. Периоды: неделя / 2 недели / месяц.
 * Бот шлёт сводку Карине В ЛИЧКУ (chat_id из settings personal_report_chat_id,
 * по умолчанию owner Карина). Данные — из синка Точки (карта …7820 на счёте ИП),
 * ручной доступ к Хрому/Точке не нужен.
 *
 * Serverless-отправка: прямой fetch к Telegram, без grammY.
 */
import { sql } from '../db/client.js';
import { config } from '../config.js';
import { childLogger } from '../utils/logger.js';

const log = childLogger({ handler: 'personal-spending' });

/** Карта «Карина пластик». */
const CARD = '7820';
/** Куда слать (личка Карины). Owner Karina Era. */
const DEFAULT_CHAT = '1631024';

const MONTHS_GEN = [
  'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря',
];

/** Категория личной траты по мерчанту. null — не распознано (покажем по названию). */
export function categorizePersonal(descr: string | null): string | null {
  const s = (descr ?? '').toLowerCase();
  if (/ozon|озон/.test(s)) return 'Озон';
  if (/wildber|вайлдбер|wildberries|\bwb\b|валбер/.test(s)) return 'Wildberries';
  if (/детск|detmir|детский\s*мир|дочки|сынки|\bkids\b|toy|игрушк/.test(s)) return 'Детские';
  if (/syntx|imigo|timeweb|\.cloud|\.ai\b|sbercloud|beget|cloudflare|openai|anthropic|selectel|yandex\s*cloud/.test(s)) return 'Онлайн-сервисы (рабочее?)';
  if (/megafon|мегафон|\bmts\b|мтс|beeline|билайн|tele2|теле2|yota|связь\b/.test(s)) return 'Связь';
  if (/ostin|o'?stin|остин|gloria\s*jeans|глория|\bkari\b|\bкари\b|sportmaster|спортмастер|\bzara\b|befree|zolla|lamoda|снежная\s*королев|reserved|gj\b|обувь|одежд/.test(s)) return 'Одежда/обувь';
  if (/clinic|клиник|\bmed\b|медиц|аптек|apteka|стоматолог|dental|зуб|больниц|лаборатор|invitro|инвитро|гемотест|hemotest/.test(s)) return 'Здоровье/аптеки';
  if (/азс|\bazs\b|заправ|gazprom|газпромнефт|\bgpn\b|lukoil|лукойл|rosneft|роснефт|нефт|neft|tatneft|татнефт|shell|трасса|\bбп\b|\bbp\b|circle\s*k|teboil|benzin|бензин|\bfuel\b|petrol/.test(s)) return 'Заправка';
  if (/пятероч|pyater|магнит|magnit|\bлента\b|\blenta\b|перекр|perekr|вкусвилл|vkusvill|ашан|auchan|дикси|diksi|азбука|\bmetro\b|метро|\bокей\b|globus|глобус|продукт|produkt|мяснов|самокат|samokat|яндекс\s*лавка|yandex\s*lavka|lavka|купер|kuper|сбермаркет|\bmarket\b|supermarket|пекарн|bakery|гастроном|produkty/.test(s)) return 'Продукты';
  if (/кафе|\bkafe\b|ресторан|restoran|\brest\b|cafe|coffee|\bкофе\b|kofe|pizza|пицц|dodo|додо|\bkfc\b|mcdonald|burger|бургер|шаурм|shaurm|starbuck|шоколадниц|теремок|teremok|вкусно\s*и\s*точк|kebab|суши|sushi|\bбар\b|\bbar\b|launzh|lounzh|lounge|myata|мята|bufet|буфет|lafet|\bpub\b|столов|блинн|донер|doner|tanuki|тануки|якитори|coffeeshop|kofejn|кофейн|trattor|osteria/.test(s)) return 'Кафе/рестораны';
  return null;
}

/** Имя мерчанта из описания Точки: «Покупка товара(Терминал:NAME,адрес…)» → NAME. */
export function merchantName(descr: string | null): string {
  const s = descr ?? '';
  const m = /Терминал:([^,]+)/i.exec(s);
  let name = (m?.[1] ?? '').trim();
  if (name.length === 0) name = s.slice(0, 32).trim() || 'без названия';
  // Чистим служебные префиксы вроде «PAW*», «IP », номера терминалов.
  name = name.replace(/^(PAW\*|YM\*|RSP\*|SP\*|TT\*)/i, '').replace(/\s+\d{3,}$/, '').trim();
  return name.length > 0 ? name : 'без названия';
}

/** Метка для отчёта: известная категория ИЛИ имя мерчанта (чтобы «Прочего» не было). */
function labelFor(descr: string | null): string {
  return categorizePersonal(descr) ?? merchantName(descr);
}

interface Row { occurred_at: string; amount: bigint; description: string | null }

async function fetchCardRows(days: number, flow: 'expense' | 'income' = 'expense'): Promise<Row[]> {
  return await sql<Row[]>`
    SELECT occurred_at::text AS occurred_at, amount_rub AS amount, description
    FROM transactions
    WHERE deleted_at IS NULL
      AND flow_type = ${flow}
      AND description ~ ${CARD}
      AND occurred_at >= NOW() - make_interval(days => ${days})
    ORDER BY occurred_at DESC
  `;
}

function fmt(kop: bigint | number): string {
  return `${Math.round(Number(kop) / 100).toLocaleString('ru-RU')} ₽`;
}

/** Границы периода (МСК-дата, dd.mm). */
function periodLabel(days: number): string {
  const now = new Date(Date.now() + 3 * 3600 * 1000);
  const from = new Date(now.getTime() - (days - 1) * 86400 * 1000);
  const d = (x: Date): string => `${x.getUTCDate()} ${MONTHS_GEN[x.getUTCMonth()]}`;
  return `${d(from)} – ${d(now)}`;
}

interface PeriodSummary { total: bigint; byCat: Map<string, bigint>; count: number }

/** Сводка за окно [сегодня − days; сегодня − skipDays). */
function summarize(rows: Row[], days: number, skipDays = 0): PeriodSummary {
  const cutoff = Date.now() - days * 86400 * 1000;
  const upper = Date.now() - skipDays * 86400 * 1000;
  const byCat = new Map<string, bigint>();
  let total = 0n;
  let count = 0;
  for (const r of rows) {
    const t = new Date(r.occurred_at).getTime();
    if (t < cutoff || t >= upper) continue;
    const label = labelFor(r.description);
    byCat.set(label, (byCat.get(label) ?? 0n) + r.amount);
    total += r.amount;
    count++;
  }
  return { total, byCat, count };
}

function renderPeriod(title: string, label: string, s: PeriodSummary): string {
  const lines = [`<b>${title}</b> (${label})`];
  if (s.count === 0) {
    lines.push('  трат нет');
    return lines.join('\n');
  }
  // Все метки по убыванию суммы — известные категории и мерчанты по имени.
  const entries = [...s.byCat.entries()].sort((a, b) => (a[1] < b[1] ? 1 : -1));
  for (const [c, v] of entries) lines.push(`  • ${c} — ${fmt(v)}`);
  lines.push(`  <b>Итого — ${fmt(s.total)}</b>`);
  return lines.join('\n');
}

function inWindow(r: Row, days: number, skipDays = 0): boolean {
  const t = new Date(r.occurred_at).getTime();
  return t >= Date.now() - days * 86400 * 1000 && t < Date.now() - skipDays * 86400 * 1000;
}

/** «+68 000 ₽ (+46%)» */
function delta(cur: bigint, prev: bigint): string {
  const d = cur - prev;
  const sign = d >= 0n ? '+' : '−';
  const abs = d >= 0n ? d : -d;
  const pctStr = prev > 0n ? ` (${sign}${Math.round((Number(abs) / Number(prev)) * 100)}%)` : '';
  return `${sign}${fmt(abs)}${pctStr}`;
}

/**
 * Анализ: последние 30 дней против предыдущих 30 — реальный ли рост и за счёт чего.
 * Проверки «реально ли»: не-покупки (переводы/снятия — это не траты по карте),
 * возвраты на карту (уменьшают реальные траты), возможные дубли, разовые крупные покупки.
 */
function renderAnalysis(rows: Row[], refunds: Row[], cur: PeriodSummary, prev: PeriodSummary): string {
  const lines = [`<b>📈 Почему изменились траты</b> (30 дней против предыдущих 30)`];
  lines.push(`Было ${fmt(prev.total)} (${prev.count} оп.) → стало ${fmt(cur.total)} (${cur.count} оп.): <b>${delta(cur.total, prev.total)}</b>`);

  // За счёт чего: изменения по категориям/мерчантам, по модулю разницы.
  const labels = new Set([...cur.byCat.keys(), ...prev.byCat.keys()]);
  const diffs = [...labels]
    .map((l) => ({ l, c: cur.byCat.get(l) ?? 0n, p: prev.byCat.get(l) ?? 0n }))
    .map((x) => ({ ...x, d: x.c - x.p }))
    .filter((x) => x.d !== 0n)
    .sort((a, b) => ((a.d < 0n ? -a.d : a.d) < (b.d < 0n ? -b.d : b.d) ? 1 : -1));
  const growth = diffs.filter((x) => x.d > 0n).slice(0, 6);
  const drop = diffs.filter((x) => x.d < 0n).slice(0, 3);
  if (growth.length > 0) {
    lines.push(``, `<b>Выросло:</b>`);
    for (const x of growth) lines.push(`  • ${x.l}: ${fmt(x.p)} → ${fmt(x.c)} (${delta(x.c, x.p)})`);
  }
  if (drop.length > 0) {
    lines.push(`<b>Снизилось:</b>`);
    for (const x of drop) lines.push(`  • ${x.l}: ${fmt(x.p)} → ${fmt(x.c)} (${delta(x.c, x.p)})`);
  }

  const curRows = rows.filter((r) => inWindow(r, 30));
  // Разовые крупные покупки — часто они и дают «рост».
  const big = [...curRows].sort((a, b) => (a.amount < b.amount ? 1 : -1)).slice(0, 5);
  if (big.length > 0) {
    const bigSum = big.reduce((s2, r) => s2 + r.amount, 0n);
    lines.push(``, `<b>5 самых крупных за 30 дней</b> (вместе ${fmt(bigSum)}):`);
    for (const r of big) lines.push(`  • ${r.occurred_at.slice(8, 10)}.${r.occurred_at.slice(5, 7)} ${labelFor(r.description)} — ${fmt(r.amount)}`);
  }

  // Проверка «реально ли»
  const checks: string[] = [];
  const notPurchase = curRows.filter((r) => !/покупк|оплат/i.test(r.description ?? ''));
  if (notPurchase.length > 0) {
    const sum = notPurchase.reduce((s2, r) => s2 + r.amount, 0n);
    checks.push(`⚠️ Не покупки (переводы/снятия/прочее) — ${notPurchase.length} оп. на ${fmt(sum)}: возможно, это не траты`);
    for (const r of notPurchase.slice(0, 3)) checks.push(`     ${fmt(r.amount)} — ${(r.description ?? '').slice(0, 60)}`);
  }
  const refundCur = refunds.filter((r) => inWindow(r, 30)).reduce((s2, r) => s2 + r.amount, 0n);
  const refundPrev = refunds.filter((r) => inWindow(r, 60, 30)).reduce((s2, r) => s2 + r.amount, 0n);
  if (refundCur > 0n || refundPrev > 0n) {
    checks.push(`↩️ Возвраты на карту: сейчас ${fmt(refundCur)}, раньше ${fmt(refundPrev)} — за вычетом возвратов: ${fmt(prev.total - refundPrev)} → ${fmt(cur.total - refundCur)}`);
  }
  const seen = new Map<string, number>();
  for (const r of curRows) {
    const k = `${r.occurred_at.slice(0, 10)}|${r.amount}|${merchantName(r.description)}`;
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  const dups = [...seen.entries()].filter(([, n]) => n > 1);
  if (dups.length > 0) {
    checks.push(`🔁 Одинаковые операции в один день (проверь, не дубли ли): ${dups.length}`);
    for (const [k, n] of dups.slice(0, 3)) {
      const [day, amt, m] = k.split('|');
      checks.push(`     ${day} ${m} — ${fmt(BigInt(amt ?? '0'))} × ${n}`);
    }
  }
  lines.push(``, `<b>Реально ли:</b>`);
  if (checks.length === 0) lines.push(`  ✅ Дублей, возвратов и переводов нет — рост настоящий, это покупки.`);
  else lines.push(...checks.map((c) => `  ${c}`));
  return lines.join('\n');
}

export interface PersonalReport {
  text: string;
  week: PeriodSummary;
  twoWeeks: PeriodSummary;
  month: PeriodSummary;
  sampleDescriptions: string[];
}

/** Собирает отчёт по личным тратам (карта …7820) за 3 периода. */
export async function buildPersonalReport(): Promise<PersonalReport> {
  const rows = await fetchCardRows(61);
  const refunds = await fetchCardRows(61, 'income');
  const week = summarize(rows, 7);
  const twoWeeks = summarize(rows, 14);
  const month = summarize(rows, 30);
  const prevMonth = summarize(rows, 60, 30);

  const text = [
    `💳 <b>Личные траты — карта …7820</b>`,
    ``,
    renderPeriod('За неделю', periodLabel(7), week),
    ``,
    renderPeriod('За 2 недели', periodLabel(14), twoWeeks),
    ``,
    renderPeriod('За месяц', periodLabel(30), month),
    ``,
    renderAnalysis(rows, refunds, month, prevMonth),
  ].join('\n');

  // Для диагностики: нераспознанные мерчанты, чтобы донастроить категории.
  const sampleDescriptions = rows
    .filter((r) => categorizePersonal(r.description) === null)
    .slice(0, 20)
    .map((r) => (r.description ?? '').slice(0, 70));

  return { text, week, twoWeeks, month, sampleDescriptions };
}

async function chatId(): Promise<string> {
  const rows = await sql<{ value: string }[]>`
    SELECT value FROM settings WHERE key = 'personal_report_chat_id'
  `;
  return rows[0]?.value ?? DEFAULT_CHAT;
}

async function sendTg(chat: string, text: string): Promise<boolean> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${config.BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text, parse_mode: 'HTML' }),
    });
    if (!res.ok) {
      const b = await res.text().catch(() => '');
      log.error({ status: res.status, body: b.slice(0, 200) }, 'personal_send_failed');
    }
    return res.ok;
  } catch (err) {
    log.error({ err: String(err) }, 'personal_send_error');
    return false;
  }
}

export interface PersonalSendResult {
  sent: boolean;
  weekTotal: string;
  monthTotal: string;
  sampleDescriptions: string[];
}

/** ISO-неделя как ключ дедупа: '2026-W39'. */
function isoWeekKey(): string {
  const d = new Date(Date.now() + 3 * 3600 * 1000);
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = (target.getUTCDay() + 6) % 7;
  target.setUTCDate(target.getUTCDate() - day + 3);
  const firstThu = new Date(Date.UTC(target.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((target.getTime() - firstThu.getTime()) / 86400000 - 3 + ((firstThu.getUTCDay() + 6) % 7)) / 7);
  return `${target.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/**
 * Собирает и отправляет сводку личных трат Карине в личку.
 * dedupWeekly=true — не чаще раза в ISO-неделю (для авто-отправки из синка).
 */
export async function sendPersonalReport(dedupWeekly = false): Promise<PersonalSendResult> {
  if (dedupWeekly) {
    const key = `personal_spending:${isoWeekKey()}`;
    const exists = await sql<{ one: number }[]>`SELECT 1 AS one FROM alert_log WHERE type = ${key} LIMIT 1`;
    if (exists.length > 0) {
      return { sent: false, weekTotal: '—', monthTotal: '—', sampleDescriptions: [] };
    }
  }
  const report = await buildPersonalReport();
  const chat = await chatId();
  const sent = await sendTg(chat, report.text);
  if (sent && dedupWeekly) {
    await sql`INSERT INTO alert_log (type, sent_to, message) VALUES (${'personal_spending:' + isoWeekKey()}, ${BigInt(chat)}, ${'personal spending weekly'})`;
  }
  log.info({ sent, week: Number(report.week.total), month: Number(report.month.total) }, 'personal_report_done');
  return {
    sent,
    weekTotal: fmt(report.week.total),
    monthTotal: fmt(report.month.total),
    sampleDescriptions: report.sampleDescriptions,
  };
}
