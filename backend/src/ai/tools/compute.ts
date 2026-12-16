import { env } from "../../config/env";
import { groqProvider } from "../providers/groq.provider";
import { TtlCache, hashKey } from "../../utils/ttl-cache";

const planCache = new TtlCache<Operation[]>(10 * 60_000);

/**
 * Calculator and date tool. Language models guess at arithmetic and date math and sometimes
 * get it wrong. Here a small model only turns the question into operations from a fixed list;
 * the numbers are worked out in code and given to the answering model as exact results.
 */

export type Operation =
  | { op: "calc"; label?: string; expr: string }
  | { op: "days_between"; label?: string; from: string; to: string }
  | { op: "add_days"; label?: string; date: string; days: number }
  | { op: "add_months"; label?: string; date: string; months: number }
  | { op: "weekday"; label?: string; date: string }
  | { op: "age"; label?: string; birth: string; on?: string }
  | { op: "emi"; label?: string; principal: number; annualRatePercent: number; months: number };

export interface Computation {
  label: string;
  result: string;
}

// ---------------- Safe expression evaluator (no eval) ----------------

const FUNCS: Record<string, (...a: number[]) => number> = {
  sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs, floor: Math.floor, ceil: Math.ceil, exp: Math.exp,
  ln: Math.log, log: Math.log10, log10: Math.log10, log2: Math.log2,
  sin: (x) => Math.sin((x * Math.PI) / 180), cos: (x) => Math.cos((x * Math.PI) / 180), tan: (x) => Math.tan((x * Math.PI) / 180),
  round: (x, d = 0) => Math.round(x * 10 ** d) / 10 ** d,
  pow: Math.pow, min: Math.min, max: Math.max,
};
const CONSTS: Record<string, number> = { pi: Math.PI, e: Math.E };

/** Evaluates + - * / % ^ ( ) with numbers, the functions above, pi and e. Throws on anything else. */
export function evaluate(input: string): number {
  // "×", and "x" between numbers ("12 x 3"), mean multiply; "**" means power
  const src = input.replace(/×/g, "*").replace(/([\d)])\s*x\s*(?=[\d(])/gi, "$1*").replace(/÷/g, "/").replace(/\*\*/g, "^");
  let pos = 0;
  const peek = () => { while (src[pos] === " ") pos++; return src[pos]; };
  const fail = (msg: string): never => { throw new Error(`${msg} at "${src.slice(pos, pos + 10)}"`); };

  function primary(): number {
    const c = peek();
    if (c === "(") { pos++; const v = sum(); if (peek() !== ")") fail("missing )"); pos++; return v; }
    if (c === "-") { pos++; return -power(); }
    if (c === "+") { pos++; return power(); }
    const num = /^\d*\.?\d+(?:e[+-]?\d+)?/i.exec(src.slice(pos));
    if (num) { pos += num[0].length; return Number(num[0]); }
    const name = /^[a-z][a-z0-9]*/i.exec(src.slice(pos));
    if (name) {
      pos += name[0].length;
      const id = name[0].toLowerCase();
      if (id in CONSTS) return CONSTS[id];
      const fn = FUNCS[id];
      if (!fn || peek() !== "(") fail(`unknown name ${id}`);
      pos++;
      const args = [sum()];
      while (peek() === ",") { pos++; args.push(sum()); }
      if (peek() !== ")") fail("missing )");
      pos++;
      return fn(...args);
    }
    return fail("unexpected input");
  }
  function percent(): number {
    let v = primary();
    // "15%" alone means 0.15 (so "15% * 2400" works); "a % b" with a number after is modulo
    while (peek() === "%" && !/^\s*[\d(]/.test(src.slice(pos + 1))) { pos++; v /= 100; }
    return v;
  }
  function power(): number {
    const base = percent();
    if (peek() === "^") { pos++; return base ** unary(); } // right-associative
    return base;
  }
  function unary(): number {
    if (peek() === "-") { pos++; return -unary(); }
    return power();
  }
  function product(): number {
    let v = unary();
    for (let c = peek(); c === "*" || c === "/" || c === "%"; c = peek()) {
      pos++;
      const r = unary();
      v = c === "*" ? v * r : c === "/" ? v / r : v % r;
    }
    return v;
  }
  function sum(): number {
    let v = product();
    for (let c = peek(); c === "+" || c === "-"; c = peek()) {
      pos++;
      const r = product();
      v = c === "+" ? v + r : v - r;
    }
    return v;
  }
  const v = sum();
  if (peek() !== undefined) fail("unexpected input");
  if (!Number.isFinite(v)) throw new Error("result is not a finite number");
  return v;
}

/** 128081 -> "128081 (1,28,081)"; 0.1 + 0.2 -> "0.3" */
export function formatNumber(n: number) {
  const v = Number(n.toPrecision(12));
  const plain = Math.abs(v) >= 1e15 || (v !== 0 && Math.abs(v) < 1e-6) ? v.toExponential(6) : String(v);
  return Math.abs(v) >= 10_000 && Math.abs(v) < 1e15 ? `${plain} (${v.toLocaleString("en-IN", { maximumFractionDigits: 6 })})` : plain;
}

// ---------------- Dates (calendar days, India time for "today") ----------------

const DAY = 86_400_000;

export function todayIso() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }); // YYYY-MM-DD
}

