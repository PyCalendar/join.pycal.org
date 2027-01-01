import { agreementPath, isSignedDocId } from "../config";
import { copy, fillParts } from "../copy";
import { type PersonalData, personPids } from "../lib/personal-data";
import {
  type Context,
  describe,
  isAboutThem,
  isRetired,
  itemPiece,
  type LogRow,
  sentenceHtml,
} from "../lib/plain-data";
import { KEPT } from "../lib/privacy";
import { utcDateTime } from "../lib/time";
import { BanDetails, relevantBan } from "./BanDetails";
import { Badge, type Section, Sections, Table } from "./Parts";
import { ReopenLine } from "./ReopenLine";
import { standingText } from "./standing";

/** How many of a person's own admin entries the page lists; the download has them all. */
export const ADMIN_SHOWN = 100;

const t = copy.data;

/** `rows` of the log, newest first, as a table people can scan by date. */
function LogTable({ name, rows, ctx }: { name: string; rows: LogRow[]; ctx: Context }) {
  return (
    <Table name={name} head={[t.logWhen, t.logWhat]}>
      {rows.map((row) => (
        <tr>
          <td>
            <time datetime={row.ts}>{utcDateTime(row.ts)}</time>
          </td>
          <td>{sentenceHtml(describe(row, ctx))}</td>
        </tr>
      ))}
    </Table>
  );
}

export interface DataViewProps {
  data: PersonalData;
  /** The GitHub id the page is about, for someone with no subject. */
  githubId: number;
  origin: string;
  /** When the person viewing signed in, to mark their current sign-in; null for a file. */
  signedInAt: Date | null;
}

/**
 * A person's data in plain words: their account, agreement, signatures,
 * sign-ins, gate closes and log. Admin entries come last, folded away.
 */
