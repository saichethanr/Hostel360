// Demand, collection and balance (DCB) reports, separately for Mess and
// Admission fees: monthly, annual (academic year) and instant (now).
// Collection is what payments settled against each due; the challan is the
// paper challan number for recorded challans, or the app receipt number.
import { useState } from "react";
import { ArrowDownToLine, Printer } from "lucide-react";
import { payKind } from "../server/challan";
import {
  dateName,
  downloadCsv,
  money,
  monthName,
  type Demand,
  type Payment,
  type Student,
  type Workspace,
} from "./lib";

type Kind = "Mess" | "Admission";
type View = "Monthly" | "Annual" | "Instant";
type Paid = { payment: Payment; amount: number };
const heads = ["Management", "Fund", "Establishment"];

// Academic year of a month, July to June: 2026-09 → 2026-2027.
const yearOf = (period: string) => {
  const y = Number(period.slice(0, 4));
  return Number(period.slice(5, 7)) >= 7 ? `${y}-${y + 1}` : `${y - 1}-${y}`;
};
const challanOf = (p: Payment) =>
  p.reference.startsWith("Challan ") ? p.reference.slice(8) : p.receipt;
const sumOf = <T,>(rows: T[], get: (row: T) => number) =>
  rows.reduce((total, row) => total + get(row), 0);