function parseDate(s: string): Date {
  const v = s.trim().toLowerCase() === "today" ? todayIso() : s.trim();
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(v);
  if (!m) throw new Error(`date must be YYYY-MM-DD, got "${s}"`);
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCMonth() !== +m[2] - 1) throw new Error(`no such date: ${s}`);
  return d;
}

const fmtDate = (d: Date) =>
  d.toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

function addMonths(d: Date, months: number) {
  const day = d.getUTCDate();
  const r = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1));
  const last = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + 1, 0)).getUTCDate();
  r.setUTCDate(Math.min(day, last)); // 31 Jan + 1 month = 28/29 Feb
  return r;
}

/** Whole years, months and days from a to b (a <= b). */
function ymd(a: Date, b: Date) {
  let years = b.getUTCFullYear() - a.getUTCFullYear();
  if (addMonths(a, years * 12) > b) years--;
  let months = 0;
  while (addMonths(a, years * 12 + months + 1) <= b) months++;
  const days = Math.round((b.getTime() - addMonths(a, years * 12 + months).getTime()) / DAY);
  return { years, months, days };
}

// ---------------- Running operations ----------------

function run(op: Operation): string {
  switch (op.op) {
    case "calc":
      return `${op.expr} = ${formatNumber(evaluate(op.expr))}`;
    case "days_between": {
      const a = parseDate(op.from);
      const b = parseDate(op.to);
      const days = Math.round((b.getTime() - a.getTime()) / DAY);
      const { years, months, days: d } = ymd(days >= 0 ? a : b, days >= 0 ? b : a);
      const parts = [years && `${years} year${years === 1 ? "" : "s"}`, months && `${months} month${months === 1 ? "" : "s"}`, `${d} day${d === 1 ? "" : "s"}`].filter(Boolean).join(", ");
      return `From ${fmtDate(a)} to ${fmtDate(b)}: ${Math.abs(days)} days${days < 0 ? " (the second date is earlier)" : ""} ` +
        `(${Math.abs(days) + 1} if both the first and last day are counted); = ${parts}; = ${(Math.abs(days) / 7).toFixed(1)} weeks`;
    }
    case "add_days": {
      const d = new Date(parseDate(op.date).getTime() + op.days * DAY);
      return `${fmtDate(parseDate(op.date))} ${op.days >= 0 ? "+" : "-"} ${Math.abs(op.days)} days = ${fmtDate(d)}`;
    }
    case "add_months": {
      const d = addMonths(parseDate(op.date), op.months);
      return `${fmtDate(parseDate(op.date))} ${op.months >= 0 ? "+" : "-"} ${Math.abs(op.months)} months = ${fmtDate(d)}`;
    }
    case "weekday":
      return `${op.date} is a ${fmtDate(parseDate(op.date)).split(",")[0]} (${fmtDate(parseDate(op.date))})`;
    case "age": {
      const birth = parseDate(op.birth);
      const on = parseDate(op.on ?? "today");
      if (birth > on) throw new Error("birth date is after the date");
      const { years, months, days } = ymd(birth, on);
      const next = addMonths(birth, (years + 1) * 12);
      const toNext = Math.round((next.getTime() - on.getTime()) / DAY);
      return `Born ${fmtDate(birth)}, on ${fmtDate(on)}: age ${years} years, ${months} months, ${days} days; next birthday ${fmtDate(next)} (in ${toNext} days)`;
    }
    case "emi": {
      const { principal: p, annualRatePercent: rate, months: n } = op;
      if (!(p > 0 && n > 0 && rate >= 0)) throw new Error("EMI needs principal > 0, months > 0, rate >= 0");
      const r = rate / 12 / 100;
      const emi = r === 0 ? p / n : (p * r * (1 + r) ** n) / ((1 + r) ** n - 1);
      const total = emi * n;
      const money = (x: number) => x.toLocaleString("en-IN", { maximumFractionDigits: 2, minimumFractionDigits: 2 });
      return `Loan ${money(p)} at ${rate}% a year for ${n} months: EMI ${money(emi)} per month; total paid ${money(total)}; total interest ${money(total - p)}`;
    }
  }
}

export function runOperations(ops: Operation[]): Computation[] {
  return ops.slice(0, 8).map((op) => {
    const label = op.label?.trim() || op.op;
    try {
      return { label, result: run(op) };
    } catch (err) {
      return { label, result: `could not compute (${(err as Error).message})` };
    }
  });
}