export function PersonalDataView({ data, githubId, origin, signedInAt }: DataViewProps) {
  const pid = data.person?.pid ?? null;
  const pids = personPids(data);
  const ctx: Context = { pids, repos: data.repos, origin };
  const newest = [...data.audit].reverse();
  const about = newest.filter((r) => isAboutThem(r, pids));
  const asAdmin = newest.filter((r) => !isAboutThem(r, pids));
  const isCurrent = (s: { created_at: string }) =>
    Date.parse(s.created_at) === signedInAt?.getTime();
  // The one they're using first, then the newest.
  const sessions = [...data.sessions].sort(
    (a, b) =>
      Number(isCurrent(b)) - Number(isCurrent(a)) ||
      Date.parse(b.created_at) - Date.parse(a.created_at),
  );
  const now = new Date().toISOString();
  const ban = relevantBan(data.bans, now);
  const { head, text } = standingText(data.agreement);
  const sections: Section[] = [
    {
      id: "account",
      title: t.accountTitle,
      body: (
        <p>
          {fillParts(t.account, { id: data.person?.github_id ?? githubId })}{" "}
          {data.person
            ? fillParts(t.accountKept, { date: utcDateTime(data.person.created_at) })
            : t.accountSessionOnly}
        </p>
      ),
    },
    {
      id: "agreement",
      title: t.agreementTitle,
      body: (
        <p>
          <strong>{head}.</strong> {text}
        </p>
      ),
    },
    {
      id: "sign-ins",
      title: t.sessionsTitle,
      body: (
        <>
          {data.sessions.length === 0 ? (
            <p>{t.noSessions}</p>
          ) : (
            <ul>
              {sessions.map((s) => (
                <li>
                  {isCurrent(s) && (
                    <>
                      <Badge tone="stable">{t.thisSession}</Badge>{" "}
                    </>
                  )}
                  {fillParts(t.session, {
                    date: utcDateTime(s.created_at),
                    end: utcDateTime(s.expires_at),
                  })}
                </li>
              ))}
            </ul>
          )}
          <p>{fillParts(t.sessionsKept, { hours: KEPT.signInHours })}</p>
        </>
      ),
    },
  ];
  // The parts that only some people have go where they belong in the list.
  const addAfter = (id: string, section: Section) =>
    sections.splice(sections.findIndex((s) => s.id === id) + 1, 0, section);
  if (data.signatures.length > 0) {
    addAfter("agreement", {
      id: "signed",
      title: copy.status.signedTitle,
      body: (
        <>
          <ul>
            {data.signatures.map((g) => {
              const name = isSignedDocId(g.doc_id) ? copy.docNames[g.doc_id] : g.doc_id;
              return (
                <li>
                  <a href={`${origin}${agreementPath(g.doc_id, g.version)}`}>
                    {fillParts(t.signedLine, {
                      doc: name,
                      version: g.version,
                      date: utcDateTime(g.signed_at),
                    })}
                  </a>
                  {isRetired(g.doc_id) && <> {t.retired}</>}
                </li>
              );
            })}
          </ul>
          <p>{t.method}</p>
        </>
      ),
    });
  }
  if (data.links.length > 0) {
    addAfter("account", {
      id: "admin-codes",
      title: t.keptTitle,
      body: (
        <>
          <p>{t.keptIntro}</p>
          <ul>
            {data.links.map((l) => (
              <li>{fillParts(t.keptLine, { pid: l.pid, date: utcDateTime(l.keep_until) })}</li>
            ))}
          </ul>
        </>
      ),
    });
  }
  if (data.closes.length > 0) {
    sections.push({
      id: "closes",
      title: t.closesTitle,
      body: (
        <>
          <ul>
            {data.closes.map((op) => {
              const item = itemPiece(op.repo, op.kind, op.number);
              const reason = op.cancelled as keyof typeof t.cancelReasons | null;
              if (reason !== null) {
                return (
                  <li>
                    {fillParts(t.closeCancelled, {
                      item,
                      reason: t.cancelReasons[reason] ?? reason,
                    })}
                  </li>
                );
              }
              return (
                <li>
                  {fillParts(op.status === "failed" ? t.closeFailed : t.closeQueued, { item })}
                </li>
              );
            })}
          </ul>
          <p>
            {fillParts(t.closesKept, {
              login: data.closes[0]?.login ?? "",
              days: KEPT.closingDays,
            })}
          </p>
        </>
      ),
    });
  }
  if (data.reopens.length > 0) {
    sections.push({
      id: "reopens",
      title: copy.status.reopenTitle,
      body: (
        <>
          <ul>
            {data.reopens.map((op) => (
              <li>
                <ReopenLine op={op} />
              </li>
            ))}
          </ul>
          <p>{fillParts(t.reopensKept, { days: KEPT.closingDays })}</p>
        </>
      ),
    });
  }
  sections.push({
    id: "log",
    title: t.logTitle,
    body: (
      <>
        {pid !== null && <p>{fillParts(t.logIntro, { pid: <code>{pid}</code> })}</p>}
        {data.heldBack ? (
          <p>{t.logLimited}</p>
        ) : about.length === 0 ? (
          <p>{t.noLog}</p>
        ) : (
          <LogTable name={t.logTitle} rows={about} ctx={ctx} />
        )}
      </>
    ),
  });
  if (asAdmin.length > 0) {
    const shown = asAdmin.slice(0, ADMIN_SHOWN);
    sections.push({
      id: "admin-log",
      title: t.adminTitle,
      body: (
        <>
          <p>
            {t.adminIntro} {fillParts(t.adminKept, { years: KEPT.adminLinkYears })}
          </p>
          <details>
            <summary>{fillParts(t.adminShow, { count: shown.length })}</summary>
            <LogTable name={t.adminTitle} rows={shown} ctx={ctx} />
            {asAdmin.length > ADMIN_SHOWN && (
              <p>{fillParts(t.adminMore, { count: asAdmin.length - ADMIN_SHOWN })}</p>
            )}
          </details>
        </>
      ),
    });
  }
  // A ban belongs right after where the person stands.
  const stands = sections.findIndex((s) => s.id === "agreement") + 1;
  return (
    <>
      <Sections sections={sections.slice(0, stands)} />
      {ban !== undefined && <BanDetails ban={ban} now={now} />}
      <Sections sections={sections.slice(stands)} />
    </>
  );
}
