import { beforeRegistrationStart, festivalRegistrationOpen, registrationStartNotice } from "@/lib/festival-registration";
import { formatPersonName } from "@/lib/person-name";
import { resultTeamName } from "@/lib/team-results";
import { withTransaction } from "@/db/transaction";
import { and, asc, desc, eq, inArray, like, or, sql } from "drizzle-orm";
import { z } from "zod";
import { municipalityOptions } from "@/lib/municipalities";
import { getDb } from "@/db";
import {
  categories,
  emailOutbox,
  entries,
  judges,
  leaders,
  participants,
  results,
  schools,
  settings,
  sports,
  uploads,
  safetyDocuments,
} from "@/db/schema";
import { safetyStatus } from "@/lib/safety-document";
import { deleteJudgeRecord, deleteSchoolApplication } from "@/lib/delete-records";
import { sameOrigin } from "@/lib/request-origin";
import { emailConfiguration } from "@/lib/email-configuration";
import { approveSchool, resendApprovalEmail } from "@/lib/email";
import { mutateSchoolRoster } from "@/lib/school-roster";
import { renameSchool, schoolNameSchema, SchoolNameError } from "@/lib/school-profile";
import { judgePasswordSchema } from "@/lib/judge-access";
import { categoryMixedTeamKey, categoryMixedTeamPrefix, categoryTeamLimitKey, categoryTeamLimitPrefix, categoryTeamRules, rosterReadiness, teamRosterIssues, sportTeamLimit, sportTeamLimitKey } from "@/lib/roster-readiness";
import { runtimeEnv } from "@/lib/runtime";
import {
  accessCodeHash,
  createSession,
  createJudgeSession,
  destroySession,
  getSession,
  hashSecret,
  requiredLeaders,
} from "@/lib/security";
import { recoverSchoolAccessCode } from "@/lib/school-access-code";
import { getSportsWithCategories } from "@/lib/sport-seed";

export const dynamic = "force-dynamic";

const schoolRegistrationSchema = z.object({
  name: schoolNameSchema,
  municipality: z.enum(municipalityOptions, { errorMap: () => ({ message: "Izvēlieties novadu vai valstspilsētu no saraksta." }) }),
  teacherName: z.string().trim().min(3).max(120),
  teacherRole: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(180),
  phone: z.string().trim().min(6).max(40),
});


function message(error: unknown) {
  if (error instanceof z.ZodError)
    return error.issues[0]?.message ?? "Nepilnīgi dati";
  const databaseCode =
    typeof error === "object" && error && "code" in error
      ? String(error.code)
      : "";
  if (
    databaseCode === "23505" ||
    (error instanceof Error && /UNIQUE constraint failed/.test(error.message))
  )
    return "Šāda informācija sistēmā jau ir reģistrēta.";
  return error instanceof Error
    ? error.message
    : "Neizdevās apstrādāt pieprasījumu.";
}

async function publicView() {
  const db = getDb();
  const sportRows = await getSportsWithCategories();
  const [participantsSetting] = await db
    .select()
    .from(settings)
    .where(eq(settings.key, "participants_public"))
    .limit(1);
  const participantsPublic = participantsSetting?.value !== "false";
  const schoolRows = await db
    .select({
      id: schools.id,
      name: schools.name,
      municipality: schools.municipality,
    })
    .from(schools)
    .where(eq(schools.status, "approved"))
    .orderBy(asc(schools.name));
  const participantRows = await db
    .select({
      id: participants.id,
      firstName: participants.firstName,
      lastName: participants.lastName,
      birthYear: participants.birthYear,
      gender: participants.gender,
      schoolId: schools.id,
      schoolName: schools.name,
      municipality: schools.municipality,
    })
    .from(participants)
    .innerJoin(schools, eq(participants.schoolId, schools.id))
    .where(and(eq(participants.active, true), eq(schools.status, "approved")))
    .orderBy(asc(schools.name), asc(participants.lastName));
  const resultRows = await db
    .select({
      id: results.id,
      placement: results.placement,
      status: results.status,
      score: results.score,
      categoryId: categories.id,
      categoryName: categories.name,
      discipline: categories.discipline,
      gender: categories.gender,
      sportId: sports.id,
      sportName: sports.name,
      participantId: participants.id,
      participantName: participants.firstName,
      participantLastName: participants.lastName,
      schoolId: schools.id,
      schoolName: schools.name,
      municipality: schools.municipality,
      teamName: entries.teamName,
      sourceUploadId: results.sourceUploadId,
    })
    .from(results)
    .innerJoin(entries, eq(results.entryId, entries.id))
    .innerJoin(categories, eq(results.categoryId, categories.id))
    .innerJoin(sports, eq(categories.sportId, sports.id))
    .innerJoin(participants, eq(entries.participantId, participants.id))
    .innerJoin(schools, eq(entries.schoolId, schools.id))
    .where(eq(results.published, true))
    .orderBy(
      asc(sports.sortOrder),
      asc(categories.sortOrder),
      asc(results.placement),
    );
  const uploadIds = resultRows
    .map((row) => row.sourceUploadId)
    .filter((id): id is number => Boolean(id));
  const uploadRows = uploadIds.length
    ? await db
        .select({ id: uploads.id, fileName: uploads.fileName })
        .from(uploads)
        .where(inArray(uploads.id, uploadIds))
    : [];
  const judgeRows = await db
    .select({
      id: judges.id,
      fullName: judges.fullName,
      sportId: judges.sportId,
      sportName: sports.name,
    })
    .from(judges)
    .innerJoin(sports, eq(judges.sportId, sports.id))
    .where(eq(judges.active, true))
    .orderBy(asc(sports.sortOrder), asc(judges.fullName));
  return {
    sports: sportRows,
    schools: schoolRows.map(school => ({ ...school, participantCount: participantRows.filter(person => person.schoolId === school.id).length })),
    participants: participantsPublic ? participantRows : [],
    participantsPublic,
    participantCount: participantRows.length,
    results: resultRows,
    uploads: uploadRows,
    judges: judgeRows,
  };
}

