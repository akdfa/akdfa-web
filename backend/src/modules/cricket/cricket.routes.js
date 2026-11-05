const { Router } = require("express");
const { z } = require("zod");
const prisma = require("../../config/prisma");
const validate = require("../../middleware/validate");
const { requireAuth, attachAuthIfPresent } = require("../../middleware/auth");
const { requireRole, RANK } = require("../../middleware/requireRole");
const asyncHandler = require("../../utils/asyncHandler");
const ApiError = require("../../utils/ApiError");

const { requireActive } = require("../../middleware/requireActive");
const { assertCanManage, canManage, scopeOfUnit } = require("../../middleware/scope");

const router = Router();


// ---- scope: a team belongs to a unit, so that unit's admins (and the district/state above) manage it -----
const teamScope = (team) => ({ districtId: team.unit.districtId, unitId: team.unitId });
async function loadTeam(id) {
  const team = await prisma.team.findUnique({ where: { id }, include: { unit: { select: { districtId: true } } } });
  if (!team) throw ApiError.notFound("Team not found");
  return team;
}
async function assertManagesTeam(auth, teamId) {
  const team = await loadTeam(teamId);
  assertCanManage(auth, teamScope(team), "You can only manage teams in your own unit or district");
  return team;
}

// ---- Teams --------------------------------------------------------------
// Phase 3 — "Manage cricket teams: register teams, build rosters, name captains."

router.get(
  "/teams",
  asyncHandler(async (req, res) => {
    const { unitId } = req.query;
    const teams = await prisma.team.findMany({
      where: { unitId: unitId || undefined },
      include: { captain: { select: { fullName: true } }, _count: { select: { players: true } } },
    });
    res.json({ teams });
  })
);

router.get(
  "/teams/:id",
  asyncHandler(async (req, res) => {
    const team = await prisma.team.findUnique({
      where: { id: req.params.id },
      include: { players: { include: { member: { select: { fullName: true } } } } },
    });
    if (!team) throw ApiError.notFound("Team not found");
    res.json({ team });
  })
);

router.post(
  "/teams",
  requireAuth,
  requireRole("UNIT_ADMIN"),
  validate({ body: z.object({ unitId: z.string(), name: z.string().min(2), season: z.string(), captainId: z.string().optional() }) }),
  asyncHandler(async (req, res) => {
    const unit = await prisma.unit.findUnique({ where: { id: req.body.unitId } });
    if (!unit) throw ApiError.badRequest("Unknown unit");
    assertCanManage(req.auth, scopeOfUnit(unit), "You can only create teams in your own unit or district");
    const team = await prisma.team.create({ data: req.body });
    res.status(201).json({ team });
  })
);

router.patch(
  "/teams/:id",
  requireAuth,
  requireRole("UNIT_ADMIN"),
  validate({ body: z.object({ name: z.string().min(2).optional(), captainId: z.string().optional() }) }),
  asyncHandler(async (req, res) => {
    await assertManagesTeam(req.auth, req.params.id);
    const team = await prisma.team.update({ where: { id: req.params.id }, data: req.body });
    res.json({ team });
  })
);

// ---- Players --------------------------------------------------------------
// Phase 2 — "See your local team's roster."

