import { festivalRegistrationOpen } from "@/lib/festival-registration";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { withTransaction, type Transaction } from "@/db/transaction";
import { categories, entries, leaders, participants, results, schools, settings, sports } from "@/db/schema";
import { categoryMixedTeamKey, categoryTeamLimitKey, categoryTeamRules, rosterReadiness, teamRosterIssues, sportTeamLimit, sportTeamLimitKey } from "./roster-readiness";
import { formatPersonName } from "./person-name";
import { numberedTeam } from "./team-registration";

export const participantSchema = z.object({
  id: z.number().int().positive().optional(),
  firstName: z.string().trim().min(2).max(80).transform(formatPersonName),
  lastName: z.string().trim().min(2).max(100).transform(formatPersonName),
  birthYear: z.number().int().min(2000).max(2030),
  gender: z.enum(["F", "M"]),
  registrations: z.array(z.object({
    categoryId: z.number().int().positive(),
    teamNumber: z.number().int().positive().optional(),
    teamName: z.string().trim().max(80).optional(),
    siacNumber: z.string().trim().max(40).optional(),
  })).length(1, "Katru dalībnieku var pieteikt tikai vienā disciplīnā."),
});

export type ParticipantInput = z.infer<typeof participantSchema>;

async function validateRegistrations(tx: Transaction, input: ParticipantInput, schoolId: number) {
  const ids = input.registrations.map(registration => registration.categoryId);
  const rows = await tx.select({ category: categories, sportMode: sports.mode, sportCode: sports.code })
    .from(categories).innerJoin(sports, eq(categories.sportId, sports.id))
    .where(and(inArray(categories.id, ids), eq(categories.active, true)));
  if (rows.length !== ids.length) throw new Error("Kāda no izvēlētajām disciplīnām nav pieejama.");
  const existing = await tx.select().from(entries)
    .where(and(eq(entries.schoolId, schoolId), inArray(entries.categoryId, ids)));
  const otherEntries = existing.filter(entry => entry.participantId !== input.id);
  for (const { category, sportMode, sportCode } of rows) {
    if (input.birthYear < category.minBirthYear || input.birthYear > category.maxBirthYear)
      throw new Error(`${category.name}: dzimšanas gads neatbilst kategorijai.`);
    if (category.gender !== "X" && category.gender !== input.gender)
      throw new Error(`${category.name}: dzimums neatbilst kategorijai.`);
    if (sportCode === "skating") {
      const group = category.code.replace(/-[fm]$/, "");
      const [capacity] = await tx.select({ total: sql<number>`count(*)::int` })
        .from(entries).innerJoin(categories, eq(entries.categoryId, categories.id))
        .innerJoin(participants, eq(entries.participantId, participants.id))
        .where(and(eq(categories.sportId, category.sportId), inArray(categories.code, [`${group}-f`, `${group}-m`]),
          eq(participants.active, true), input.id ? sql`${entries.participantId} <> ${input.id}` : undefined));
      if (capacity.total >= 36) throw new Error(`Slidošana: ${group}. grupā sasniegts 36 dalībnieku limits.`);
    }
    const registration = input.registrations.find(item => item.categoryId === category.id)!;
    if (sportCode !== "winter-orienteering") registration.siacNumber = "";
    const categoryEntries = otherEntries.filter(entry => entry.categoryId === category.id);
    if (sportMode === "team") {
      const previous = existing.find(entry => entry.participantId === input.id && entry.categoryId === category.id);
      registration.teamName = numberedTeam(existing.filter(entry => entry.categoryId === category.id), registration.teamNumber, previous?.teamName);
      if (categoryEntries.filter(entry => entry.teamName === registration.teamName).length >= category.teamMax)
        throw new Error(`${category.name}: komandā drīkst būt ne vairāk kā ${category.teamMax} dalībnieki.`);
      const teams = new Set(categoryEntries.map(entry => entry.teamName).filter(Boolean));
      teams.add(registration.teamName);
      if (category.schoolLimit && teams.size > category.schoolLimit)
        throw new Error(`${category.name}: skola drīkst pieteikt ne vairāk kā ${category.schoolLimit} komandas.`);
    } else {
      registration.teamName = "";
      if (category.schoolLimit && categoryEntries.length >= category.schoolLimit)
        throw new Error(`${category.name}: skola drīkst pieteikt ne vairāk kā ${category.schoolLimit} dalībniekus.`);
    }
  }
}


async function countTeams(tx: Transaction, sportId: number, categoryId?: number) {
  const [row] = await tx.select({ total: sql<number>`count(distinct (${entries.schoolId}, ${entries.categoryId}, coalesce(nullif(${entries.teamName}, ''), '1. komanda')))::int` })
    .from(entries).innerJoin(categories, eq(entries.categoryId, categories.id))
    .innerJoin(participants, eq(entries.participantId, participants.id))
    .where(and(eq(categories.sportId, sportId), categoryId === undefined ? undefined : eq(categories.id, categoryId), eq(categories.active, true), eq(participants.active, true)));
  return row.total;
}