async function schoolView(schoolId: number) {
  const db = getDb();
  const [school] = await db
    .select()
    .from(schools)
    .where(eq(schools.id, schoolId))
    .limit(1);
  if (!school) throw new Error("Skola nav atrasta.");
  const [leaderRows, participantRows, entryRows, baseSports, rosterSettings, documentRows, teamCounts] = await Promise.all(
    [
      db
        .select()
        .from(leaders)
        .where(eq(leaders.schoolId, schoolId))
        .orderBy(asc(leaders.id)),
      db
        .select()
        .from(participants)
        .where(
          and(
            eq(participants.schoolId, schoolId),
            eq(participants.active, true),
          ),
        )
        .orderBy(asc(participants.lastName)),
      db
        .select()
        .from(entries)
        .where(eq(entries.schoolId, schoolId))
        .orderBy(asc(entries.id)),
      getSportsWithCategories(),
      db.select().from(settings).where(or(
        eq(settings.key, "roster_editing_open"),
        like(settings.key, "sport_team_limit_%"),
        like(settings.key, `${categoryMixedTeamPrefix}%`),
        like(settings.key, `${categoryTeamLimitPrefix}%`),
      )),
      db.select().from(safetyDocuments).where(eq(safetyDocuments.schoolId, schoolId)),
      db.select({
        sportId: categories.sportId,
        categoryId: categories.id,
        total: sql<number>`count(distinct (${entries.schoolId}, coalesce(nullif(${entries.teamName}, ''), '1. komanda')))::int`,
      }).from(entries).innerJoin(categories, eq(entries.categoryId, categories.id))
        .innerJoin(participants, eq(entries.participantId, participants.id))
        .innerJoin(sports, eq(categories.sportId, sports.id))
        .where(and(eq(sports.mode, "team"), eq(categories.active, true), eq(participants.active, true)))
        .groupBy(categories.sportId, categories.id),
    ],
  );
  const settingValues = new Map(rosterSettings.map(row => [row.key, row.value]));
  const sportRows = baseSports.map(sport => ({ ...sport,
    totalTeamLimit: sportTeamLimit(sport.code, settingValues.get(sportTeamLimitKey(sport.id))),
    teamCount: teamCounts.filter(row => row.sportId === sport.id).reduce((sum, row) => sum + row.total, 0),
    categories: sport.categories.map(category => ({
      ...category, ...categoryTeamRules(category.id, settingValues),
      teamCount: teamCounts.find(row => row.categoryId === category.id)?.total ?? 0,
    })),
  }));
  return {
    school: { ...school, accessCodeHash: undefined },
    safetyDocument: documentRows[0] ? { id: documentRows[0].id, fileName: documentRows[0].fileName, createdAt: documentRows[0].createdAt, status: safetyStatus(documentRows[0], school.rosterRevision) } : null,
    leaders: leaderRows,
    participants: participantRows,
    entries: entryRows,
    sports: sportRows,
    requiredLeaders: requiredLeaders(participantRows.length),
    rosterEditable: festivalRegistrationOpen(settingValues.get("roster_editing_open")) && school.status === "approved",
    readiness: rosterReadiness(participantRows.length, leaderRows.length, school.rosterSubmittedAt,
      participantRows.filter(person => !entryRows.some(entry => entry.participantId === person.id)).length,
      teamRosterIssues(entryRows, participantRows, sportRows)),
  };
}