router.post(
  "/teams/:teamId/players",
  requireAuth,
  requireRole("UNIT_ADMIN"),
  validate({
    body: z.object({
      memberId: z.string(),
      jerseyNumber: z.number().int().optional(),
      position: z.string().optional(),
      battingStyle: z.string().optional(),
      bowlingStyle: z.string().optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    await assertManagesTeam(req.auth, req.params.teamId);
    const player = await prisma.player.create({ data: { ...req.body, teamId: req.params.teamId } });
    res.status(201).json({ player });
  })
);

router.delete(
  "/players/:id",
  requireAuth,
  requireRole("UNIT_ADMIN"),
  asyncHandler(async (req, res) => {
    const player = await prisma.player.findUnique({ where: { id: req.params.id } });
    if (!player) throw ApiError.notFound("Player not found");
    await assertManagesTeam(req.auth, player.teamId);
    await prisma.player.delete({ where: { id: req.params.id } });
    res.status(204).send();
  })
);

// ---- Matches --------------------------------------------------------------
// Phase 2 — "upcoming matches" / Phase 3 — "schedule practice matches" / submit scorecards.

// Who may see a match. STATE-level: everyone, including the public. DISTRICT-level: only members of that district
// (the host team's district); the State Committee sees everything. Admins of a district are members of it.
function matchVisibility(auth) {
  if (!auth) return { scope: "STATE" };
  if (auth.role === "STATE_ADMIN") return {};
  return { OR: [{ scope: "STATE" }, { scope: "DISTRICT", districtId: auth.districtId }] };
}
function canSeeMatch(auth, m) {
  if (m.scope === "STATE") return true;
  if (!auth) return false;
  return auth.role === "STATE_ADMIN" || m.districtId === auth.districtId;
}

router.get(
  "/matches",
  attachAuthIfPresent,
  asyncHandler(async (req, res) => {
    const { teamId, status } = req.query;
    const matches = await prisma.match.findMany({
      where: {
        AND: [
          matchVisibility(req.auth),
          {
            status: status || undefined,
            OR: teamId ? [{ homeTeamId: teamId }, { awayTeamId: teamId }] : undefined,
          },
        ],
      },
      include: { homeTeam: true, awayTeam: true },
      orderBy: { scheduledAt: "desc" },
    });
    res.json({ matches });
  })
);

router.get(
  "/matches/:id",
  attachAuthIfPresent,
  asyncHandler(async (req, res) => {
    const match = await prisma.match.findUnique({
      where: { id: req.params.id },
      include: {
        homeTeam: true,
        awayTeam: true,
        playerStats: { include: { player: { include: { member: { select: { fullName: true } } } } } },
        _count: { select: { predictions: true } },
      },
    });
    if (!match || !canSeeMatch(req.auth, match)) throw ApiError.notFound("Match not found"); // 404, so a hidden match isn't revealed
    res.json({ match });
  })
);

// ---- Tournaments ---------------------------------------------------------
// A tournament is an Event of type TOURNAMENT that lives inside ONE unit (unitId set). District committees create and
// manage them for the units in their district (State: any unit); unit members can see their own unit's tournaments.
// Fixtures are ordinary matches linked to the tournament through match.eventId (see POST /matches).
const tournamentSchema = z.object({
  unitId: z.string().min(1),
  title: z.string().min(2),
  description: z.string().optional(),
  location: z.string().optional(),
  startsAt: z.coerce.date(),
  endsAt: z.coerce.date().optional(),
});
const tournamentSelect = {
  id: true, title: true, description: true, location: true, startsAt: true, endsAt: true, status: true,
  unitId: true, districtId: true, createdAt: true,
  unit: { select: { name: true } }, district: { select: { name: true } },
  _count: { select: { matches: true } },
};
async function loadTournament(id) {
  const t = await prisma.event.findFirst({ where: { id, type: "TOURNAMENT", unitId: { not: null } }, select: tournamentSelect });
  if (!t) throw ApiError.notFound("Tournament not found");
  return t;
}
// Reading: your own unit, or any unit you manage.
function assertCanSeeTournament(auth, t) {
  if (t.unitId === auth.unitId) return;
  assertCanManage(auth, { districtId: t.districtId, unitId: t.unitId }, "You can only see tournaments in your own unit or district");
}

router.get(
  "/tournaments",
  requireAuth,
  asyncHandler(async (req, res) => {
    const where = { type: "TOURNAMENT", unitId: { not: null } };
    if (req.query.all === "1" && RANK[req.auth.role] >= RANK.DISTRICT_ADMIN) {
      if (req.auth.role !== "STATE_ADMIN") where.districtId = req.auth.districtId; // every unit in my district
    } else {
      const unitId = req.query.unitId || req.auth.unitId;
      if (unitId !== req.auth.unitId) {
        const unit = await prisma.unit.findUnique({ where: { id: unitId } });
        if (!unit) throw ApiError.notFound("Unit not found");
        assertCanManage(req.auth, scopeOfUnit(unit), "You can only see tournaments in your own unit or district");
      }
      where.unitId = unitId;
    }
    const tournaments = await prisma.event.findMany({ where, orderBy: { startsAt: "desc" }, select: tournamentSelect });
    res.json({ tournaments });
  })
);

router.get(
  "/tournaments/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const tournament = await loadTournament(req.params.id);
    assertCanSeeTournament(req.auth, tournament);
    const matches = await prisma.match.findMany({
      where: { eventId: tournament.id },
      orderBy: { scheduledAt: "asc" },
      select: { id: true, scheduledAt: true, venue: true, status: true, homeScore: true, awayScore: true, resultSummary: true, homeTeam: { select: { id: true, name: true } }, awayTeam: { select: { id: true, name: true } } },
    });
    res.json({ tournament, matches });
  })
);

