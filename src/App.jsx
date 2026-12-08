import { useCallback, useEffect, useState } from "react";
import { supabase } from "./lib/supabase";
import "./index.css";

/* ---------- helpers ---------- */
const key = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate()
  ).padStart(2, "0")}`;
const parse = (s) => {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
};
const pretty = (s) =>
  parse(s).toLocaleDateString("ar-EG", { weekday: "long", day: "numeric", month: "long" });

// Arabic-Indic digits: 97 -> ٩٧
const ar = (n) => Number(n).toLocaleString("ar-EG", { useGrouping: false });
// 97,98 -> "٩٧ و ٩٨"   97,100 -> "٩٧ – ١٠٠"   97,97 -> "٩٧"
const label = (a, b) =>
  a === b ? ar(a) : b - a === 1 ? `${ar(a)} و ${ar(b)}` : `${ar(a)} – ${ar(b)}`;

// Arabic display names (falls back to the name stored in the database)
const NAMES = { chaima: "شيماء", yassmine: "ياسمين" };
const arName = (n) => NAMES[(n || "").toLowerCase()] ?? n ?? "؟";
const initial = (n) => Array.from(arName(n))[0] ?? "؟";

/* ---------- plan helpers ---------- */
const TOTAL = 1000; // total number of lines (change if your text is different)
const DAY_MS = 86400000;
const addDays = (d, n) => {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
};
const longDate = (d) =>
  d.toLocaleDateString("ar-EG", { day: "numeric", month: "long", year: "numeric" });

// getDay() values; Friday (5) is a rest day unless chosen as a fast day
const WEEK = [[6, "السبت"], [0, "الأحد"], [1, "الاثنين"], [2, "الثلاثاء"], [3, "الأربعاء"], [4, "الخميس"], [5, "الجمعة"]];
// Ready-made programs (can be edited, deleted, or extended from "تعديل الخطة")
const PRESETS = [
  { id: "daily2", name: "٢ أبيات يوميًا (عدا الجمعة)", plan: { base: 2, fastCount: 4, fast: [] } },
  { id: "mtw4", name: "٤ أبيات: الاثنين والثلاثاء والأربعاء", plan: { base: 0, fastCount: 4, fast: [1, 2, 3] } },
];
const LS_PROGRAMS = "alphia-programs";
const readPrograms = () => {
  try {
    const v = JSON.parse(localStorage.getItem(LS_PROGRAMS));
    return Array.isArray(v) ? v : PRESETS;
  } catch { return PRESETS; }
};
const writePrograms = (v) => {
  try { localStorage.setItem(LS_PROGRAMS, JSON.stringify(v)); } catch { /* ignore */ }
};
const samePlan = (a, b) =>
  a.base === b.base &&
  a.fastCount === b.fastCount &&
  [...a.fast].sort().join() === [...b.fast].sort().join();
// Standard program: 2 verses every day except Friday
const DEFAULT_PLAN = PRESETS[0].plan;
const plannedFor = (plan, s) =>
  plan.fast.includes(parse(s).getDay()) ? plan.fastCount : plan.base;
// revision days: date -> { from, to }. No new verses are scheduled on them.
// module-level like MONTHS; Home refreshes it on every render
let REVISIONS = new Map();
const LS_REVISIONS = "alphia-revisions";
const readLocalRevisions = () => {
  try { return JSON.parse(localStorage.getItem(LS_REVISIONS) || "[]"); } catch { return []; }
};
const writeLocalRevisions = (v) => {
  try { localStorage.setItem(LS_REVISIONS, JSON.stringify(v)); } catch { /* ignore */ }
};

// number of verses the weekly program gives a date (Friday is rest unless chosen)
const programVerses = (plan, d) => {
  const wd = d.getDay();
  if (plan.fast.includes(wd)) return plan.fastCount;
  return wd === 5 ? 0 : plan.base;
};
// same, but a revision day has no new verses
const versesOn = (plan, d) => (REVISIONS.has(key(d)) ? 0 : programVerses(plan, d));
// is this day a planned working day? (only these days can show a red "missed" circle)
const isPlannedDay = (plan, s) => versesOn(plan, parse(s)) > 0;
// number of verses to preselect on the chips (a rest day falls back to the usual session size)
const defaultCount = (plan, s) => plannedFor(plan, s) || plan.fastCount;

// monthly milestones: the course must reach `target` by the end date.
// The first three are built in; later months are added from the "خطط الأشهر" form.
const DEFAULT_MONTHS = [
  { start: "2026-11-19", end: "2026-12-18", target: 222 },
  { start: "2026-12-19", end: "2027-01-17", target: 274 },
  { start: "2027-01-18", end: "2027-02-05", target: 306 },
];
const ORD = ["الأول", "الثاني", "الثالث", "الرابع", "الخامس", "السادس", "السابع", "الثامن", "التاسع", "العاشر", "الحادي عشر", "الثاني عشر"];
const buildMonths = (extra) =>
  [...DEFAULT_MONTHS, ...extra]
    .sort((x, y) => (x.start < y.start ? -1 : 1))
    .map((m, i) => ({ ...m, title: `الشهر ${ORD[i + 1] ?? ar(i + 2)}` }));
// module-level so the pure helpers below can read it; Home refreshes it on every render
let MONTHS = buildMonths([]);
const lastEnd = () => MONTHS[MONTHS.length - 1].end;

// extra months are kept on this device when the shared table is not available
const LS_MONTHS = "alphia-months";
const readLocalMonths = () => {
  try { return JSON.parse(localStorage.getItem(LS_MONTHS) || "[]"); } catch { return []; }
};
const writeLocalMonths = (v) => {
  try { localStorage.setItem(LS_MONTHS, JSON.stringify(v)); } catch { /* ignore */ }
};
const bayt = (n) => (n === 1 ? "بيت" : "أبيات");

// Where should you be at the END of day `x` to hit month `idx`'s deadline on the plan?
// Verses are spread over the planned days of the month, from the previous deadline
// (or, for the first month, from the deadline minus the month's planned total) up to the target.
function expectedBy(plan, idx, x) {
  const m = MONTHS[idx];
  const start = parse(m.start);
  const end = parse(m.end);
  const capTo = (limit) => {
    let c = 0;
    for (let d = start; d <= limit && d <= end; d = addDays(d, 1)) c += versesOn(plan, d);
    return c;
  };
  const total = capTo(end);
  if (total === 0) return m.target;
  const base = monthBase(plan, idx);
  return Math.min(m.target, base + Math.round(((m.target - base) * capTo(x)) / total));
}
// Verse the month starts from: the previous deadline, or (first month) the target minus the
// verses the plan covers during the month.
function monthBase(plan, idx) {
  if (idx > 0) return MONTHS[idx - 1].target;
  const m = MONTHS[idx];
  let c = 0;
  for (let d = parse(m.start); d <= parse(m.end); d = addDays(d, 1)) c += programVerses(plan, d);
  return m.target - c;
}

// The verses assigned to a given day by the deadlines: from the previous day's expected
// position + 1 up to this day's expected position. null on rest days / after the last deadline.
function scheduleFor(plan, k) {
  if (k > MONTHS[MONTHS.length - 1].end) return null;
  const d = parse(k);
  if (versesOn(plan, d) <= 0) return null;
  const idx = MONTHS.findIndex((m) => k <= m.end);
  const lo = expectedBy(plan, idx, addDays(d, -1)) + 1;
  const hi = expectedBy(plan, idx, d);
  return hi >= lo ? { lo, hi } : null;
}
const monthIndexFor = (todayKey) => {
  const i = MONTHS.findIndex((m) => todayKey <= m.end);
  return i === -1 ? MONTHS.length - 1 : i;
};

// A planned day whose verses are already within what was memorized counts as done,
// even without a log for that exact date (e.g. after changing the program).
const isCovered = (plan, k, reached) =>
  k >= MONTHS[0].start &&
  k <= lastEnd() &&
  isPlannedDay(plan, k) &&
  expectedBy(plan, monthIndexFor(k), parse(k)) <= reached;

// day-by-day simulation, skipping Fridays. Returns null if it never ends.
function finishDate(remaining, plan, from) {
  let d = new Date(from);
  let left = remaining;
  for (let i = 0; i < 4000; i++) {
    if (left <= 0) return d;
    d = addDays(d, 1);
    const wd = d.getDay();
    if (REVISIONS.has(key(d))) continue;
    if (wd === 5 && !plan.fast.includes(5)) continue;
    left -= plan.fast.includes(wd) ? plan.fastCount : plan.base;
  }
  return null;
}

// average lines per working day over the last 14 days (about 12 working days)
function paceOf(entries, uid) {
  const since = key(addDays(new Date(), -14));
  const total = entries
    .filter((e) => e.user_id === uid && e.day > since)
    .reduce((sum, e) => sum + (e.to_verse - e.from_verse + 1), 0);
  return total > 0 ? total / 12 : null;
}

// consecutive planned days with a log (rest days never break the streak)
function streakOf(entries, uid, plan, reached) {
  const days = new Set(entries.filter((e) => e.user_id === uid).map((e) => e.day));
  const done = (k) => days.has(k) || isCovered(plan, k, reached);
  let d = new Date();
  if (!done(key(d))) d = addDays(d, -1);
  let n = 0;
  for (let i = 0; i < 400; i++) {
    if (!isPlannedDay(plan, key(d)) && !done(key(d))) { d = addDays(d, -1); continue; }
    if (!done(key(d))) break;
    n++;
    d = addDays(d, -1);
  }
  return n;
}

const TABS = [
  ["home", "🏠", "الرئيسية"],
  ["plan", "🎯", "الخطة"],
];

/* ---------- root ---------- */
export default function App() {
  const [session, setSession] = useState(undefined);

  useEffect(() => {
    document.documentElement.lang = "ar";
    document.documentElement.dir = "rtl";
    document.title = "الدرر السنية";
  }, []);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data } = supabase.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => data.subscription.unsubscribe();
  }, []);

  if (session === undefined) return <p className="center">جارٍ التحميل…</p>;
  if (!session) return <Login />;
  return <Home user={session.user} />;
}

/* ---------- login ---------- */
function Login() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setError("");
    setBusy(true);
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    setBusy(false);
    if (error) setError("البريد الإلكتروني أو كلمة المرور غير صحيحة.");
  };

  return (
    <main className="login">
      <div className="login-card">
        <div className="star" aria-hidden="true" />
        <h1>الدرر السنية</h1>
        <p className="muted">سجّلي دخولك لتري أبياتك القادمة.</p>
        <form onSubmit={submit}>
          <label>
            البريد الإلكتروني
            <input
              type="email"
              dir="ltr"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
          </label>
          <label>
            كلمة المرور
            <input
              type="password"
              dir="ltr"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </label>
          {error && <p className="error">{error}</p>}
          <button className="primary" type="submit" disabled={busy}>
            {busy ? "جارٍ الدخول…" : "تسجيل الدخول"}
          </button>
        </form>
      </div>
    </main>
  );
}

/* ---------- home ---------- */
function Home({ user }) {
  const [profiles, setProfiles] = useState([]);
  const [entries, setEntries] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [err, setErr] = useState("");
  const [plan, setPlan] = useState(DEFAULT_PLAN);
  const [startInput, setStartInput] = useState("");
  const [startFor, setStartFor] = useState(user.id);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState("home");
  const [sel, setSel] = useState(key(new Date()));
  const [extra, setExtra] = useState(readLocalMonths);
  const [monthsDb, setMonthsDb] = useState(false);
  const [revisions, setRevisions] = useState(readLocalRevisions);
  const [revisionsDb, setRevisionsDb] = useState(false);
  const [applied, setApplied] = useState(() => {
    try { return localStorage.getItem("alphia-applied") !== "0"; } catch { return true; }
  });
  const applySchedule = (v) => {
    setApplied(v);
    try { localStorage.setItem("alphia-applied", v ? "1" : "0"); } catch { /* ignore */ }
  };

  const load = useCallback(async () => {
    const [p, e, pl, pm, rv] = await Promise.all([
      supabase.from("profiles").select("*"),
      supabase
        .from("entries")
        .select("*")
        .order("day", { ascending: false })
        .order("id", { ascending: false }),
      supabase.from("plan").select("*").eq("id", 1).maybeSingle(),
      supabase.from("plan_months").select("*").order("start_day", { ascending: true }),
      supabase.from("revisions").select("*"),
    ]);
    const bad = p.error || e.error;
    if (bad) return setErr(bad.message);
    setErr("");
    setProfiles(p.data);
    setEntries(e.data);
    if (pl.data)
      setPlan({ base: pl.data.base, fastCount: pl.data.fast_count, fast: pl.data.fast });
    // shared months table (optional): falls back to this device when it does not exist
    if (!pm.error && pm.data) {
      setMonthsDb(true);
      setExtra(pm.data.map((r) => ({ id: r.id, start: r.start_day, end: r.end_day, target: r.target })));
    }
    if (!rv.error && rv.data) {
      setRevisionsDb(true);
      setRevisions(rv.data.map((r) => ({ day: r.day, from: r.from_verse, to: r.to_verse, approved: r.approved !== false })));
    }
    setLoaded(true);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  MONTHS = buildMonths(extra);
  // proposals do not affect the schedule until the admin agrees
  const agreed = revisions.filter((r) => r.approved !== false);
  const pending = revisions.filter((r) => r.approved === false).sort((x, y) => (x.day < y.day ? -1 : 1));
  REVISIONS = new Map(agreed.map((r) => [r.day, r]));

  if (!loaded) return <p className="center">{err || "جارٍ التحميل…"}</p>;

  const me = profiles.find((p) => p.id === user.id);
  if (!me)
    return (
      <p className="center">
        ملفك الشخصي غير موجود. شغّلي أوامر إضافة الملفات الشخصية في آخر ملف update.sql.
      </p>
    );

  const isAdmin = !!me.is_admin;
  const todayKey = key(new Date());
  const nameOf = (id) => arName(profiles.find((p) => p.id === id)?.name);

  // last verse memorized = the higher of the starting point and any logged entry
  const upto = (p) =>
    Math.max(p.memorized_upto, ...entries.filter((e) => e.user_id === p.id).map((e) => e.to_verse));

  // where I was at the end of day k (starting point + everything logged up to that day)
  const posAt = (k) =>
    Math.max(me.memorized_upto, ...entries.filter((e) => e.user_id === me.id && e.day <= k).map((e) => e.to_verse));

  const pace = paceOf(entries, me.id);
  const streak = streakOf(entries, me.id, plan, upto(me));
  const loggedToday = entries.some((e) => e.user_id === me.id && e.day === todayKey);
  const startFrom = loggedToday ? new Date() : addDays(new Date(), -1);

  const run = async (promise, onOk) => {
    const { error } = await promise;
    if (error) setErr(error.message);
    else {
      onOk?.();
      load();
    }
  };

  // tick / untick a day: ticking records a session for that day, unticking removes it
  const toggleDay = async (k, on) => {
    if (busy) return;
    setBusy(true);
    // when the schedule is applied, ticking a day saves exactly what the deadlines assign to it
    const sched = applied ? scheduleFor(plan, k) : null;
    const q = on
      ? supabase.from("entries").insert({
          user_id: user.id,
          day: k,
          from_verse: sched ? sched.lo : upto(me) + 1,
          to_verse: sched ? sched.hi : upto(me) + defaultCount(plan, k),
        })
      : supabase.from("entries").delete().eq("user_id", user.id).eq("day", k);
    const { error } = await q;
    if (error) setErr(error.message);
    else {
      setErr("");
      await load();
    }
    setBusy(false);
  };
  const savePlan = (next) => {
    setPlan(next);
    supabase
      .from("plan")
      .update({ base: next.base, fast_count: next.fastCount, fast: next.fast, updated_at: new Date().toISOString() })
      .eq("id", 1)
      .then(({ error }) => error && setErr(error.message));
  };
  // one revision per date: saving the same date again replaces it
  const addRevision = (day, a, b) => {
    if (!day) return setErr("اختاري تاريخ المراجعة."), false;
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < a || b > TOTAL)
      return setErr(`أدخلي أبياتًا صحيحة بين ١ و ${ar(TOTAL)}.`), false;
    setErr("");
    if (revisionsDb) {
      run(supabase.from("revisions").upsert({ day, from_verse: a, to_verse: b, approved: true }));
    } else {
      const next = [...revisions.filter((r) => r.day !== day), { day, from: a, to: b }];
      setRevisions(next);
      writeLocalRevisions(next);
    }
    return true;
  };
  const removeRevision = (day) => {
    if (revisionsDb) return run(supabase.from("revisions").delete().eq("day", day));
    const next = revisions.filter((r) => r.day !== day);
    setRevisions(next);
    writeLocalRevisions(next);
  };
  // returns an error message, or "" when the proposal was sent
  const proposeRevision = async (day, a, b) => {
    if (!day || day < key(new Date())) return "اختاري تاريخًا من اليوم فصاعدًا.";
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < a || b > TOTAL)
      return `أدخلي أبياتًا صحيحة بين ١ و ${ar(TOTAL)}.`;
    const { error } = await supabase
      .from("revisions")
      .insert({ day, from_verse: a, to_verse: b, approved: false, proposed_by: user.id });
    if (error) return error.code === "23505" ? "يوجد يوم مراجعة أو اقتراح بهذا التاريخ." : error.message;
    load();
    return "";
  };
  const approveRevision = (day) => run(supabase.from("revisions").update({ approved: true }).eq("day", day));
  const addMonth = (start, end, target) => {
    const last = MONTHS[MONTHS.length - 1];
    if (!start || !end) return setErr("اختاري تاريخ البداية والنهاية."), false;
    if (start <= last.end) return setErr(`يجب أن يبدأ الشهر الجديد بعد ${longDate(parse(last.end))}.`), false;
    if (end < start) return setErr("تاريخ النهاية قبل البداية."), false;
    if (!Number.isInteger(target) || target <= last.target || target > TOTAL)
      return setErr(`رقم الهدف يجب أن يكون بين ${ar(last.target + 1)} و ${ar(TOTAL)}.`), false;
    setErr("");
    if (monthsDb) {
      run(supabase.from("plan_months").insert({ start_day: start, end_day: end, target }));
    } else {
      const next = [...extra, { id: String(Date.now()), start, end, target }];
      setExtra(next);
      writeLocalMonths(next);
    }
    return true;
  };
  const removeMonth = (id) => {
    if (monthsDb) return run(supabase.from("plan_months").delete().eq("id", id));
    const next = extra.filter((x) => String(x.id) !== String(id));
    setExtra(next);
    writeLocalMonths(next);
  };
  const remove = (id) => run(supabase.from("entries").delete().eq("id", id));
  const saveStart = () => {
    const n = Number(startInput);
    if (startInput === "" || !Number.isInteger(n) || n < 0) return setErr("أدخلي عددًا صحيحًا.");
    setStartInput("");
    run(supabase.from("profiles").update({ memorized_upto: n }).eq("id", startFor));
  };

  const startTarget = profiles.find((p) => p.id === startFor) ?? me;

  return (
    <main className="app">
      <header>
        <h1>الدرر السنية</h1>
        <div className="who">
          <span className="avatar" aria-hidden="true">{initial(me.name)}</span>
          <span>{arName(me.name)}</span>
          <button className="link" onClick={() => supabase.auth.signOut()}>خروج</button>
        </div>
      </header>

      {err && <p className="error banner">{err}</p>}

      {tab === "home" && (
        <>
          {isAdmin && pending.length > 0 && (
            <section className="card">
              <h2>اقتراحات المراجعة</h2>
              <ul className="goals">
                {pending.map((r) => (
                  <li key={r.day} className="goal">
                    <RevisionInfo r={r} />
                    <button className="link" onClick={() => approveRevision(r.day)}>موافقة</button>
                    <button className="link danger" onClick={() => removeRevision(r.day)}>رفض</button>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <HistoryCalendar
            entries={entries}
            profiles={profiles}
            meId={user.id}
            plan={plan}
            applied={applied}
            onApply={applySchedule}
            sel={sel}
            setSel={setSel}
          />
          <DayPanel
            sel={sel}
            plan={plan}
            entries={entries}
            profiles={profiles}
            meId={user.id}
            busy={busy}
            applied={applied}
            posAt={posAt}
            reached={upto(me)}
            onToggle={toggleDay}
            onRemove={remove}
          />
          <MonthSummary profiles={profiles} upto={upto} plan={plan} />
          {!isAdmin && revisionsDb && (
            <ProposeRevision pending={pending} onPropose={proposeRevision} onWithdraw={removeRevision} />
          )}
        </>
      )}

      {isAdmin && tab === "plan" && (
        <>
          <Plan
            plan={plan}
            setPlan={savePlan}
            profiles={profiles}
            upto={upto}
            me={me}
            pace={pace}
            streak={streak}
            startFrom={startFrom}
          />

          <RevisionsManager
            revisions={agreed}
            shared={revisionsDb}
            onAdd={addRevision}
            onRemove={removeRevision}
          />

          <MonthsManager
            months={MONTHS}
            customIds={new Set(extra.map((x) => String(x.id)))}
            shared={monthsDb}
            onAdd={addMonth}
            onRemove={removeMonth}
          />

        {isAdmin && (
          <details className="settings">
            <summary>نقطة البداية (للمشرفة فقط)</summary>
            <label>
              الشخص
              <select value={startFor} onChange={(e) => setStartFor(e.target.value)}>
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>{arName(p.name)}</option>
                ))}
              </select>
            </label>
            <p className="muted">
              الأبيات المحفوظة قبل استخدام الموقع: إلى البيت {ar(startTarget.memorized_upto)}.
            </p>
            <div className="row">
              <input
                type="number"
                min="0"
                placeholder="مثال: 93"
                value={startInput}
                onChange={(e) => setStartInput(e.target.value)}
              />
              <button className="primary" onClick={saveStart}>حفظ</button>
            </div>
          </details>
        )}
        </>
      )}

      {/* only the admin gets the plan section; with one section there is no tab bar */}
      {isAdmin && (
        <nav className="tabbar" aria-label="التنقل">
          {TABS.map(([id, icon, text]) => (
            <button
              key={id}
              className={tab === id ? "tab on" : "tab"}
              aria-current={tab === id ? "page" : undefined}
              onClick={() => { setTab(id); window.scrollTo({ top: 0 }); }}
            >
              <span aria-hidden="true">{icon}</span>
              {text}
            </button>
          ))}
        </nav>
      )}
    </main>
  );
}

/* ---------- plan ---------- */
function Plan({ plan, setPlan, profiles, upto, me, pace, streak, startFrom }) {
  const [programs, setPrograms] = useState(readPrograms);
  const [selId, setSelId] = useState(() => programs.find((x) => samePlan(x.plan, plan))?.id ?? null);
  const [name, setName] = useState(() => programs.find((x) => samePlan(x.plan, plan))?.name ?? "");
  const [msg, setMsg] = useState("");
  const selected = programs.find((x) => x.id === selId);

  const done = upto(me);
  const remaining = Math.max(TOTAL - done, 0);
  const planned = remaining ? finishDate(remaining, plan, startFrom) : null;
  const atPace =
    remaining && pace ? finishDate(remaining, { base: pace, fast: [], fastCount: 0 }, startFrom) : null;
  const saved = planned && atPace ? Math.round((atPace - planned) / DAY_MS) : 0;
  const monthGoal = MONTHS.find((x) => x.target > done)?.target;
  const next = monthGoal ?? Math.min(TOTAL, (Math.floor(done / 100) + 1) * 100);
  const nonFriFast = plan.fast.filter((x) => x !== 5).length;
  const weekly = plan.base * (6 - nonFriFast) + plan.fastCount * plan.fast.length;
  const store = (list) => {
    setPrograms(list);
    writePrograms(list);
  };
  const change = (next) => {
    setMsg("");
    setPlan(next);
  };
  const choose = (pr) => {
    setSelId(pr.id);
    setName(pr.name);
    change(pr.plan);
  };
  const addProgram = () => {
    const n = name.trim();
    if (!n || programs.some((x) => x.name === n)) return setMsg("اكتبي اسمًا جديدًا للبرنامج.");
    const pr = { id: String(Date.now()), name: n, plan };
    store([...programs, pr]);
    setSelId(pr.id);
    setMsg("تمت إضافة البرنامج ✓");
  };
  const updateProgram = () => {
    const n = name.trim();
    if (!n || programs.some((x) => x.id !== selId && x.name === n)) return setMsg("اكتبي اسمًا غير مستعمل.");
    store(programs.map((x) => (x.id === selId ? { ...x, name: n, plan } : x)));
    setMsg("تم حفظ التعديل ✓");
  };
  const removeProgram = () => {
    store(programs.filter((x) => x.id !== selId));
    setSelId(null);
    setName("");
    setMsg("");
  };
  const stepper = (field, min, text) => (
    <>
      <p className="sub">{text}</p>
      <div className="chips" role="group" aria-label={text}>
        <button className="chip" aria-label="إنقاص" disabled={plan[field] <= min}
          onClick={() => change({ ...plan, [field]: plan[field] - 1 })}>−</button>
        <strong className="chip" aria-live="polite">{ar(plan[field])}</strong>
        <button className="chip" aria-label="زيادة" disabled={plan[field] >= 50}
          onClick={() => change({ ...plan, [field]: plan[field] + 1 })}>+</button>
      </div>
    </>
  );
  const toggle = (wd) =>
    change({
      ...plan,
      fast: plan.fast.includes(wd) ? plan.fast.filter((x) => x !== wd) : [...plan.fast, wd],
    });

  return (
    <section className="card">
      <h2>رحلة الألفية</h2>

      {profiles.map((p) => {
        const n = upto(p);
        return (
          <div className="bar-row" key={p.id}>
            <div className="bar-head">
              <strong>{arName(p.name)}</strong>
              <span className="muted"><bdi>{ar(n)}</bdi> / <bdi>{ar(TOTAL)}</bdi></span>
            </div>
            <div className="bar" role="progressbar" aria-valuemin={0} aria-valuemax={TOTAL} aria-valuenow={n}>
              <div className="bar-fill" style={{ width: `${Math.min(100, (n / TOTAL) * 100)}%` }} />
            </div>
          </div>
        );
      })}

      {remaining === 0 ? (
        <p className="win">ما شاء الله! أتممتِ الألفية 🎉</p>
      ) : (
        <>
          <div className="tiles">
            <div className="tile"><b>{ar(remaining)}</b><span>بيتًا متبقيًا</span></div>
            <div className="tile"><b>{ar(streak)} 🔥</b><span>أيام متتالية</span></div>
            <div className="tile">
              <b>{pace ? ar(Math.round(pace * 10) / 10) : "—"}</b>
              <span>وتيرتك يوميًا</span>
            </div>
          </div>

          <p className="milestone">
            باقي <bdi>{ar(next - done)}</bdi> {next - done === 1 ? "بيت" : "أبيات"} للوصول إلى <bdi>{ar(next)}</bdi>
          </p>

          <div className="finish">
            <div>
              <span className="muted">حسب وتيرتك الحالية</span>
              <strong>{atPace ? longDate(atPace) : "سجّلي بعض الأيام أولًا"}</strong>
            </div>
            <div className="hl">
              <span className="muted">حسب خطتك</span>
              <strong>{planned ? longDate(planned) : "—"}</strong>
            </div>
          </div>
          {saved > 0 && (
            <p className="win small">خطتك تختصر <bdi>{ar(saved)}</bdi> يومًا. واصلي! 💪</p>
          )}
        </>
      )}

      <details className="planner">
        <summary>تعديل الخطة</summary>

        <p className="sub">برنامج جاهز</p>
        <div className="chips">
          {programs.map((pr) => (
            <button
              key={pr.id}
              className={samePlan(plan, pr.plan) ? "chip wide on" : "chip wide"}
              aria-pressed={samePlan(plan, pr.plan)}
              onClick={() => choose(pr)}
            >
              {pr.name}
            </button>
          ))}
        </div>

        {stepper("base", 0, "أبيات في الأيام العادية")}

        <p className="sub">أيام التسريع (حفظ أكثر)</p>
        <div className="chips">
          {WEEK.map(([wd, name]) => (
            <button
              key={wd}
              className={plan.fast.includes(wd) ? "chip wide on" : "chip wide"}
              aria-pressed={plan.fast.includes(wd)}
              onClick={() => toggle(wd)}
            >
              {name}
            </button>
          ))}
        </div>

        {stepper("fastCount", 1, "أبيات في يوم التسريع")}

        <label>
          اسم البرنامج
          <input type="text" value={name} placeholder="مثال: ٣ أبيات يوميًا"
            onChange={(e) => { setName(e.target.value); setMsg(""); }} />
        </label>
        <button className="check" onClick={addProgram}>إضافة كبرنامج جديد</button>
        {selected && (
          <div className="row">
            <button className="link" onClick={updateProgram}>حفظ التعديل على «{selected.name}»</button>
            <button className="link danger" onClick={removeProgram}>حذف البرنامج</button>
          </div>
        )}
        {msg && <p className="muted note" role="status">{msg}</p>}

        <p className="muted note">
          مجموع الأسبوع حسب خطتك: <bdi>{ar(weekly)}</bdi> بيتًا (الجمعة راحة إلا إذا اخترتِها يوم تسريع، والأيام التي عددها ٠ لا تُحسب تقصيرًا). الخطة مشتركة بينكما.
        </p>
      </details>
    </section>
  );
}

/* ---------- day check ---------- */
const DayCheck = ({ k, label: text, plan, entries, meId, busy, applied, posAt, reached, onToggle }) => {
  const on = entries.some((e) => e.user_id === meId && e.day === k);
  const planned = versesOn(plan, parse(k));
  const sched = applied ? scheduleFor(plan, k) : null;
  const inPlan = k <= lastEnd();

  // where I should be at the end of this day, and whether I am with the program or late
  const todayKey = key(new Date());
  const exp = inPlan ? expectedBy(plan, monthIndexFor(k), parse(k)) : null;
  const covered = !on && isCovered(plan, k, reached);
  let stat = null;
  if (covered) stat = ["ok", "محفوظة ✓"];
  else if (inPlan && k <= todayKey) {
    const diff = posAt(k) - exp;
    if (diff > 0) stat = ["ok", `متقدمة بـ ${ar(diff)} ${bayt(diff)} ✓`];
    else if (diff === 0) stat = ["ok", "على المسار ✓"];
    else if (k === todayKey) stat = ["late", `باقي ${ar(-diff)} ${bayt(-diff)} لتكوني على المسار`];
    else stat = ["late", `متأخرة بـ ${ar(-diff)} ${bayt(-diff)}`];
  }
  return (
    <label className="daycheck">
      <input type="checkbox" checked={on || covered} disabled={busy || covered} onChange={(e) => onToggle(k, e.target.checked)} />
      <span className="grow">
        <strong>{text}</strong>
        {inPlan && (
          <span className="muted block">
            المفروض بنهاية اليوم: البيت <bdi>{ar(exp)}</bdi>
            {stat && <> · <span className={`daystat ${stat[0]}`}>{stat[1]}</span></>}
          </span>
        )}
      </span>
      <span className="muted">
        {sched ? (
          <>الأبيات <bdi className="nums">{label(sched.lo, sched.hi)}</bdi></>
        ) : planned > 0 ? (
          `${ar(planned)} ${bayt(planned)}`
        ) : (
          "راحة"
        )}
      </span>
    </label>
  );
};

/* ---------- month summary (calendar tab) ---------- */
function MonthSummary({ profiles, upto, plan }) {
  const todayKey = key(new Date());
  const idx = monthIndexFor(todayKey);
  const m = MONTHS[idx];
  const today = parse(todayKey);
  const endD = parse(m.end);
  const daysLeft = Math.max(0, Math.round((endD - today) / DAY_MS) + 1);
  const expToday = expectedBy(plan, idx, today);
  const expBefore = expectedBy(plan, idx, addDays(today, -1));

  const statusText = (done) => {
    if (done >= m.target) return "أتمّت هدف الشهر ✓";
    const diff = done - expToday;
    if (diff > 0) return `متقدمة بـ ${ar(diff)} ${bayt(diff)} ✓`;
    if (diff === 0) return "على المسار ✓";
    return `متأخرة بـ ${ar(-diff)} ${bayt(-diff)}`;
  };

  return (
    <section className="card">
      <h2>خطة {m.title}</h2>
      <p className="muted note">
        من {longDate(parse(m.start))} إلى {longDate(endD)} · من البيت <bdi>{ar(monthBase(plan, idx))}</bdi> إلى البيت <bdi>{ar(m.target)}</bdi>
        {daysLeft > 0 && <> · باقي <bdi>{ar(daysLeft)}</bdi> {daysLeft === 1 ? "يوم" : "أيام"}</>}
      </p>

      <div className="finish">
        <div>
          <span className="muted">قبل جلسة اليوم</span>
          <strong>البيت <bdi>{ar(expBefore)}</bdi></strong>
        </div>
        <div className="hl">
          <span className="muted">المفروض بنهاية اليوم</span>
          <strong>البيت <bdi>{ar(expToday)}</bdi></strong>
        </div>
      </div>

      {profiles.map((p) => {
        const done = upto(p);
        return (
          <div className="bar-row" key={p.id}>
            <div className="bar-head">
              <strong>{arName(p.name)}</strong>
              <span className="muted"><bdi>{ar(done)}</bdi> / <bdi>{ar(m.target)}</bdi></span>
            </div>
            <div className="bar" role="progressbar" aria-valuemin={0} aria-valuemax={m.target} aria-valuenow={done}>
              <div className="bar-fill" style={{ width: `${Math.min(100, (done / m.target) * 100)}%` }} />
            </div>
            <p className="muted note">{statusText(done)}</p>
          </div>
        );
      })}

      <p className="muted note">
        {MONTHS.map((x) => `${x.title}: البيت ${ar(x.target)} حتى ${longDate(parse(x.end))}`).join(" — ")}
      </p>
    </section>
  );
}

/* ---------- selected day: quick check box ---------- */
function DayPanel({ sel, plan, entries, profiles, meId, busy, applied, posAt, reached, onToggle, onRemove }) {
  const todayKey = key(new Date());
  const deadline = MONTHS.find((x) => x.end === sel)?.target;
  const dayEntries = entries.filter((e) => e.day === sel);
  const revision = REVISIONS.get(sel);
  const ticked = dayEntries.some((e) => e.user_id === meId);

  return (
    <section className="card daypanel">
      <h2>{sel === todayKey ? "اليوم" : "يوم محدد"} · <span className="muted">{pretty(sel)}</span></h2>
      {deadline && <p className="muted note">🎯 موعد الوصول إلى البيت <bdi>{ar(deadline)}</bdi></p>}
      {revision && (
        <p className="rev-note">📖 يوم مراجعة: من البيت <bdi>{ar(revision.from)}</bdi> إلى البيت <bdi>{ar(revision.to)}</bdi></p>
      )}
      {(!revision || ticked) && <DayCheck
        k={sel}
        label="حفظتُ أبيات هذا اليوم"
        plan={plan}
        entries={entries}
        meId={meId}
        busy={busy}
        applied={applied}
        posAt={posAt}
        reached={reached}
        onToggle={onToggle}
      />}
      {dayEntries.length > 0 && (
        <ul className="history">
          {dayEntries.map((e) => (
            <li key={e.id}>
              <span>{arName(profiles.find((p) => p.id === e.user_id)?.name)}</span>
              <div className="hist-right">
                <bdi className="nums">{label(e.from_verse, e.to_verse)}</bdi>
                {e.user_id === meId && (
                  <button className="link danger" onClick={() => onRemove(e.id)}>حذف</button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/* ---------- revision days ---------- */
const RevisionInfo = ({ r }) => (
  <div className="goal-main">
    <strong>{longDate(parse(r.day))}</strong>
    <span className="block goal-line">من البيت <bdi>{ar(r.from)}</bdi> إلى البيت <bdi>{ar(r.to)}</bdi></span>
  </div>
);

function ProposeRevision({ pending, onPropose, onWithdraw }) {
  const [day, setDay] = useState("");
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const [msg, setMsg] = useState("");

  const submit = async () => {
    const error = await onPropose(day, Number(a), Number(b));
    setMsg(error || "تم إرسال الاقتراح ✓");
    if (!error) {
      setDay("");
      setA("");
      setB("");
    }
  };

  return (
    <section className="card">
      <h2>اقتراح يوم مراجعة</h2>
      <ul className="goals">
        {pending.map((r) => (
          <li key={r.day} className="goal">
            <RevisionInfo r={r} />
            <span className="muted">بانتظار الموافقة</span>
            <button className="link danger" onClick={() => onWithdraw(r.day)}>سحب</button>
          </li>
        ))}
      </ul>
      <div className="month-form">
        <label>
          من البيت
          <input type="number" min="1" max={TOTAL} value={a} onChange={(e) => setA(e.target.value)} />
        </label>
        <label>
          إلى البيت
          <input type="number" min="1" max={TOTAL} value={b} onChange={(e) => setB(e.target.value)} />
        </label>
        <label>
          التاريخ
          <input type="date" min={key(new Date())} value={day} onChange={(e) => setDay(e.target.value)} />
        </label>
      </div>
      <button className="check" onClick={submit}>إرسال الاقتراح</button>
      {msg && <p className="muted note" role="status">{msg}</p>}
    </section>
  );
}

function RevisionsManager({ revisions, shared, onAdd, onRemove }) {
  const [day, setDay] = useState("");
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const sorted = [...revisions].sort((x, y) => (x.day < y.day ? -1 : 1));

  const submit = () => {
    if (onAdd(day, Number(a), Number(b))) {
      setDay("");
      setA("");
      setB("");
    }
  };

  return (
    <section className="card">
      <h2>أيام المراجعة</h2>
      <ul className="goals">
        {sorted.map((r) => (
          <li key={r.day} className="goal">
            <div className="goal-main">
              <strong>{longDate(parse(r.day))}</strong>
              <span className="block goal-line">من البيت <bdi>{ar(r.from)}</bdi> إلى البيت <bdi>{ar(r.to)}</bdi></span>
            </div>
            <button className="link danger" onClick={() => onRemove(r.day)}>حذف</button>
          </li>
        ))}
      </ul>

      <div className="month-form">
        <label>
          من البيت
          <input type="number" min="1" max={TOTAL} value={a} onChange={(e) => setA(e.target.value)} />
        </label>
        <label>
          إلى البيت
          <input type="number" min="1" max={TOTAL} value={b} onChange={(e) => setB(e.target.value)} />
        </label>
        <label>
          التاريخ
          <input type="date" value={day} onChange={(e) => setDay(e.target.value)} />
        </label>
      </div>
      <button className="check" onClick={submit}>إضافة يوم مراجعة</button>
      {!shared && (
        <p className="muted note">
          أيام المراجعة تُحفظ على هذا الجهاز فقط. لتراها ياسمين أنشئي جدول revisions في Supabase.
        </p>
      )}
    </section>
  );
}

/* ---------- monthly plans manager ---------- */
function MonthsManager({ months, customIds, shared, onAdd, onRemove }) {
  const last = months[months.length - 1];
  const defStart = key(addDays(parse(last.end), 1));
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [target, setTarget] = useState("");
  const startV = start || defStart;
  const endV = end || key(addDays(parse(startV), 29));

  const submit = () => {
    if (onAdd(startV, endV, Number(target))) {
      setStart("");
      setEnd("");
      setTarget("");
    }
  };

  return (
    <section className="card">
      <h2>خطط الأشهر</h2>
      <ul className="goals">
        {months.map((m) => (
          <li key={m.start} className="goal">
            <div className="goal-main">
              <strong>{m.title}</strong>
              <span className="muted block">
                {longDate(parse(m.start))} ← {longDate(parse(m.end))}
              </span>
              <span className="block goal-line">الهدف: البيت <bdi>{ar(m.target)}</bdi></span>
            </div>
            {customIds.has(String(m.id)) && (
              <button className="link danger" onClick={() => onRemove(m.id)}>حذف</button>
            )}
          </li>
        ))}
      </ul>

      <p className="sub">إضافة شهر جديد (بعد {longDate(parse(last.end))})</p>
      <div className="month-form">
        <label>
          من
          <input type="date" value={startV} onChange={(e) => setStart(e.target.value)} />
        </label>
        <label>
          إلى
          <input type="date" value={endV} onChange={(e) => setEnd(e.target.value)} />
        </label>
        <label>
          الوصول إلى البيت
          <input
            type="number"
            min={last.target + 1}
            max={TOTAL}
            placeholder={`أكبر من ${last.target}`}
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          />
        </label>
      </div>
      <button className="check" onClick={submit}>إضافة الشهر</button>
      {!shared && (
        <p className="muted note">
          الأشهر المضافة تُحفظ على هذا الجهاز فقط. لمشاركتها بينكما أنشئي جدول plan_months في Supabase.
        </p>
      )}
    </section>
  );
}

/* ---------- calendar ---------- */
const DAY_NAMES = ["السبت", "الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة"];
const monthTitle = (d) => d.toLocaleDateString("ar-EG-u-nu-latn", { month: "long", year: "numeric" });
const monthId = (d) => `${d.getFullYear()}-${d.getMonth()}`;
// months offered in the picker (the study plan runs Nov 2026 – Feb 2027)
const PICKER_FROM = new Date(2026, 9, 1);

function HistoryCalendar({ entries, profiles, meId, plan, applied, onApply, sel, setSel }) {
  const now = new Date();
  const todayKey = key(now);
  const thisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const [month, setMonth] = useState(thisMonth);
  const [who, setWho] = useState(meId);

  const mine = entries.filter((e) => e.user_id === who);
  const logged = new Set(mine.map((e) => e.day));
  const person = profiles.find((p) => p.id === who);
  const reached = Math.max(person?.memorized_upto ?? 0, ...mine.map((e) => e.to_verse));
  const first = mine.length ? mine.map((e) => e.day).sort()[0] : null;
  const deadlines = new Map(MONTHS.map((x) => [x.end, x.target]));

  const y = month.getFullYear();
  const m = month.getMonth();
  const offset = (month.getDay() + 1) % 7; // week starts on Saturday
  const total = new Date(y, m + 1, 0).getDate();
  const cells = [...Array(offset).fill(null), ...Array.from({ length: total }, (_, i) => i + 1)];

  const status = (k) => {
    if (logged.has(k) || isCovered(plan, k, reached)) return "done";
    // red only on planned days (e.g. Mon/Tue/Wed); other days stay plain if not logged
    if (first && k >= first && k < todayKey && isPlannedDay(plan, k)) return "miss";
    if (isPlannedDay(plan, k)) return "plan";
    return "";
  };
  // verses to print inside a day: what was logged, otherwise what the schedule assigns
  const versesFor = (k) => {
    const r = REVISIONS.get(k);
    if (r) return label(r.from, r.to);
    const day = mine.filter((e) => e.day === k);
    if (day.length)
      return label(Math.min(...day.map((e) => e.from_verse)), Math.max(...day.map((e) => e.to_verse)));
    const sc = applied ? scheduleFor(plan, k) : null;
    return sc ? label(sc.lo, sc.hi) : null;
  };

  const go = (n) => setMonth(new Date(y, m + n, 1));
  const goToday = () => {
    setMonth(thisMonth);
    setSel(todayKey);
  };
  const lastD = parse(lastEnd());
  const pickCount = Math.max(15, (lastD.getFullYear() - PICKER_FROM.getFullYear()) * 12 + lastD.getMonth() - PICKER_FROM.getMonth() + 2);
  const pickMonths = Array.from(
    { length: pickCount },
    (_, i) => new Date(PICKER_FROM.getFullYear(), PICKER_FROM.getMonth() + i, 1)
  );
  if (!pickMonths.some((d) => monthId(d) === monthId(month))) pickMonths.push(month);

  return (
    <section className="card">
      <h2>التقويم</h2>

      {profiles.length > 1 && (
        <div className="chips who-tabs" role="group" aria-label="الشخص">
          {profiles.map((p) => (
            <button
              key={p.id}
              className={p.id === who ? "chip wide on" : "chip wide"}
              aria-pressed={p.id === who}
              onClick={() => setWho(p.id)}
            >
              {arName(p.name)}
            </button>
          ))}
        </div>
      )}

      <div className="cal-head">
        <button className="cal-nav" onClick={() => go(-1)} aria-label="الشهر السابق">›</button>
        <select
          className="cal-select"
          value={monthId(month)}
          onChange={(e) => {
            const [yy, mm] = e.target.value.split("-").map(Number);
            setMonth(new Date(yy, mm, 1));
          }}
          aria-label="اختيار الشهر"
        >
          {pickMonths.map((d) => (
            <option key={monthId(d)} value={monthId(d)}>{monthTitle(d)}</option>
          ))}
        </select>
        <button className="cal-nav" onClick={() => go(1)} aria-label="الشهر التالي">‹</button>
      </div>

      <div className="cal-tools">
        <button className="link" onClick={goToday} disabled={monthId(month) === monthId(thisMonth) && sel === todayKey}>
          العودة إلى اليوم
        </button>
        <label className="cal-switch">
          <input type="checkbox" checked={applied} onChange={(e) => onApply(e.target.checked)} />
          إظهار أبيات كل يوم
        </label>
      </div>

      <div className="cal-grid cal-names">
        {DAY_NAMES.map((n) => (
          <span key={n}>{n}</span>
        ))}
      </div>
      <div className="cal-grid">
        {cells.map((d, i) => {
          if (d === null) return <span key={`e${i}`} />;
          const k = key(new Date(y, m, d));
          const v = versesFor(k);
          return (
            <button
              key={k}
              className={`cal-day ${status(k)} ${REVISIONS.has(k) ? "rev" : ""} ${k === sel ? "sel" : ""} ${k === todayKey ? "today" : ""} ${deadlines.has(k) ? "deadline" : ""}`}
              onClick={() => setSel(k)}
              aria-label={pretty(k)}
            >
              <span className="cal-num">{d}</span>
              {v && <bdi className="cal-v">{v}</bdi>}
            </button>
          );
        })}
      </div>

      <p className="cal-legend muted">
        <span className="dot done" /> محفوظ <span className="dot miss" /> فاتها يوم مخطَّط <span className="dot plan" /> يوم مخطَّط <span className="dot goal" /> موعد الإختبار <span className="dot rev" /> مراجعة
      </p>
    </section>
  );
}