async function adminView() {
  const db = getDb();
  await getSportsWithCategories();
  const [
    schoolRows,
    leaderRows,
    participantRows,
    sportRows,
    categoryRows,
    judgeRows,
    settingRows,
    codeMessages,
    entryRows,
    documentRows,
  ] = await Promise.all([
    db.select().from(schools).orderBy(desc(schools.createdAt)),
    db.select().from(leaders),
    db.select().from(participants).where(eq(participants.active, true)),
    db.select().from(sports).orderBy(asc(sports.sortOrder)),
    db
      .select()
      .from(categories)
      .orderBy(asc(categories.sportId), asc(categories.sortOrder)),
    db
      .select({
        id: judges.id,
        fullName: judges.fullName,
        sportId: judges.sportId,
        sportName: sports.name,
        active: judges.active,
        accreditationOnly: sql<boolean>`(${judges.passwordHash} = 'accreditation-only')`,
      })
      .from(judges)
      .innerJoin(sports, eq(judges.sportId, sports.id))
      .orderBy(asc(sports.name), asc(judges.fullName)),
    db.select().from(settings),
    db.selectDistinctOn([emailOutbox.schoolId], {
      id: emailOutbox.id,
      schoolId: emailOutbox.schoolId,
      body: emailOutbox.body,
      recipient: emailOutbox.recipient,
      status: emailOutbox.status,
      error: emailOutbox.error,
      createdAt: emailOutbox.createdAt,
      sentAt: emailOutbox.sentAt,
      lastAttemptAt: emailOutbox.lastAttemptAt,
      attemptCount: emailOutbox.attemptCount,
      providerId: emailOutbox.providerId,
      deliveryStatus: emailOutbox.deliveryStatus,
    }).from(emailOutbox).where(eq(emailOutbox.kind, "approval")).orderBy(emailOutbox.schoolId, desc(emailOutbox.id)),
    db.select({ participantId: entries.participantId, schoolId: entries.schoolId, categoryId: entries.categoryId, teamName: entries.teamName }).from(entries),
    db.select().from(safetyDocuments),
  ]);
  const codeBodies = new Map(codeMessages.map((message) => [message.schoolId, message.body]));
  const schoolById = new Map(schoolRows.map((school) => [school.id, school]));
  const registeredIds = new Set(entryRows.map(entry => entry.participantId));
  const settingValues = new Map(settingRows.map(row => [row.key, row.value]));
  const sportsWithCategories = sportRows.map(sport => ({ ...sport,
    categories: categoryRows.filter(category => category.sportId === sport.id)
      .map(category => ({ ...category, ...categoryTeamRules(category.id, settingValues) })),
  }));
  const adminSchools = await Promise.all(schoolRows.map(async (school) => {
    const { accessCodeHash: currentHash, ...details } = school;
    return {
      ...details,
      safetyDocument: (() => { const doc = documentRows.find(document => document.schoolId === school.id); return doc ? { id: doc.id, fileName: doc.fileName, createdAt: doc.createdAt, status: safetyStatus(doc, school.rosterRevision) } : null; })(),
      accessCode: school.status === "approved" && runtimeEnv().AUTH_SECRET
        ? await recoverSchoolAccessCode(codeBodies.get(school.id), currentHash, accessCodeHash)
        : null,
      participantCount: participantRows.filter(
        (person) => person.schoolId === school.id,
      ).length,
      leaderCount: leaderRows.filter((leader) => leader.schoolId === school.id)
        .length,
      readiness: rosterReadiness(
        participantRows.filter(person => person.schoolId === school.id).length,
        leaderRows.filter(leader => leader.schoolId === school.id).length,
        school.rosterSubmittedAt,
        participantRows.filter(person => person.schoolId === school.id && !registeredIds.has(person.id)).length,
        teamRosterIssues(entryRows.filter(entry => entry.schoolId === school.id), participantRows.filter(person => person.schoolId === school.id), sportsWithCategories),
      ),
    };
  }));
  return {
    schools: adminSchools,
    leaders: leaderRows.map((leader) => {
      const school = schoolById.get(leader.schoolId);
      return {
        id: leader.id,
        fullName: leader.fullName,
        role: leader.role,
        email: leader.email,
        phone: leader.phone,
        schoolId: leader.schoolId,
        schoolName: school?.name ?? "",
        municipality: school?.municipality ?? "",
        schoolStatus: school?.status ?? "",
      };
    }).sort((a, b) => a.schoolName.localeCompare(b.schoolName, "lv") || a.fullName.localeCompare(b.fullName, "lv")),
    sports: sportsWithCategories.map(sport => ({
      ...sport, totalTeamLimit: sportTeamLimit(sport.code, settingValues.get(sportTeamLimitKey(sport.id))),
    })),
    judges: judgeRows,
    outbox: codeMessages.map(mail => ({
      id: mail.id, schoolId: mail.schoolId, recipient: mail.recipient, status: mail.status,
      error: mail.error, createdAt: mail.createdAt, sentAt: mail.sentAt,
      lastAttemptAt: mail.lastAttemptAt, attemptCount: mail.attemptCount,
      providerId: mail.providerId, deliveryStatus: mail.deliveryStatus,
      schoolName: mail.schoolId === null ? "Izmēģinājuma vēstule" : schoolById.get(mail.schoolId)?.name ?? "Skola vairs nav pieejama",
      canRetry: adminSchools.some(school => school.id === mail.schoolId && school.status === "approved" && Boolean(school.accessCode)),
    })).sort((a, b) => b.id - a.id),
    emailConfigured: emailConfiguration().readyToTest,
    settings: Object.fromEntries(
      settingRows.map((row) => [row.key, row.value]),
    ),
  };
}