router.post(
  "/tournaments",
  requireAuth,
  requireRole("DISTRICT_ADMIN"),
  validate({ body: tournamentSchema }),
  asyncHandler(async (req, res) => {
    const unit = await prisma.unit.findUnique({ where: { id: req.body.unitId } });
    if (!unit || unit.status !== "APPROVED") throw ApiError.badRequest("Choose an approved unit");
    assertCanManage(req.auth, scopeOfUnit(unit), "You can only create tournaments in your own district's units");
    const { unitId, ...rest } = req.body;
    const event = await prisma.event.create({
      data: { ...rest, type: "TOURNAMENT", scope: "UNIT", status: "APPROVED", unitId: unit.id, districtId: unit.districtId, createdById: req.auth.id },
      select: tournamentSelect,
    });
    res.status(201).json({ tournament: event });
  })
);

router.patch(
  "/tournaments/:id",
  requireAuth,
  requireRole("DISTRICT_ADMIN"),
  validate({ body: tournamentSchema.omit({ unitId: true }).partial() }),
  asyncHandler(async (req, res) => {
    const t = await loadTournament(req.params.id);
    assertCanManage(req.auth, { districtId: t.districtId, unitId: t.unitId });
    const tournament = await prisma.event.update({ where: { id: t.id }, data: req.body, select: tournamentSelect });
    res.json({ tournament });
  })
);

// Deleting a tournament keeps its matches (they just stop belonging to it).
router.delete(
  "/tournaments/:id",
  requireAuth,
  requireRole("DISTRICT_ADMIN"),
  asyncHandler(async (req, res) => {
    const t = await loadTournament(req.params.id);
    assertCanManage(req.auth, { districtId: t.districtId, unitId: t.unitId });
    await prisma.match.updateMany({ where: { eventId: t.id }, data: { eventId: null } });
    await prisma.event.delete({ where: { id: t.id } });
    res.status(204).send();
  })
);

router.post(
  "/matches",
  requireAuth,
  requireRole("UNIT_ADMIN"),
  validate({
    body: z.object({
      eventId: z.string().optional(),
      homeTeamId: z.string(),
      awayTeamId: z.string(),
      venue: z.string().optional(),
      scheduledAt: z.coerce.date(),
      // DISTRICT: only the host district's members see it. STATE: everyone. Only the State Committee can set STATE.
      scope: z.enum(["DISTRICT", "STATE"]).default("DISTRICT"),
    }),
  }),
  asyncHandler(async (req, res) => {
    if (req.body.scope === "STATE" && req.auth.role !== "STATE_ADMIN") throw ApiError.forbidden("Only the State Committee can schedule state-level matches");
    const home = await assertManagesTeam(req.auth, req.body.homeTeamId); // the host team schedules the match
    if (req.body.eventId) {
      // A fixture inside a tournament: the tournament must be in scope and both teams must belong to its unit.
      const t = await loadTournament(req.body.eventId);
      assertCanManage(req.auth, { districtId: t.districtId, unitId: t.unitId }, "You can only add fixtures to tournaments in your own unit or district");
      const away = await loadTeam(req.body.awayTeamId);
      if (home.unitId !== t.unitId || away.unitId !== t.unitId) throw ApiError.badRequest("Both teams must belong to the tournament's unit");
      if (home.id === away.id) throw ApiError.badRequest("Pick two different teams");
    }
    // Tournament fixtures live inside one unit, so they are always district-level.
    const scope = req.body.eventId ? "DISTRICT" : req.body.scope;
    const match = await prisma.match.create({ data: { ...req.body, scope, districtId: home.unit.districtId } });
    res.status(201).json({ match });
  })
);