// ---------------- Deciding what to compute ----------------

const MATH_HINT =
  /\d\s*[-+*/×÷^%]\s*\(?\d|\d\s*%|\b(percent|percentage|emi|loan|interest|sqrt|square root|cube|average|avg|sum|total|multiply|divide|divided|times|plus|minus|ratio|profit|loss|discount|gst|tax|salary|guna|jod|ghata|bhaag|pratishat|byaj|kitna hoga|how much|calculate|calculation|hisab|hisaab)\b/i;
const DATE_HINT =
  /\b(days?|weeks?|months?|years?|din|hafte|mahine|saal|age|old|umar|umra|birthday|janmdin|date|tareekh|tarikh|weekday|monday|tuesday|wednesday|thursday|friday|saturday|sunday|kaun sa din|which day|what day|until|till|since|baad|pehle|after|before|from|tak|se)\b/i;

/** Cheap check before asking the model: numbers plus math or date words. */
export function mightNeedCompute(question: string) {
  if (!/\d/.test(question)) return false;
  return MATH_HINT.test(question) || DATE_HINT.test(question);
}

const PLANNER_PROMPT = (today: string) =>
  [
    `Today is ${today} (YYYY-MM-DD). Turn the user's latest message into exact calculations, or none.`,
    "Use ONLY numbers and dates stated in the conversation or today's date. Never invent or look up values (e.g. a person's birth date that is not given, a festival date, prices, tax rates).",
    "If nothing needs calculating, or a needed value is not given, return no operations.",
    'Reply with JSON only: {"ops": [ ... ]} where each operation is one of:',
    '{"op":"calc","label":"15% of 2400","expr":"15/100*2400"}  (expr: numbers, + - * / ^ ( ), sqrt round floor ceil abs ln log min max pow, pi; no units or commas)',
    '{"op":"days_between","label":"...","from":"YYYY-MM-DD","to":"YYYY-MM-DD"}',
    '{"op":"add_days","label":"...","date":"YYYY-MM-DD","days":45}   (negative days = before)',
    '{"op":"add_months","label":"...","date":"YYYY-MM-DD","months":6}',
    '{"op":"weekday","label":"...","date":"YYYY-MM-DD"}',
    '{"op":"age","label":"...","birth":"YYYY-MM-DD","on":"YYYY-MM-DD"}   (on: omit for today)',
    '{"op":"emi","label":"...","principal":500000,"annualRatePercent":9.5,"months":60}',
    'Use "today" or today\'s date for "aaj"/"now". Example: "1 Jan 2026 se 15 March 2026 tak kitne din?" -> {"ops":[{"op":"days_between","label":"1 Jan 2026 to 15 Mar 2026","from":"2026-01-01","to":"2026-03-15"}]}',
  ].join("\n");

function parseOps(text: string): Operation[] {
  const json = text.replace(/<think>[\s\S]*?<\/think>/g, "").match(/\{[\s\S]*\}/)?.[0];
  if (!json) return [];
  try {
    const v = JSON.parse(json) as { ops?: unknown };
    return Array.isArray(v.ops) ? (v.ops.filter((o) => o && typeof o === "object" && typeof (o as { op?: unknown }).op === "string") as Operation[]) : [];
  } catch {
    return [];
  }
}

/** Plans and runs the calculations for a question. Empty when there is nothing to compute. */
export async function compute(history: { role: string; content: string }[], question: string): Promise<Computation[]> {
  if (!mightNeedCompute(question)) return [];
  const recent = history.slice(-4).map((m) => `${m.role}: ${m.content.slice(0, 400)}`).join("\n");
  const key = hashKey(todayIso(), recent, question);
  try {
    const known = planCache.get(key);
    if (known) return known.length ? runOperations(known) : [];
    const r = await groqProvider.chat(
      [
        { role: "system", content: PLANNER_PROMPT(todayIso()) },
        { role: "user", content: `Conversation:\n${recent || "(none)"}\n\nLatest message: ${question.slice(0, 1500)}` },
      ],
      { model: env.QUERY_REWRITE_MODEL || undefined, task: "helper", webSearch: false, temperature: 0, maxTokens: 500 },
    );
    const ops = parseOps(r.content);
    planCache.set(key, ops);
    if (!ops.length) return [];
    const results = runOperations(ops);
    console.log(`[compute] ${results.map((c) => c.result).join(" | ")}`);
    return results;
  } catch (err) {
    console.warn("[compute] skipped:", (err as Error).message);
    return [];
  }
}

/** Prompt section with the exact results. */
export function computeSection(results: Computation[]) {
  return [
    "",
    "CALCULATED BY CODE (exact). Use these results instead of doing the arithmetic or date math yourself; you may round or format them for the user:",
    ...results.map((c) => `- ${c.label}: ${c.result}`),
  ].join("\n");
}