export function DcbReports({ data }: { data: Workspace }) {
  const [kind, setKind] = useState<Kind>("Mess");
  const [view, setView] = useState<View>("Monthly");
  const [search, setSearch] = useState("");
  const [owing, setOwing] = useState(false);
  const payments = new Map(
    data.payments.filter((p) => !p.reversed_at).map((p) => [p.id, p]),
  );
  const paid = new Map<number, Paid[]>();
  for (const a of data.allocations || []) {
    const payment = payments.get(a.payment_id);
    if (!payment || a.amount <= 0) continue;
    paid.set(a.demand_id, [
      ...(paid.get(a.demand_id) || []),
      { payment, amount: a.amount },
    ]);
  }
  const all = data.demands.filter((d) => payKind(d.category) === kind);
  const months = [
    ...new Set(
      kind === "Mess"
        ? all.filter((d) => /^\d{4}-\d{2}$/.test(d.period)).map((d) => d.period)
        : data.payments
            .filter((p) => payKind(p.category) === "Admission")
            .map((p) => p.date.slice(0, 7)),
    ),
  ]
    .sort()
    .reverse();
  const years = [
    ...new Set(
      kind === "Mess"
        ? months.map(yearOf)
        : all.map((d) => d.period).filter((p) => /^\d{4}-\d{4}$/.test(p)),
    ),
  ]
    .sort()
    .reverse();
  const [month, setMonth] = useState("");
  const [year, setYear] = useState("");
  const m = months.includes(month) ? month : months[0] || "";
  const ay = years.includes(year) ? year : years[0] || "";
  const due = (d: Demand) => d.amount + d.adjustment;
  const collected = (ds: Demand[]) =>
    sumOf(ds, (d) => sumOf(paid.get(d.id) || [], (x) => x.amount));
  const challans = (ds: Demand[]) => {
    const seen = new Map<number, Paid>();
    for (const d of ds)
      for (const x of paid.get(d.id) || []) {
        const old = seen.get(x.payment.id);
        seen.set(x.payment.id, {
          payment: x.payment,
          amount: (old?.amount || 0) + x.amount,
        });
      }
    return [...seen.values()].sort((a, b) =>
      a.payment.date.localeCompare(b.payment.date),
    );
  };
  // The dues this report covers, and those before it (previous balance).
  const inReport = (d: Demand) =>
    view === "Instant"
      ? true
      : kind === "Mess"
        ? view === "Monthly"
          ? d.period === m
          : /^\d{4}-\d{2}$/.test(d.period) &&
            yearOf(d.period) === ay &&
            !/previous/i.test(d.description)
        : view === "Annual"
          ? d.period === ay
          : true;
  const before = (d: Demand) =>
    view === "Instant" || (kind === "Admission" && view === "Monthly")
      ? false
      : kind === "Mess"
        ? !inReport(d) &&
          (view === "Monthly"
            ? d.period < m
            : d.period < `${ay.slice(0, 4)}-07` ||
              /previous/i.test(d.description))
        : d.period < ay;
  const advance = (s: Student) =>
    sumOf(
      (data.credits || []).filter(
        (c) => c.student_id === s.id && payKind(c.category) === kind,
      ),
      (c) => c.credit,
    );
  const rows = data.students
    .map((s) => {
      const mine = all.filter((d) => d.student_id === s.id);
      const ds = mine.filter(inReport),
        old = mine.filter(before);
      // Admission monthly: collections received during the month.
      const monthPaid =
        kind === "Admission" && view === "Monthly"
          ? challans(mine).filter((x) => x.payment.date.startsWith(m))
          : null;
      const previous = sumOf(old, (d) => d.balance);
      const demand = sumOf(ds, due);
      const collection = monthPaid
        ? sumOf(monthPaid, (x) => x.amount)
        : collected(ds);
      const balance = monthPaid
        ? sumOf(mine, (d) => d.balance)
        : demand - collection;
      return {
        s,
        ds,
        previous,
        demand,
        collection,
        balance,
        total: previous + balance,
        advance: advance(s),
        challans: monthPaid || challans(ds),
        byHead: heads.map((h) => {
          const hs = ds.filter((d) => d.category === h);
          const c = collected(hs);
          return {
            demand: sumOf(hs, due),
            collection: c,
            balance: sumOf(hs, due) - c,
            challans: challans(hs),
          };
        }),
      };
    })
    .filter(
      (r) =>
        (r.ds.length ||
          r.previous ||
          r.challans.length ||
          (view === "Instant" && r.advance)) &&
        (!owing || r.total > 0) &&
        [r.s.name, r.s.code, r.s.department, r.s.room].some((v) =>
          v.toLowerCase().includes(search.toLowerCase()),
        ),
    );
  const totals = {
    previous: sumOf(rows, (r) => r.previous),
    demand: sumOf(rows, (r) => r.demand),
    collection: sumOf(rows, (r) => r.collection),
    balance: sumOf(rows, (r) => r.balance),
    total: sumOf(rows, (r) => r.total),
    advance: sumOf(rows, (r) => r.advance),
  };
  const perHead = kind === "Admission" && view === "Annual";
  // Previous balance shows when there is one; Total balance always shows.
  const withTotal =
    view !== "Instant" && !(kind === "Admission" && view === "Monthly");
  const showPrevious = withTotal && totals.previous !== 0;
  const title =
    view === "Instant"
      ? `${kind} · current position on ${dateName(data.today)}`
      : view === "Monthly"
        ? `${kind} · ${m ? monthName(m) : "no months yet"}${kind === "Admission" ? " collections" : ""}`
        : `${kind} · academic year ${ay || "—"}`;
  const challanCell = (list: Paid[]) =>
    list.length ? (
      list.map((x) => (
        <span className="challan" key={x.payment.id}>
          <strong>{challanOf(x.payment)}</strong>
          <small>
            {dateName(x.payment.date)} · {money(x.amount)}
          </small>
        </span>
      ))
    ) : (
      <small>—</small>
    );
  const exportCsv = () =>
    downloadCsv(
      `jss-pda-${kind.toLowerCase()}-${view.toLowerCase()}-${view === "Monthly" ? m : view === "Annual" ? ay : data.today}.csv`,
      [
        "Hostel ID",
        "Name",
        "Class",
        "Room",
        ...(showPrevious ? ["Previous balance"] : []),
        ...(perHead
          ? heads.flatMap((h) => [
              `${h} demand`,
              `${h} collection`,
              `${h} challan`,
              `${h} balance`,
            ])
          : ["Demand", "Collection", "Challan no.", "Challan date", "Balance"]),
        ...(withTotal ? ["Total balance"] : []),
        ...(view === "Instant" ? ["Advance"] : []),
      ],
      rows.map((r) => [
        r.s.code,
        r.s.name,
        `${r.s.course} ${r.s.department} Year ${r.s.year}`,
        r.s.room,
        ...(showPrevious ? [r.previous / 100] : []),
        ...(perHead
          ? r.byHead.flatMap((h) => [
              h.demand / 100,
              h.collection / 100,
              h.challans
                .map((x) => `${challanOf(x.payment)} (${x.payment.date})`)
                .join("; "),
              h.balance / 100,
            ])
          : [
              r.demand / 100,
              r.collection / 100,
              r.challans.map((x) => challanOf(x.payment)).join("; "),
              r.challans.map((x) => x.payment.date).join("; "),
              r.balance / 100,
            ]),
        ...(withTotal ? [r.total / 100] : []),
        ...(view === "Instant" ? [r.advance / 100] : []),
      ]),
    );
  return (
    <section className="panel dcb-report">
      <div className="panel-heading">
        <div>
          <h2>{title}</h2>
          <p>
            {view === "Instant"
              ? "Every due raised so far, what has been collected against it and what is still due now."
              : view === "Monthly" && kind === "Mess"
                ? "The month's mess bill, what was collected against it with the challan numbers and dates, and what is still due. Previous balance is unpaid bills from earlier months."
                : view === "Monthly"
                  ? "Admission fee collections received during the month, with challan numbers and dates, and each student's admission balance now."
                  : kind === "Mess"
                    ? "The academic year's mess bills (July to June), collections against them and what is still due. Previous balance is from earlier years."
                    : "The academic year's admission fees by account, collections with challan numbers and dates, and what is still due. Previous balance is from earlier years."}
          </p>
        </div>
        <div className="report-actions">
          <button className="button secondary" onClick={exportCsv}>
            <ArrowDownToLine size={16} /> Export CSV
          </button>
          <button className="button secondary" onClick={() => window.print()}>
            <Printer size={16} /> Print
          </button>
        </div>
      </div>
      <div className="table-toolbar report-controls">
        <div className="tabs" aria-label="Fees">
          {(["Mess", "Admission"] as const).map((k) => (
            <button
              key={k}
              className={kind === k ? "active" : ""}
              onClick={() => setKind(k)}
            >
              {k}
            </button>
          ))}
        </div>
        <div className="tabs" aria-label="Report">
          {(["Monthly", "Annual", "Instant"] as const).map((v) => (
            <button
              key={v}
              className={view === v ? "active" : ""}
              onClick={() => setView(v)}
            >
              {v === "Instant" ? "Instant (now)" : v}
            </button>
          ))}
        </div>
        {view === "Monthly" && (
          <select
            aria-label="Month"
            value={m}
            onChange={(e) => setMonth(e.target.value)}
          >
            {months.map((p) => (
              <option key={p} value={p}>
                {monthName(p)}
              </option>
            ))}
          </select>
        )}
        {view === "Annual" && (
          <select
            aria-label="Academic year"
            value={ay}
            onChange={(e) => setYear(e.target.value)}
          >
            {years.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        )}
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search name, Hostel ID or room…"
          aria-label="Search students"
        />
        <label className="confirm-check">
          <input
            type="checkbox"
            checked={owing}
            onChange={(e) => setOwing(e.target.checked)}
          />
          Only with a balance
        </label>
      </div>
      <div className="report-summary">
        {showPrevious && (
          <div>
            <small>Previous balance</small>
            <strong>{money(totals.previous)}</strong>
          </div>
        )}
        <div>
          <small>Demand</small>
          <strong>{money(totals.demand)}</strong>
        </div>
        <div>
          <small>Collection</small>
          <strong>{money(totals.collection)}</strong>
        </div>
        <div>
          <small>{withTotal ? "Total balance" : "Balance"}</small>
          <strong className={totals.total > 0 ? "due" : ""}>
            {money(withTotal ? totals.total : totals.balance)}
          </strong>
        </div>
        {view === "Instant" && (
          <div>
            <small>Advance held</small>
            <strong>{money(totals.advance)}</strong>
          </div>
        )}
        <div>
          <small>Students</small>
          <strong>{rows.length}</strong>
        </div>
      </div>
      <div className="table-scroll">
        <table className="report-table">
          <thead>
            {perHead && (
              <tr className="group-row">
                <th colSpan={showPrevious ? 4 : 3} />
                {heads.map((h) => (
                  <th key={h} colSpan={3} className="group">
                    {h} account
                  </th>
                ))}
                <th />
              </tr>
            )}
            <tr>
              <th>#</th>
              <th className="sticky-col">Student</th>
              <th>Class · Room</th>
              {showPrevious && <th className="num">Previous balance</th>}
              {perHead ? (
                heads.flatMap((h) => [
                  <th key={`${h}d`} className="num group-start">
                    Demand
                  </th>,
                  <th key={`${h}c`}>Collection · challan no. / date</th>,
                  <th key={`${h}b`} className="num">
                    Balance
                  </th>,
                ])
              ) : (
                <>
                  <th className="num">Demand</th>
                  <th className="num">Collection</th>
                  <th>Challan no. / date</th>
                  <th className="num">Balance</th>
                </>
              )}
              {withTotal && <th className="num">Total balance</th>}
              {view === "Instant" && <th className="num">Advance</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={r.s.id}>
                <td className="muted">{i + 1}</td>
                <td className="sticky-col">
                  <strong>{r.s.name}</strong>
                  <small>{r.s.code}</small>
                </td>
                <td>
                  {r.s.course === "Diploma"
                    ? `${r.s.department} · Year ${r.s.year}`
                    : `${r.s.course} · Year ${r.s.year}`}
                  <small>Room {r.s.room || "—"}</small>
                </td>
                {showPrevious && (
                  <td className="num">
                    {r.previous ? money(r.previous) : "—"}
                  </td>
                )}
                {perHead ? (
                  r.byHead.flatMap((h, j) => [
                    <td key={`${j}d`} className="num group-start">
                      {h.demand ? money(h.demand) : "—"}
                    </td>,
                    <td key={`${j}c`}>
                      {h.collection ? (
                        <strong>{money(h.collection)}</strong>
                      ) : null}
                      {challanCell(h.challans)}
                    </td>,
                    <td
                      key={`${j}b`}
                      className={`num ${h.balance > 0 ? "due" : ""}`}
                    >
                      {h.demand ? money(h.balance) : "—"}
                    </td>,
                  ])
                ) : (
                  <>
                    <td className="num">{r.demand ? money(r.demand) : "—"}</td>
                    <td className="num">
                      {r.collection ? money(r.collection) : "—"}
                    </td>
                    <td>{challanCell(r.challans)}</td>
                    <td className={`num ${r.balance > 0 ? "due" : ""}`}>
                      {money(r.balance)}
                    </td>
                  </>
                )}
                {withTotal && (
                  <td className={`num strong ${r.total > 0 ? "due" : ""}`}>
                    {money(r.total)}
                  </td>
                )}
                {view === "Instant" && (
                  <td className="num">{r.advance ? money(r.advance) : "—"}</td>
                )}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td />
              <td colSpan={2} className="sticky-col">
                <strong>Total · {rows.length} students</strong>
              </td>
              {showPrevious && (
                <td className="num">{money(totals.previous)}</td>
              )}
              {perHead ? (
                heads.flatMap((h, j) => {
                  const d = sumOf(rows, (r) => r.byHead[j].demand),
                    c = sumOf(rows, (r) => r.byHead[j].collection);
                  return [
                    <td key={`${h}d`} className="num group-start">
                      {money(d)}
                    </td>,
                    <td key={`${h}c`}>{money(c)}</td>,
                    <td key={`${h}b`} className="num">
                      {money(d - c)}
                    </td>,
                  ];
                })
              ) : (
                <>
                  <td className="num">{money(totals.demand)}</td>
                  <td className="num">{money(totals.collection)}</td>
                  <td />
                  <td className="num">{money(totals.balance)}</td>
                </>
              )}
              {withTotal && <td className="num">{money(totals.total)}</td>}
              {view === "Instant" && (
                <td className="num">{money(totals.advance)}</td>
              )}
            </tr>
          </tfoot>
        </table>
      </div>
      {!rows.length && <p className="notice">No students match this report.</p>}
    </section>
  );
}
