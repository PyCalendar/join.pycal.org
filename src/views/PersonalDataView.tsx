import { agreementPath, isSignedDocId, PATHS } from "../config";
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
import { BanCard, relevantBan } from "./BanCard";
import { Actions, ButtonLink, Contents, type Section, Sections, Submit } from "./Parts";
import { ReopenLine } from "./ReopenLine";

/** How many of a person's own admin entries the page lists; the download has them all. */
export const ADMIN_SHOWN = 100;

const t = copy.data;

/** The line about where the person stands, from their derived state. */
function agreementLine(a: Record<string, unknown> | null) {
  const s = copy.status;
  const date = (v: unknown) => utcDateTime(String(v ?? ""));
  switch (a?.derived) {
    case undefined:
      return <p>{s.notAgreed}</p>;
    case "active":
      return (
        <p>
          {s.agreed} {a.state === "active" && fillParts(t.since, { date: date(a.state_since) })}
        </p>
      );
    case "resign_required":
      return <p>{fillParts(s.resign, { date: date(a.deadline) })}</p>;
    case "grace":
      return <p>{fillParts(s.grace, { date: date(a.lapse_at) })}</p>;
    case "left":
      return <p>{fillParts(s.left, { date: date(a.state_since) })}</p>;
    default:
      return <p>{s.lapsed}</p>;
  }
}

function logLine(row: LogRow, ctx: Context) {
  return (
    <li>
      {fillParts(t.logEntry, {
        date: utcDateTime(row.ts),
        says: <>{sentenceHtml(describe(row, ctx))}</>,
      })}
    </li>
  );
}

export interface DataViewProps {
  data: PersonalData;
  /** The GitHub id the page is about, for someone with no subject. */
  githubId: number;
  origin: string;
  /** When the person viewing signed in, to mark their current sign-in; null for a file. */
  signedInAt: Date | null;
  /** Whether the download and delete forms show: on the person's own page only. */
  forms: boolean;
}

/**
 * A person's data in plain words (plan 3.29, 2.3): their account, agreement, signatures,
 * sign-ins, gate closes and log. Admin entries come last, folded away.
 */
export function PersonalDataView({ data, githubId, origin, signedInAt, forms }: DataViewProps) {
  const pid = data.person?.pid ?? null;
  const pids = personPids(data);
  const ctx: Context = { pids, repos: data.repos, origin };
  const newest = [...data.audit].reverse();
  const about = newest.filter((r) => isAboutThem(r, pids));
  const asAdmin = newest.filter((r) => !isAboutThem(r, pids));
  const current = signedInAt?.toISOString();
  const now = new Date().toISOString();
  const ban = relevantBan(data.bans, now);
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
        <>
          {agreementLine(data.agreement)}
          {ban !== undefined && <BanCard ban={ban} now={now} />}
        </>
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
              {data.sessions.map((s) => (
                <li>
                  {fillParts(t.session, {
                    date: utcDateTime(s.created_at),
                    end: utcDateTime(s.expires_at),
                  })}
                  {current !== undefined && Date.parse(s.created_at) === Date.parse(current) && (
                    <> {t.thisSession}</>
                  )}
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
      title: t.signedTitle,
      body: (
        <>
          <ul class="links">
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
      title: t.reopensTitle,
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
          <ul>{about.map((r) => logLine(r, ctx))}</ul>
        )}
        {asAdmin.length > 0 && (
          <details>
            <summary>{t.adminTitle}</summary>
            <p>
              {t.adminIntro} {fillParts(t.adminKept, { years: KEPT.adminLinkYears })}
            </p>
            <ul>{asAdmin.slice(0, ADMIN_SHOWN).map((r) => logLine(r, ctx))}</ul>
            {asAdmin.length > ADMIN_SHOWN && (
              <p>{fillParts(t.adminMore, { count: asAdmin.length - ADMIN_SHOWN })}</p>
            )}
          </details>
        )}
      </>
    ),
  });
  if (forms) {
    sections.push({
      id: "download",
      title: t.downloadTitle,
      body: (
        <form method="post" action={PATHS.exportData}>
          <Actions>
            <Submit primary>{copy.status.exportData}</Submit>
            <ButtonLink href={PATHS.erase}>{copy.status.erase}</ButtonLink>
          </Actions>
        </form>
      ),
    });
  }
  return (
    <>
      {forms && <Contents title={copy.contents} sections={sections} />}
      <Sections sections={sections} />
    </>
  );
}