async function lockSportLimits(tx: Transaction, registrations: ParticipantInput["registrations"]) {
  const selected = await tx.select().from(categories).where(inArray(categories.id, registrations.map(row => row.categoryId)));
  const sportIds = [...new Set(selected.map(category => category.sportId))];
  if (!sportIds.length) return [];
  // Serialize registrations for each sport before reading capacity.
  const locked = await tx.select().from(sports)
    .where(and(inArray(sports.id, sportIds), sql`(${sports.mode} = 'team' or ${sports.code} = 'skating')`)).orderBy(asc(sports.id)).for("update");
  if (!locked.length) return [];
  const teamSportIds = new Set(locked.map(sport => sport.id));
  const selectedGroups = selected.filter(category => teamSportIds.has(category.sportId));
  const ruleRows = await tx.select().from(settings).where(inArray(settings.key, [
    ...locked.map(sport => sportTeamLimitKey(sport.id)),
    ...selectedGroups.map(category => categoryTeamLimitKey(category.id)),
  ]));
  const values = new Map(ruleRows.map(row => [row.key, row.value]));
  const limits: { sportId: number; categoryId?: number; label: string; limit: number; before: number }[] = [];
  for (const sport of locked) {
    if (sport.mode !== "team") continue;
    const limit = sportTeamLimit(sport.code, values.get(sportTeamLimitKey(sport.id)));
    if (limit !== null) limits.push({ sportId: sport.id, label: sport.name, limit, before: await countTeams(tx, sport.id) });
    for (const category of selectedGroups.filter(group => group.sportId === sport.id)) {
      const { totalTeamLimit } = categoryTeamRules(category.id, values);
      if (totalTeamLimit !== null) limits.push({
        sportId: sport.id, categoryId: category.id, label: `${sport.name} · ${category.name}`,
        limit: totalTeamLimit, before: await countTeams(tx, sport.id, category.id),
      });
    }
  }
  return limits;
}

async function saveParticipant(tx: Transaction, schoolId: number, data: ParticipantInput) {
  const limits = await lockSportLimits(tx, data.registrations);
  let participantId = data.id;
  if (participantId) {
    const [person] = await tx.select().from(participants).where(and(
      eq(participants.id, participantId), eq(participants.schoolId, schoolId), eq(participants.active, true),
    ));
    if (!person) throw new Error("Dalībnieks nav atrasts.");
  }
  // Lock before checking results: a concurrent judge save must finish first or
  // wait until this edit commits. Retained entries keep their original IDs.
  const previous = participantId ? await tx.select().from(entries)
    .where(and(eq(entries.participantId, participantId), eq(entries.schoolId, schoolId))).for("update") : [];
  const scoredRows = previous.length ? await tx.select({ entryId: results.entryId }).from(results)
    .where(inArray(results.entryId, previous.map(entry => entry.id))) : [];
  const scoredIds = new Set(scoredRows.map(row => row.entryId));
  await validateRegistrations(tx, data, schoolId);
  for (const entry of previous) {
    const next = data.registrations.find(registration => registration.categoryId === entry.categoryId);
    if (scoredIds.has(entry.id) && (!next || (next.teamName || null) !== entry.teamName))
      throw new Error("Disciplīnu vai komandu ar ievadītu rezultātu nevar mainīt vai noņemt. Sazinieties ar organizatoru.");
  }
  const details = { firstName: data.firstName, lastName: data.lastName, birthYear: data.birthYear, gender: data.gender };
  if (participantId) {
    await tx.update(participants).set(details).where(eq(participants.id, participantId));
  } else {
    const [person] = await tx.insert(participants).values({ schoolId, ...details }).returning({ id: participants.id });
    participantId = person.id;
  }
  const wantedCategories = new Set(data.registrations.map(registration => registration.categoryId));
  const removedIds = previous.filter(entry => !wantedCategories.has(entry.categoryId)).map(entry => entry.id);
  if (removedIds.length) await tx.delete(entries).where(inArray(entries.id, removedIds));
  for (const registration of data.registrations) {
    const existing = previous.find(entry => entry.categoryId === registration.categoryId);
    const teamName = registration.teamName || null;
    const siacNumber = registration.siacNumber === undefined ? existing?.siacNumber ?? null : registration.siacNumber || null;
    if (existing) {
      if (existing.teamName !== teamName || existing.siacNumber !== siacNumber)
        await tx.update(entries).set({ teamName, siacNumber }).where(eq(entries.id, existing.id));
    } else {
      await tx.insert(entries).values({ schoolId, participantId, categoryId: registration.categoryId, teamName, siacNumber });
    }
  }
  for (const { sportId, categoryId, label, limit, before } of limits) {
    const after = await countTeams(tx, sportId, categoryId);
    if (after > limit && after > before) throw new Error(`${label}: sasniegts kopējais limits — ${limit} komandas. Jaunu komandu pievienot nevar.`);
  }
  return { ok: true, participantId };
}