async function adminAccreditationView() {
  const db = getDb();
  const [participantRows, leaderRows, judgeRows] = await Promise.all([
    db
      .select({
        id: participants.id,
        firstName: participants.firstName,
        lastName: participants.lastName,
        schoolName: schools.name,
      })
      .from(participants)
      .innerJoin(schools, eq(participants.schoolId, schools.id))
      .where(and(eq(participants.active, true), eq(schools.status, "approved")))
      .orderBy(asc(schools.name), asc(participants.lastName)),
    db
      .select({
        id: leaders.id,
        fullName: leaders.fullName,
        role: leaders.role,
        schoolName: schools.name,
      })
      .from(leaders)
      .innerJoin(schools, eq(leaders.schoolId, schools.id))
      .where(eq(schools.status, "approved"))
      .orderBy(asc(schools.name), asc(leaders.fullName)),
    db
      .select({
        id: judges.id,
        fullName: judges.fullName,
        sportName: sports.name,
      })
      .from(judges)
      .innerJoin(sports, eq(judges.sportId, sports.id))
      .where(or(eq(judges.active, true), and(eq(judges.active, false), eq(judges.passwordHash, "accreditation-only"))))
      .orderBy(asc(sports.sortOrder), asc(judges.fullName)),
  ]);
  return {
    participants: participantRows,
    leaders: leaderRows,
    judges: judgeRows,
  };
}

async function judgeView(judgeId: number) {
  const db = getDb();
  const [judge] = await db
    .select({
      id: judges.id,
      fullName: judges.fullName,
      sportId: judges.sportId,
      sportName: sports.name,
      sportMode: sports.mode,
    })
    .from(judges)
    .innerJoin(sports, eq(judges.sportId, sports.id))
    .where(and(eq(judges.id, judgeId), eq(judges.active, true)))
    .limit(1);
  if (!judge) throw new Error("Tiesnesis nav atrasts.");
  const categoryRows = await db
    .select()
    .from(categories)
    .where(
      and(eq(categories.sportId, judge.sportId), eq(categories.active, true)),
    )
    .orderBy(asc(categories.sortOrder));
  const categoryIds = categoryRows.map((category) => category.id);
  const entryRows = categoryIds.length
    ? await db
        .select({
          entryId: entries.id,
          categoryId: entries.categoryId,
          teamName: entries.teamName,
          participantId: participants.id,
          firstName: participants.firstName,
          lastName: participants.lastName,
          birthYear: participants.birthYear,
          gender: participants.gender,
          schoolId: schools.id,
          schoolName: schools.name,
          municipality: schools.municipality,
        })
        .from(entries)
        .innerJoin(participants, eq(entries.participantId, participants.id))
        .innerJoin(schools, eq(entries.schoolId, schools.id))
        .where(inArray(entries.categoryId, categoryIds))
        .orderBy(
          asc(entries.categoryId),
          asc(schools.name),
          asc(participants.lastName),
        )
    : [];
  const resultRows = categoryIds.length
    ? await db
        .select()
        .from(results)
        .where(inArray(results.categoryId, categoryIds))
    : [];
  const uploadRows = await db
    .select()
    .from(uploads)
    .where(eq(uploads.sportId, judge.sportId))
    .orderBy(desc(uploads.createdAt));
  const colleagues = await db.select({
    id: judges.id, fullName: judges.fullName, active: judges.active,
  }).from(judges).where(and(eq(judges.sportId, judge.sportId),
    or(eq(judges.active, true), eq(judges.passwordHash, "accreditation-only"))))
    .orderBy(asc(judges.fullName));
  return {
    judge,
    colleagues,
    categories: categoryRows,
    entries: entryRows,
    results: resultRows,
    uploads: uploadRows,
  };
}

