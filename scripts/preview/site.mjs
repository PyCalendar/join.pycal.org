// The built site, running in Node with a made-up database and a made-up GitHub. Nothing here
// reaches the network or a real account: Miniflare hands every request the Worker makes to
// `outside`, and one nobody expected fails the run.
import { execFileSync } from "node:child_process";
import { createHash, createHmac, generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { BANS, KINDS, ORG, REQUIRED_DOCS, RETIRED_DOCS, SITE_REPO } from "../../src/config.ts";
import { SETTINGS } from "../../src/lib/settings.ts";
import { DAY_MS } from "../../src/lib/time.ts";

export const ORIGIN = "https://join.pycal.org";
const PEPPER = "preview-pepper-that-is-at-least-32-characters";
const INSTALLATION = 501;
const BOT = "@join:chat.example";

/** Everyone the fixtures know, by GitHub id. */
export const PEOPLE = {
  newcomer: 101,
  agreed: 102,
  renewing: 103,
  grace: 104,
  lapsed: 105,
  left: 106,
  suspended: 107,
  banned: 108,
  proposed: 109,
  reopening: 110,
  notReopened: 111,
  owner: 900,
  otherOwner: 901,
};

export const REPO = { id: 1, name: `${ORG}/icalendar` };
const REPOS = [
  { ...REPO, mode: "enforce", reopen: 1, packages: 1, guide: "https://example.org/contribute" },
  { id: 2, name: `${ORG}/recurring-ical-events`, mode: "observe", reopen: 0, packages: 1 },
  {
    id: 3,
    name: `${ORG}/a-repo-with-quite-a-long-name-indeed`,
    mode: "off",
    reopen: 0,
    packages: 0,
  },
];
/** An item on REPO the gate closed. */
export const CLOSED = 7;

const daysFrom = (now, days) => new Date(now + days * DAY_MS).toISOString();
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const macOf = (githubId) => createHmac("sha256", PEPPER).update(`ban-v1|${githubId}`).digest("hex");

/** Text as long and as varied as a real document's, with what the sanitizer lets through. */
function documentHtml(name) {
  const paragraph =
    "Every person who takes part agrees to treat others with care, to stay on the subject, and to say plainly what they did and why. ";
  const section = (n) =>
    `<h2 id="part-${n}">Part ${n} of the ${name}</h2><p>${paragraph.repeat(3)}</p><ul><li>One thing to do, with <a href="https://pycal.org/">a link</a>.</li><li>Another, with <code>a-rather-long-piece-of-code-that-cannot-break-anywhere</code>.</li></ul>`;
  return `<p>${paragraph}</p>${[1, 2, 3].map(section).join("")}`;
}

/** What GitHub, pycal.org and the Matrix server answer in this world. */
function outside(request) {
  const { hostname, pathname } = new URL(request.url);
  const json = (body, status = 200) => Response.json(body, { status });
  if (hostname === "pycal.org") {
    return new Response(`<html><body><main>${documentHtml("document")}</main></body></html>`);
  }
  if (hostname === "chat.example") {
    return json([
      { type: "m.room.join_rules", state_key: "", content: { join_rule: "invite" } },
      {
        type: "m.room.history_visibility",
        state_key: "",
        content: { history_visibility: "invited" },
      },
      {
        type: "m.room.member",
        state_key: "@someone:chat.example",
        content: { membership: "join" },
      },
    ]);
  }
  if (hostname !== "api.github.com") throw new Error(`unexpected request to ${request.url}`);
  if (pathname.endsWith("/access_tokens")) {
    return json({ token: "preview", expires_at: daysFrom(Date.now(), 1) }, 201);
  }
  const user = /^\/user\/(\d+)$/.exec(pathname)?.[1];
  if (user) return json({ id: Number(user), login: `person-${user}`, type: "User" });
  const login = /^\/users\/([\w-]+)$/.exec(pathname)?.[1];
  if (login) return json({ id: PEOPLE.newcomer, login, type: "User" });
  const member = /^\/orgs\/[^/]+\/memberships\/person-(\d+)$/.exec(pathname)?.[1];
  if (member) {
    const owner = Number(member) >= PEOPLE.owner;
    return owner ? json({ state: "active", role: "admin" }) : json({}, 404);
  }
  if (pathname === `/orgs/${ORG}/members`) {
    return json([PEOPLE.owner, PEOPLE.otherOwner].map((id) => ({ id, login: `person-${id}` })));
  }
  if (pathname === `/orgs/${ORG}/invitations`) return json([]);
  if (pathname.endsWith("/collaborators")) {
    return json([{ id: PEOPLE.owner, login: `person-${PEOPLE.owner}`, role_name: "admin" }]);
  }
  if (pathname.endsWith("/commits")) {
    return json([
      {
        sha: "0123456789abcdef0123456789abcdef01234567",
        commit: { committer: { date: daysFrom(Date.now(), -1) } },
      },
    ]);
  }
  throw new Error(`unexpected request to ${request.url}`);
}

/** Builds the Worker and starts it on an empty database with every migration applied. */
export async function startSite(root, outDir) {
  execFileSync(
    process.execPath,
    [
      join(root, "node_modules/wrangler/bin/wrangler.js"),
      "deploy",
      "--dry-run",
      "--outdir",
      outDir,
    ],
    {
      cwd: root,
      env: { ...process.env, WRANGLER_HIDE_BANNER: "true" },
      stdio: ["ignore", "ignore", "inherit"],
    },
  );
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const failures = [];
  const setting = (name) =>
    new RegExp(`^${name} = "([^"]+)"`, "m").exec(
      readFileSync(join(root, "wrangler.toml"), "utf8"),
    )[1];
  const options = convertV4MiniflareOptions({
    modules: true,
    script: readFileSync(join(outDir, "index.js"), "utf8"),
    compatibilityDate: setting("compatibility_date"),
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: ["DB"],
    bindings: {
      PUBLIC_ORIGIN: ORIGIN,
      SIGN_IN_CLIENT_ID: "preview",
      SIGN_IN_CLIENT_SECRET: "preview",
      JOIN_APP_CLIENT_ID: "preview",
      JOIN_INSTALLATION_ID: "77",
      JOIN_APP_PRIVATE_KEY: privateKey,
      GATE_APP_CLIENT_ID: "preview",
      GATE_WEBHOOK_SECRET: "preview",
      GATE_APP_PRIVATE_KEY: privateKey,
      MATRIX_HOMESERVER: "https://chat.example",
      MATRIX_ROOM_ID: "!room:chat.example",
      MATRIX_TOKEN: "preview",
      MATRIX_BOT_USER: BOT,
      MATRIX_EXPECTED_MEMBERS: BOT,
      EXPECTED_OWNER_IDS: `${PEOPLE.owner},${PEOPLE.otherOwner}`,
      CHECKS_HASH_KEY: "preview-checks-key-that-is-long-enough",
      BAN_PEPPER: PEPPER,
    },
    outboundService(request) {
      try {
        return outside(request);
      } catch (err) {
        failures.push(err.message);
        return new Response(err.message, { status: 500 });
      }
    },
  });
  const mf = new Miniflare(options);
  const db = await mf.getD1Database("DB");
  const dir = join(root, "migrations");
  for (const file of readdirSync(dir).sort()) {
    for (const sql of statements(readFileSync(join(dir, file), "utf8")))
      await db.prepare(sql).run();
  }
  return { mf, db, failures };
}

/** The statements of a migration: a trigger's body has semicolons of its own. */
function statements(sql) {
  const out = [];
  let current = "";
  for (const line of sql.split(/\r?\n/)) {
    const code = line.replace(/--.*$/, "").trimEnd();
    if (code.trim() === "") continue;
    current += `${code}\n`;
    const trigger = /^\s*CREATE TRIGGER/i.test(current);
    if (trigger ? /\bEND;$/.test(code) : code.endsWith(";")) {
      out.push(current);
      current = "";
    }
  }
  if (current.trim() !== "") throw new Error(`a migration ends in the middle of: ${current}`);
  return out;
}

/** Signs `githubId` in, and returns the cookie. */
export async function signIn(db, githubId) {
  const sid = `preview-${githubId}`;
  const now = Date.now();
  await db
    .prepare(
      "INSERT OR REPLACE INTO sessions (sid_hash, github_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
    )
    .bind(sha256(sid), githubId, daysFrom(now, 0), daysFrom(now, 0.3))
    .run();
  return `__Host-session=${sid}`;
}

/** Fills the database so that every state in states.mjs has someone in it. */
export async function seed(db) {
  const now = Date.now();
  const at = (days) => daysFrom(now, days);
  const run = (sql, ...binds) =>
    db
      .prepare(sql)
      .bind(...binds)
      .run();

  const publish = async (doc, version, deadline) => {
    const html = documentHtml(doc);
    const { meta } = await run(
      `INSERT INTO document_versions (doc_id, version, source_repo, source_path, source_commit,
         content_sha256, html, min_read_seconds, material, resign_deadline, published_at,
         published_by_pid, projects_sha256)
       VALUES (?, ?, ?, 'x', 'abc', ?, ?, 120, 1, ?, ?, 'pid', ?)`,
      doc,
      version,
      SITE_REPO,
      sha256(html),
      html,
      deadline,
      at(version === 1 ? -200 : -30),
      RETIRED_DOCS.includes(doc) ? "sha" : null,
    );
    return meta.last_row_id;
  };
  const v1 = {};
  for (const doc of [...REQUIRED_DOCS, ...RETIRED_DOCS]) v1[doc] = await publish(doc, 1, null);
  // The Code of Conduct changed and its window is open; the AI policy's has just closed.
  const cocNew = await publish("coc", 2, at(12));
  const aiNew = await publish("ai-policy", 2, at(-2));

  const agree = async (githubId, versions, state = "active", reason = null) => {
    const { meta } = await run(
      "INSERT INTO subjects (github_id, user_key, pid, created_at) VALUES (?, x'00', ?, ?)",
      githubId,
      sha256(`pid-${githubId}`),
      at(-100),
    );
    for (const id of versions) {
      await run(
        "INSERT INTO signatures (subject_id, doc_version_id, signed_at) VALUES (?, ?, ?)",
        meta.last_row_id,
        id,
        at(-100),
      );
    }
    await run(
      "INSERT INTO memberships (subject_id, state, state_since, removed_reason) VALUES (?, ?, ?, ?)",
      meta.last_row_id,
      state,
      at(-20),
      reason,
    );
    return meta.last_row_id;
  };
  const current = [cocNew, aiNew];
  await agree(PEOPLE.agreed, [...current, v1["contributor-terms"]]);
  await agree(PEOPLE.renewing, [v1.coc, aiNew]);
  await agree(PEOPLE.grace, [cocNew, v1["ai-policy"]]);
  await agree(PEOPLE.lapsed, [v1.coc, v1["ai-policy"]], "removed", "lapsed");
  await agree(PEOPLE.left, current, "left");
  await agree(PEOPLE.suspended, current, "removed", "conduct");
  await agree(PEOPLE.proposed, current);
  const reopening = await agree(PEOPLE.reopening, current);
  const notReopened = await agree(PEOPLE.notReopened, current);
  await agree(PEOPLE.owner, current);
  await agree(PEOPLE.otherOwner, current);

  for (const r of REPOS) {
    await run(
      `INSERT INTO gate_repos (repo_id, full_name, installation_id, updated_at, reopen_on_join,
         in_packages, guide_url) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      r.id,
      r.name,
      INSTALLATION,
      at(-50),
      r.reopen,
      r.packages,
      r.guide ?? null,
    );
    for (const kind of KINDS) {
      await run(
        "INSERT INTO gate_modes (repo_id, kind, mode, enforce_since, updated_at) VALUES (?, ?, ?, ?, ?)",
        r.id,
        kind,
        r.mode,
        r.mode === "enforce" ? at(-10) : null,
        at(-10),
      );
      await run(
        "INSERT INTO gate_daily (day, repo_id, kind, subject, outcome, n) VALUES (?, ?, ?, 'item', 'compliant', 12)",
        at(0).slice(0, 10),
        r.id,
        kind,
      );
    }
  }
  await run(
    "INSERT INTO gate_items (repo_id, kind, number, outcome, seen_at) VALUES (1, 'pr', ?, 'closed', ?)",
    CLOSED,
    at(-1),
  );

  const op = (kind, who, payload, status, error) =>
    run(
      `INSERT INTO github_ops (kind, subject_id, payload, status, attempts, next_at, last_error,
         confirmed_at, created_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      kind,
      who,
      JSON.stringify({
        key: `${kind}-${status}-${who}`,
        installation_id: INSTALLATION,
        repo_id: REPO.id,
        full_name: REPO.name,
        kind: "pr",
        number: CLOSED,
        ...payload,
      }),
      status,
      at(0.1),
      error,
      status === "failed" ? at(-0.1) : null,
      at(-0.5),
    );
  // One repo with a mode of its own for each kind, and some items it would have closed.
  await run("UPDATE gate_modes SET mode = 'off' WHERE repo_id = 2 AND kind = 'discussion'");
  await run(
    "INSERT INTO gate_daily (day, repo_id, kind, subject, outcome, n) VALUES (?, 1, 'pr', 'item', 'closed', 4)",
    at(-2).slice(0, 10),
  );
  // The alert room has drifted.
  await run(
    "INSERT INTO settings (key, value) VALUES (?, ?)",
    SETTINGS.roomCheck,
    JSON.stringify({ since: at(-20), flags: ["people"] }),
  );

  await op("reopen", reopening, {}, "queued", null);
  await op("reopen", notReopened, {}, "failed", "skipped:cannot-reopen");
  const author = { login: `person-${PEOPLE.agreed}`, author_id: PEOPLE.agreed, node_id: "N" };
  await op("gate_action", null, { ...author, comment: "first" }, "failed", "HTTP 502");
  await op("gate_action", null, { ...author, comment: "first" }, "failed", "cancelled:agreed");

  const pepperId = sha256(`ban-pepper-id|${PEPPER}`).slice(0, 16);
  const ban = (who, level, ends, confirmed, ref) =>
    run(
      `INSERT INTO bans (id_mac, basis, clause, ladder_level, case_ref, conduct_date, created_at,
         expires_at, created_by_pid, confirmed_by_pid, confirmed_at, appeal_until, pepper_id)
       VALUES (?, 'coc', 'coc.restricted.1-harassment', ?, ?, ?, ?, ?, 'pid-a', ?, ?, ?, ?)`,
      macOf(who),
      level,
      ref,
      at(-9).slice(0, 10),
      at(-3),
      ends,
      confirmed ? "pid-b" : null,
      confirmed ? at(-2) : null,
      at((confirmed ? -2 : -3) + BANS.appealDays),
      pepperId,
    );
  await ban(PEOPLE.suspended, 3, at(60), true, "CASE-2026-001");
  await ban(PEOPLE.banned, 4, null, true, "CASE-2026-002");
  await ban(PEOPLE.proposed, 3, at(30), false, "CASE-2026-003");
  await run("UPDATE bans SET appeal_received_at = ? WHERE case_ref = 'CASE-2026-001'", at(-1));

  // The agreed person's log, and what the owner did, so /status/data has something to say.
  let head = "genesis-v1";
  let seq = 0;
  const log = async (days, actor, action, about, data) => {
    seq += 1;
    const hash = sha256(`${head}${seq}`);
    await run(
      "INSERT INTO audit_log (seq, ts, actor, action, subject, data, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      seq,
      at(days),
      actor,
      action,
      about,
      JSON.stringify(data),
      head,
      hash,
    );
    head = hash;
  };
  const pid = sha256(`pid-${PEOPLE.agreed}`);
  const ownerActor = `pid:${sha256(`pid-${PEOPLE.owner}`)}`;
  await log(-100, `pid:${pid}`, "agreement.signed", pid, { doc: "coc", version: 1, sha256: "x" });
  await log(-100, `pid:${pid}`, "member.joined", pid, { previous: null });
  await log(-1, `pid:${pid}`, "gate.reopen_queued", pid, {
    repo_id: 1,
    kind: "pr",
    number: CLOSED,
  });
  await log(-10, ownerActor, "gate.mode_changed", null, {
    repo_id: 1,
    kind: "pr",
    from: "observe",
    to: "enforce",
  });
}