async function deleteParticipant(tx: Transaction, schoolId: number, participantId: number) {
  const [person] = await tx.select({ id: participants.id }).from(participants)
    .where(and(eq(participants.id, participantId), eq(participants.schoolId, schoolId), eq(participants.active, true)));
  if (!person) throw new Error("Dalībnieks nav atrasts.");
  const registrations = await tx.select({ id: entries.id }).from(entries)
    .where(and(eq(entries.participantId, participantId), eq(entries.schoolId, schoolId))).for("update");
  if (registrations.length) {
    const [result] = await tx.select({ id: results.id }).from(results)
      .where(inArray(results.entryId, registrations.map(entry => entry.id))).limit(1);
    if (result) throw new Error("Dalībnieku ar ievadītu rezultātu nevar noņemt. Sazinieties ar organizatoru.");
    await tx.delete(entries).where(inArray(entries.id, registrations.map(entry => entry.id)));
  }
  await tx.update(participants).set({ active: false }).where(eq(participants.id, participantId));
  return { ok: true };
}

export async function mutateSchoolRoster(schoolId: number, action: string, payload: Record<string, unknown>) {
  return withTransaction(async tx => {
    // Share-lock the switch so closing registration cannot race a roster write.
    const [editing] = await tx.select().from(settings).where(eq(settings.key, "roster_editing_open")).for("share");
    if (!festivalRegistrationOpen(editing?.value)) throw new Error("Komandas sastāva pievienošana un labošana ir slēgta. Sazinieties ar organizatoru.");
    const [school] = await tx.select().from(schools).where(eq(schools.id, schoolId)).for("update");
    if (!school || school.status !== "approved") throw new Error("Skolas pieteikums nav apstiprināts.");

    if (action === "submit-roster") {
      const people = await tx.select({ id: participants.id, gender: participants.gender }).from(participants)
        .where(and(eq(participants.schoolId, schoolId), eq(participants.active, true)));
      const teamLeaders = await tx.select({ id: leaders.id }).from(leaders).where(eq(leaders.schoolId, schoolId));
      const registrations = await tx.select().from(entries).where(eq(entries.schoolId, schoolId));
      const categoryIds = [...new Set(registrations.map(entry => entry.categoryId))];
      const usedCategories = categoryIds.length ? await tx.select().from(categories).where(inArray(categories.id, categoryIds)) : [];
      const sportIds = [...new Set(usedCategories.map(category => category.sportId))];
      const usedSports = sportIds.length ? await tx.select().from(sports).where(inArray(sports.id, sportIds)).orderBy(asc(sports.id)).for("share") : [];
      const ruleRows = categoryIds.length ? await tx.select().from(settings)
        .where(inArray(settings.key, categoryIds.map(categoryMixedTeamKey))) : [];
      const values = new Map(ruleRows.map(row => [row.key, row.value]));
      const teamIssues = teamRosterIssues(registrations, people, usedSports.map(sport => ({
        ...sport, categories: usedCategories.filter(category => category.sportId === sport.id)
          .map(category => ({ ...category, ...categoryTeamRules(category.id, values) })),
      })));
      const registered = new Set(registrations.map(entry => entry.participantId));
      const readiness = rosterReadiness(people.length, teamLeaders.length, school.rosterSubmittedAt,
        people.filter(person => !registered.has(person.id)).length, teamIssues);
      if (!readiness.canSubmit) throw new Error(readiness.issues.join(" "));
      const submittedAt = school.rosterSubmittedAt ?? new Date().toISOString();
      await tx.update(schools).set({ rosterSubmittedAt: submittedAt }).where(eq(schools.id, schoolId));
      return { ok: true, submittedAt };
    }

    let response: Record<string, unknown>;
    if (action === "save-participant") {
      response = await saveParticipant(tx, schoolId, participantSchema.parse(payload));
    } else if (action === "delete-participant") {
      response = await deleteParticipant(tx, schoolId, z.number().int().positive().parse(payload.participantId));
    } else if (action === "add-leader") {
      const data = z.object({
        fullName: z.string().trim().min(3).max(180), role: z.string().trim().min(2).max(120),
        email: z.string().trim().email().optional().or(z.literal("")), phone: z.string().trim().max(40).optional(),
      }).parse(payload);
      const [leader] = await tx.insert(leaders).values({ schoolId, ...data }).returning();
      response = { leader };
    } else if (action === "delete-leader") {
      const leaderId = z.number().int().positive().parse(payload.leaderId);
      const removed = await tx.delete(leaders).where(and(eq(leaders.id, leaderId), eq(leaders.schoolId, schoolId))).returning({ id: leaders.id });
      if (!removed.length) throw new Error("Vadītājs nav atrasts.");
      response = { ok: true };
    } else {
      throw new Error("Nezināma darbība.");
    }
    // Any successful roster change requires the school to confirm it again.
    await tx.update(schools).set({ rosterSubmittedAt: null, rosterRevision: sql`${schools.rosterRevision} + 1` }).where(eq(schools.id, schoolId));
    return response;
  });
}