export async function GET(request: Request) {
  try {
    const view = new URL(request.url).searchParams.get("view") ?? "public";
    if (view === "public") return Response.json(await publicView());
    if (view === "school") {
      const session = await getSession("school");
      if (!session)
        return Response.json(
          { error: "Nepieciešama piekļuve skolas sadaļai." },
          { status: 401 },
        );
      return Response.json(await schoolView(session.subjectId));
    }
    if (view === "admin") {
      const session = await getSession("admin");
      if (!session)
        return Response.json(
          { error: "Nepieciešama administratora piekļuve." },
          { status: 401 },
        );
      return Response.json(await adminView());
    }
    if (view === "admin-accreditations") {
      const session = await getSession("admin");
      if (!session)
        return Response.json(
          { error: "Nepieciešama administratora piekļuve." },
          { status: 401 },
        );
      return Response.json(await adminAccreditationView());
    }
    if (view === "judge") {
      const session = await getSession("judge");
      if (!session)
        return Response.json(
          { error: "Nepieciešama tiesneša piekļuve." },
          { status: 401 },
        );
      return Response.json(await judgeView(session.subjectId));
    }
    if (view === "judge-login") {
      const db = getDb();
      const rows = await db
        .select({
          id: judges.id,
          fullName: judges.fullName,
          sportName: sports.name,
        })
        .from(judges)
        .innerJoin(sports, eq(judges.sportId, sports.id))
        .where(eq(judges.active, true))
        .orderBy(asc(sports.name), asc(judges.fullName));
      return Response.json({ judges: rows });
    }
    return Response.json({ error: "Nezināms skats." }, { status: 400 });
  } catch (error) {
    return Response.json({ error: message(error) }, { status: 500 });
  }
}