// Phase 3 — "Log events and matches: submit scores, brackets ... up to the state."
router.patch(
  "/matches/:id/result",
  requireAuth,
  requireRole("UNIT_ADMIN"),
  validate({
    body: z.object({
      status: z.enum(["LIVE", "COMPLETED", "CANCELLED"]),
      resultSummary: z.string().optional(),
      homeScore: z.string().optional(),
      awayScore: z.string().optional(),
      photos: z.array(z.string().url()).optional(),
      stats: z
        .array(z.object({ playerId: z.string(), runs: z.number().int().optional(), wickets: z.number().int().optional(), catches: z.number().int().optional() }))
        .optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    const { stats, ...matchData } = req.body;
    const existing = await prisma.match.findUnique({
      where: { id: req.params.id },
      include: { homeTeam: { include: { unit: { select: { districtId: true } } } }, awayTeam: { include: { unit: { select: { districtId: true } } } } },
    });
    if (!existing) throw ApiError.notFound("Match not found");
    if (!canManage(req.auth, teamScope(existing.homeTeam)) && !canManage(req.auth, teamScope(existing.awayTeam))) {
      throw ApiError.forbidden("Only the host or visiting team's admins can submit a result");
    }
    const match = await prisma.match.update({ where: { id: req.params.id }, data: matchData });

    if (stats?.length) {
      await prisma.$transaction(
        stats.map((s) =>
          prisma.playerMatchStat.upsert({
            where: { matchId_playerId: { matchId: match.id, playerId: s.playerId } },
            update: s,
            create: { ...s, matchId: match.id, playerId: s.playerId },
          })
        )
      );
    }

    res.json({ match });
  })
);

// Phase 2 — "guess match results."
router.post(
  "/matches/:id/predict",
  requireAuth,
  requireActive,
  validate({ body: z.object({ predictedWinnerTeamId: z.string() }) }),
  asyncHandler(async (req, res) => {
    const m = await prisma.match.findUnique({ where: { id: req.params.id }, select: { scope: true, districtId: true } });
    if (!m || !canSeeMatch(req.auth, m)) throw ApiError.notFound("Match not found");
    const prediction = await prisma.matchPrediction.upsert({
      where: { matchId_memberId: { matchId: req.params.id, memberId: req.auth.id } },
      update: req.body,
      create: { ...req.body, matchId: req.params.id, memberId: req.auth.id },
    });
    res.status(201).json({ prediction });
  })
);

// ---- Trials --------------------------------------------------------------
// Phase 2 — "trial dates ... and put your name forward."

router.get(
  "/trials",
  asyncHandler(async (req, res) => {
    const { teamId } = req.query;
    const trials = await prisma.trial.findMany({ where: { teamId: teamId || undefined }, orderBy: { scheduledAt: "asc" } });
    res.json({ trials });
  })
);

router.post(
  "/trials",
  requireAuth,
  requireRole("UNIT_ADMIN"),
  validate({ body: z.object({ teamId: z.string(), eventId: z.string().optional(), scheduledAt: z.coerce.date(), location: z.string().optional(), description: z.string().optional() }) }),
  asyncHandler(async (req, res) => {
    await assertManagesTeam(req.auth, req.body.teamId);
    const trial = await prisma.trial.create({ data: req.body });
    res.status(201).json({ trial });
  })
);

router.get(
  "/trials/:id/applications",
  requireAuth,
  requireRole("UNIT_ADMIN"),
  asyncHandler(async (req, res) => {
    const trial = await prisma.trial.findUnique({ where: { id: req.params.id } });
    if (!trial) throw ApiError.notFound("Trial not found");
    await assertManagesTeam(req.auth, trial.teamId); // applicants' phone numbers stay inside the team's scope
    const applications = await prisma.trialApplication.findMany({
      where: { trialId: req.params.id },
      include: { member: { select: { fullName: true, memberNumber: true, phone: true } } },
      orderBy: { createdAt: "asc" },
    });
    res.json({ applications });
  })
);

router.post(
  "/trials/:id/apply",
  requireAuth,
  requireActive,
  asyncHandler(async (req, res) => {
    const application = await prisma.trialApplication.upsert({
      where: { trialId_memberId: { trialId: req.params.id, memberId: req.auth.id } },
      update: {},
      create: { trialId: req.params.id, memberId: req.auth.id },
    });
    res.status(201).json({ application });
  })
);

router.patch(
  "/trials/applications/:id",
  requireAuth,
  requireRole("UNIT_ADMIN"),
  validate({ body: z.object({ status: z.enum(["SHORTLISTED", "SELECTED", "REJECTED"]), notes: z.string().optional() }) }),
  asyncHandler(async (req, res) => {
    const existing = await prisma.trialApplication.findUnique({ where: { id: req.params.id }, include: { trial: true } });
    if (!existing) throw ApiError.notFound("Application not found");
    await assertManagesTeam(req.auth, existing.trial.teamId);
    const application = await prisma.trialApplication.update({ where: { id: req.params.id }, data: req.body });
    res.json({ application });
  })
);

module.exports = router;