// Notify the festival organiser only after a school application has been saved.
async function notifySchoolRegistration(school: Pick<typeof schools.$inferSelect, "id" | "name" | "municipality">) {
  try {
    const env = runtimeEnv();
    if (!emailConfiguration().readyToTest) {
      console.warn("School registration notification skipped: email not configured", school.id);
      return;
    }
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY!.trim()}`,
        "Content-Type": "application/json",
        "Idempotency-Key": `school-registration-${school.id}`,
      },
      body: JSON.stringify({
        from: env.EMAIL_FROM!.trim(),
        to: ["ziemasfestivals@lsfp.lv"],
        subject: "Jauns skolas pieteikums – " + school.name.replace(/[\r\n]+/g, " "),
        text: [
          "Saņemts jauns Latvijas skolu Ziemas festivāla pieteikums!",
          "",
          "Skola: " + school.name,
          "Novads vai valstspilsēta: " + school.municipality,
          "",
          "Pieteikums gaida apstiprināšanu administratora sadaļā:",
          "https://ziemas-festivals.vercel.app/admin",
        ].join("\n"),
      }),
    });
    if (!response.ok) console.warn("School registration notification rejected", school.id, response.status);
  } catch {
    // A temporary email delivery failure must not invalidate the saved application.
    console.warn("School registration notification failed", school.id);
  }
}

export async function POST(request: Request) {
  if (!sameOrigin(request)) return Response.json({ error: "Nav atļauts." }, { status: 403 });
  try {
    const payload = (await request.json()) as Record<string, unknown>;
    const action = String(payload.action ?? "");
    const db = getDb();

    if (action === "register-school") {
      const [openSetting] = await db
        .select()
        .from(settings)
        .where(eq(settings.key, "registration_open"))
        .limit(1);
      if (!festivalRegistrationOpen(openSetting?.value))
        return Response.json(
          { error: beforeRegistrationStart() ? registrationStartNotice : "Skolu reģistrācija pašlaik ir slēgta." },
          { status: 403 },
        );
      const data = schoolRegistrationSchema.parse(payload);
      const [school] = await db
        .insert(schools)
        .values({ ...data, email: data.email.toLowerCase() })
        .returning();
      await notifySchoolRegistration(school);
      return Response.json(
        {
          school,
          message:
            "Pieteikums saņemts. Pēc apstiprināšanas uz norādīto e-pastu tiks nosūtīts piekļuves kods.",
        },
        { status: 201 },
      );
    }

    if (action === "login-school") {
      const codeHash = await accessCodeHash(
        z.string().min(4).parse(payload.code),
      );
      const [school] = await db
        .select({ id: schools.id })
        .from(schools)
        .where(
          and(
            eq(schools.accessCodeHash, codeHash),
            eq(schools.status, "approved"),
          ),
        )
        .limit(1);
      if (!school)
        return Response.json(
          { error: "Piekļuves kods nav derīgs." },
          { status: 401 },
        );
      await createSession("school", school.id);
      return Response.json({ ok: true });
    }

    if (action === "login-admin") {
      const password = z.string().min(6).parse(payload.password);
      const expected = runtimeEnv().ADMIN_PASSWORD;
      if (!expected || password !== expected)
        return Response.json({ error: "Nepareiza parole." }, { status: 401 });
      await createSession("admin", 0);
      return Response.json({ ok: true });
    }

    if (action === "add-accreditation-judge" || action === "remove-accreditation-judge") {
      const session = await getSession("judge");
      if (!session) return Response.json({ error: "Nepieciešama tiesneša piekļuve." }, { status: 401 });
      const [actor] = await db.select({ sportId: judges.sportId }).from(judges)
        .where(and(eq(judges.id, session.subjectId), eq(judges.active, true))).limit(1);
      if (!actor) return Response.json({ error: "Nav atļauts." }, { status: 403 });
      if (action === "remove-accreditation-judge") {
        const id = z.number().int().positive().parse(payload.id);
        const removed = await db.delete(judges).where(and(eq(judges.id, id), eq(judges.sportId, actor.sportId),
          eq(judges.active, false), eq(judges.passwordHash, "accreditation-only"))).returning({ id: judges.id });
        if (!removed.length) return Response.json({ error: "Tiesnesis nav atrasts vai viņam ir sistēmas piekļuve." }, { status: 404 });
        return Response.json({ ok: true });
      }
      const fullName = formatPersonName(z.string().trim().min(3).max(120).parse(payload.fullName));
      if (!/\p{L}.*\s+.*\p{L}/u.test(fullName)) throw new Error("Norādiet vārdu un uzvārdu.");
      await withTransaction(async tx => {
        await tx.select({ id: sports.id }).from(sports).where(eq(sports.id, actor.sportId)).for("update");
        const existing = await tx.select({ fullName: judges.fullName }).from(judges).where(eq(judges.sportId, actor.sportId));
        if (existing.some(person => formatPersonName(person.fullName) === fullName)) throw new Error("Šis tiesnesis jau ir sporta veida sarakstā.");
        await tx.insert(judges).values({ sportId: actor.sportId, fullName, active: false, passwordHash: "accreditation-only" });
      });
      return Response.json({ ok: true });
    }

    if (action === "login-judge") {
      const judgeId = z.number().int().positive().parse(payload.judgeId);
      const password = z.string().min(4).parse(payload.password);
      if (!await createJudgeSession(judgeId, password))
        return Response.json({ error: "Nepareiza parole." }, { status: 401 });
      return Response.json({ ok: true });
    }

    if (action === "logout") {
      await destroySession();
      return Response.json({ ok: true });
    }

    if (action === "approve-school" || action === "reject-school") {
      const session = await getSession("admin");
      if (!session)
        return Response.json({ error: "Nav atļauts." }, { status: 401 });
      const schoolId = z.number().int().positive().parse(payload.schoolId);
      if (action === "reject-school") {
        await db
          .update(schools)
          .set({ status: "rejected", accessCodeHash: null })
          .where(eq(schools.id, schoolId));
        return Response.json({ ok: true });
      }
      return Response.json(await approveSchool(schoolId));
    }

    if (action === "resend-approval") {
      const session = await getSession("admin");
      if (!session) return Response.json({ error: "Nav atļauts." }, { status: 401 });
      return Response.json(await resendApprovalEmail(z.number().int().positive().parse(payload.schoolId)));
    }

    if (action === "rename-school") {
      return Response.json(await renameSchool(await getSession(), payload));
    }

    if (action === "delete-school") {
      if (!await getSession("admin")) return Response.json({ error: "Nav atļauts." }, { status: 401 });
      const data = z.object({ schoolId: z.number().int().positive(), confirmation: z.string() }).parse(payload);
      return Response.json(await deleteSchoolApplication(data.schoolId, data.confirmation));
    }
    if (action === "delete-result" || action === "delete-upload") {
      const session = await getSession("judge");
      if (!session) return Response.json({ error: "Nav atļauts." }, { status: 401 });
      const id = z.number().int().positive().parse(payload.id);
      return Response.json(await deleteJudgeRecord(session.subjectId, action === "delete-result" ? "result" : "upload", id));
    }

    if (["add-leader", "delete-leader", "save-participant", "delete-participant", "submit-roster"].includes(action)) {
      const session = await getSession("school");
      if (!session) return Response.json({ error: "Nav atļauts." }, { status: 401 });
      return Response.json(await mutateSchoolRoster(session.subjectId, action, payload));
    }

    if (
      action === "add-category" ||
      action === "update-category" ||
      action === "add-judge" ||
      action === "save-setting" ||
      action === "save-sport-team-limit"
    ) {
      const session = await getSession("admin");
      if (!session)
        return Response.json({ error: "Nav atļauts." }, { status: 401 });
      if (action === "add-judge") {
        const data = z
          .object({
            sportId: z.number().int().positive(),
            fullName: z.string().trim().min(3),
            password: judgePasswordSchema,
          })
          .parse(payload);
        const [judge] = await db
          .insert(judges)
          .values({
            sportId: data.sportId,
            fullName: data.fullName,
            passwordHash: await hashSecret(data.password),
          })
          .returning({ id: judges.id, fullName: judges.fullName });
        return Response.json({ judge });
      }
      if (action === "save-sport-team-limit") {
        const { sportId, limit } = z.object({ sportId: z.number().int().positive(), limit: z.number().int().min(1).max(10000).nullable() }).parse(payload);
        await withTransaction(async tx => {
          const [sport] = await tx.select().from(sports).where(eq(sports.id, sportId)).for("update");
          if (sport?.mode !== "team") throw new Error("Komandu limitu var norādīt tikai komandu sporta veidam.");
          const key = sportTeamLimitKey(sportId), value = limit === null ? "" : String(limit);
          await tx.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date().toISOString() } });
        });
        return Response.json({ ok: true });
      }
      if (action === "save-setting") {
        const data = z
          .object({
            key: z.enum([
              "festival_year",
              "registration_open",
              "roster_editing_open",
              "participants_public",
              "start_protocols_public",
            ]),
            value: z.string().max(80),
          })
          .refine(data => data.key === "festival_year" || ["true", "false"].includes(data.value),
            "Slēdža vērtībai jābūt true vai false.")
          .parse(payload);
        await db
          .insert(settings)
          .values(data)
          .onConflictDoUpdate({
            target: settings.key,
            set: { value: data.value, updatedAt: new Date().toISOString() },
          });
        return Response.json({ ok: true });
      }
      const data = z
        .object({
          id: z.number().int().positive().optional(),
          sportId: z.number().int().positive(),
          code: z.string().trim().min(2),
          name: z.string().trim().min(2),
          discipline: z.string().trim().min(2),
          gender: z.enum(["F", "M", "X"]),
          minBirthYear: z.number().int(),
          maxBirthYear: z.number().int(),
          teamMin: z.number().int().min(1),
          teamMax: z.number().int().min(1),
          schoolLimit: z.number().int().positive().nullable().optional(),
          totalTeamLimit: z.number().int().min(1).max(10000).nullable().optional(),
          requireMixedTeam: z.boolean().optional(),
          active: z.boolean().optional(),
        })
        .refine(
          (value) => value.minBirthYear <= value.maxBirthYear,
          "Dzimšanas gadu intervāls nav pareizs.",
        )
        .refine(
          (value) => value.teamMin <= value.teamMax,
          "Komandas dalībnieku intervāls nav pareizs.",
        )
        .parse(payload);
      await withTransaction(async tx => {
        const { id, totalTeamLimit, requireMixedTeam, ...changes } = data;
        const [sport] = await tx.select().from(sports).where(eq(sports.id, data.sportId)).for("update");
        if (!sport) throw new Error("Sporta veids nav atrasts.");
        if (sport.mode !== "team" && (requireMixedTeam || totalTeamLimit))
          throw new Error("Šos iestatījumus var norādīt tikai komandu sporta veidam.");
        let categoryId: number;
        if (action === "update-category") {
          if (!id) throw new Error("Kategorija nav atrasta.");
          const [updated] = await tx.update(categories).set(changes)
            .where(and(eq(categories.id, id), eq(categories.sportId, sport.id))).returning({ id: categories.id });
          if (!updated) throw new Error("Kategorija nav atrasta.");
          categoryId = updated.id;
        } else {
          const existing = await tx.select({ id: categories.id }).from(categories).where(eq(categories.sportId, sport.id));
          const [created] = await tx.insert(categories).values({ ...changes, sortOrder: existing.length + 1 }).returning({ id: categories.id });
          categoryId = created.id;
        }
        if (sport.mode !== "team") return;
        const [mixedSetting] = await tx.select().from(settings).where(eq(settings.key, categoryMixedTeamKey(categoryId)));
        if ((requireMixedTeam ?? (mixedSetting?.value === "true")) && (data.gender !== "X" || data.teamMax < 2))
          throw new Error("Abu dzimumu pārstāvību var prasīt tikai jauktā grupā, kur komandā drīkst būt vismaz divi dalībnieki.");
        const rules = [
          [categoryTeamLimitKey(categoryId), totalTeamLimit === undefined ? undefined : totalTeamLimit === null ? "" : String(totalTeamLimit)],
          [categoryMixedTeamKey(categoryId), requireMixedTeam === undefined ? undefined : String(requireMixedTeam)],
        ] as const;
        for (const [key, value] of rules) {
          if (value === undefined) continue;
          await tx.insert(settings).values({ key, value })
            .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date().toISOString() } });
        }
      });
      return Response.json({ ok: true });
    }

    if (action === "save-result" || action === "publish-sport") {
      const session = await getSession("judge");
      if (!session)
        return Response.json({ error: "Nav atļauts." }, { status: 401 });
      const [judge] = await db
        .select()
        .from(judges)
        .where(and(eq(judges.id, session.subjectId), eq(judges.active, true)))
        .limit(1);
      if (!judge)
        return Response.json(
          { error: "Tiesnesis nav atrasts." },
          { status: 404 },
        );
      if (action === "publish-sport") {
        const judgeCategories = await db
          .select({ id: categories.id })
          .from(categories)
          .where(eq(categories.sportId, judge.sportId));
        const ids = judgeCategories.map((category) => category.id);
        if (ids.length)
          await db
            .update(results)
            .set({ published: true, updatedAt: new Date().toISOString() })
            .where(inArray(results.categoryId, ids));
        await db
          .update(uploads)
          .set({ status: "published" })
          .where(eq(uploads.sportId, judge.sportId));
        return Response.json({ ok: true });
      }
      const data = z
        .object({
          categoryId: z.number().int().positive(),
          entryId: z.number().int().positive(),
          placement: z.number().int().positive().nullable().optional(),
          status: z.enum(["ranked", "dns", "dnf", "dsq"]),
          score: z.string().trim().max(80).optional(),
          sourceUploadId: z.number().int().positive().nullable().optional(),
        })
        .parse(payload);
      await withTransaction(async tx => {
        const [entry] = await tx.select({ id: entries.id, schoolId: entries.schoolId, mode: sports.mode })
          .from(entries).innerJoin(categories, eq(entries.categoryId, categories.id))
          .innerJoin(sports, eq(categories.sportId, sports.id))
          .where(and(eq(entries.id, data.entryId), eq(entries.categoryId, data.categoryId), eq(categories.sportId, judge.sportId))).limit(1);
        if (!entry) throw new Error("Dalībnieks nav pieejams šim sporta veidam.");
        if (data.sourceUploadId) {
          const [source] = await tx.select({ id: uploads.id }).from(uploads)
            .where(and(eq(uploads.id, data.sourceUploadId), eq(uploads.sportId, judge.sportId))).limit(1);
          if (!source) throw new Error("Avota fails nepieder šim sporta veidam.");
        }
        let entryIds = [entry.id];
        if (entry.mode === "team") {
          await tx.select({ id: schools.id }).from(schools).where(eq(schools.id, entry.schoolId)).for("update");
          const members = await tx.select().from(entries)
            .where(and(eq(entries.schoolId, entry.schoolId), eq(entries.categoryId, data.categoryId))).for("update");
          const anchor = members.find(member => member.id === entry.id);
          if (!anchor) throw new Error("Komandas sastāvs ir mainījies. Atjaunojiet lapu.");
          entryIds = members.filter(member => resultTeamName(member.teamName) === resultTeamName(anchor.teamName)).map(member => member.id);
        }
        const fields = {
          placement: data.status === "ranked" ? (data.placement ?? null) : null,
          status: data.status, score: data.score ?? null, sourceUploadId: data.sourceUploadId ?? null,
          judgeId: judge.id, published: false, updatedAt: new Date().toISOString(),
        };
        await tx.insert(results).values(entryIds.map(entryId => ({ ...fields, entryId, categoryId: data.categoryId })))
          .onConflictDoUpdate({ target: [results.entryId, results.categoryId], set: fields });
      });
      return Response.json({ ok: true });
    }

    return Response.json({ error: "Nezināma darbība." }, { status: 400 });
  } catch (error) {
    return Response.json({ error: message(error) }, { status: error instanceof SchoolNameError ? error.status : 400 });
  }
}
