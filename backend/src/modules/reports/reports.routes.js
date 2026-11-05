const { Router } = require("express");
const { z } = require("zod");
const prisma = require("../../config/prisma");
const validate = require("../../middleware/validate");
const { requireAuth } = require("../../middleware/auth");
const { requireRole } = require("../../middleware/requireRole");
const asyncHandler = require("../../utils/asyncHandler");
const ApiError = require("../../utils/ApiError");
const { assertCanManage, scopeOfUnit } = require("../../middleware/scope");

const router = Router();

// Phase 4 — "Every district submits a monthly activity report ... so the Committee
// always knows what's happening on the ground."

router.get(
  "/",
  requireAuth,
  requireRole("DISTRICT_ADMIN"),
  asyncHandler(async (req, res) => {
    const { districtId } = req.query;
    const reports = await prisma.districtActivityReport.findMany({
      where: { districtId: req.auth.role === "STATE_ADMIN" ? districtId || undefined : req.auth.districtId },
      orderBy: { month: "desc" },
      include:
        req.auth.role === "STATE_ADMIN"
          ? { district: { select: { name: true, code: true } }, submittedBy: { select: { fullName: true } } }
          : undefined,
    });
    res.json({ reports });
  })
);

router.post(
  "/",
  requireAuth,
  requireRole("DISTRICT_ADMIN"),
  validate({
    body: z.object({
      month: z.coerce.date(),
      eventsRun: z.number().int().min(0).default(0),
      teamsManaged: z.number().int().min(0).default(0),
      summary: z.string().optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    const report = await prisma.districtActivityReport.upsert({
      where: { districtId_month: { districtId: req.auth.districtId, month: req.body.month } },
      update: { ...req.body, submittedById: req.auth.id, submittedAt: new Date() },
      create: { ...req.body, districtId: req.auth.districtId, submittedById: req.auth.id },
    });
    res.status(201).json({ report });
  })
);

// Phase 4 — "See total membership, fee collection, and growth trends across the whole state."
router.get(
  "/state-overview",
  requireAuth,
  requireRole("STATE_ADMIN"),
  asyncHandler(async (req, res) => {
    const [totalMembers, activeMembers, districts, feesCollected] = await Promise.all([
      prisma.member.count(),
      prisma.member.count({ where: { status: "ACTIVE" } }),
      prisma.district.count(),
      prisma.membershipFee.aggregate({ _sum: { amount: true }, where: { status: "SUCCESS" } }),
    ]);
    res.json({
      totalMembers,
      activeMembers,
      districts,
      feesCollected: feesCollected._sum.amount || 0,
    });
  })
);

// Phase 4 — "growth trends across the whole state": last 12 months of
// member sign-ups and fee collection, plus a per-district breakdown.
router.get(
  "/trends",
  requireAuth,
  requireRole("STATE_ADMIN"),
  asyncHandler(async (req, res) => {
    const now = new Date();
    const months = [];
    for (let i = 11; i >= 0; i--) {
      const start = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const end = new Date(now.getFullYear(), now.getMonth() - i + 1, 1);
      months.push({ label: start.toISOString().slice(0, 7), start, end });
    }

    const [members, fees, byDistrict] = await Promise.all([
      prisma.member.findMany({
        where: { joinedAt: { gte: months[0].start } },
        select: { joinedAt: true },
      }),
      prisma.membershipFee.findMany({
        where: { status: "SUCCESS", paidAt: { gte: months[0].start } },
        select: { paidAt: true, amount: true },
      }),
      prisma.district.findMany({
        select: { id: true, name: true, code: true, _count: { select: { members: true, units: true } } },
        orderBy: { name: "asc" },
      }),
    ]);

    const series = months.map((m) => ({
      month: m.label,
      newMembers: members.filter((x) => x.joinedAt >= m.start && x.joinedAt < m.end).length,
      feesCollected: fees
        .filter((x) => x.paidAt >= m.start && x.paidAt < m.end)
        .reduce((sum, x) => sum + Number(x.amount), 0),
    }));

    res.json({ series, districts: byDistrict });
  })
);

// The State Committee landing dashboard: everything they need on one screen — membership health, money, what
// needs their attention, per-district status, upcoming events and the latest admin activity.
router.get(
  "/state-dashboard",
  requireAuth,
  requireRole("STATE_ADMIN"),
  asyncHandler(async (req, res) => {
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const yearStart = new Date(now.getFullYear(), 0, 1);
    const in30 = new Date(now.getTime() + 30 * 86400000);
    const PAID_ORDERS = ["PAID", "PROCESSING", "SHIPPED", "DELIVERED"];
    const sum = (agg) => Number(agg._sum.amount || 0);

    const [
      statusRows, roleRows, newThisMonth, expiringSoon, unitCount,
      feeTotal, feeYear, feeMonth, feesPending, sponsorPaid, sponsorOpen,
      orderRows, orderRevenue, openFeedback, upcoming, pendingMembers, audit,
      districts, districtMemberRows, reportsThisMonth, pollsOpen, newsCount,
    ] = await Promise.all([
      prisma.member.groupBy({ by: ["status"], _count: { _all: true } }),
      prisma.member.groupBy({ by: ["role"], _count: { _all: true }, where: { status: "ACTIVE" } }),
      prisma.member.count({ where: { joinedAt: { gte: monthStart } } }),
      prisma.member.count({ where: { status: "ACTIVE", membershipExpiresAt: { gte: now, lte: in30 } } }),
      prisma.unit.count({ where: { status: "APPROVED" } }),
      prisma.membershipFee.aggregate({ _sum: { amount: true }, where: { status: "SUCCESS" } }),
      prisma.membershipFee.aggregate({ _sum: { amount: true }, where: { status: "SUCCESS", paidAt: { gte: yearStart } } }),
      prisma.membershipFee.aggregate({ _sum: { amount: true }, where: { status: "SUCCESS", paidAt: { gte: monthStart } } }),
      prisma.membershipFee.count({ where: { status: "PENDING" } }),
      prisma.sponsorPayment.aggregate({ _sum: { amount: true }, where: { status: "SUCCESS" } }),
      prisma.sponsorPayment.count({ where: { status: "PENDING" } }),
      prisma.order.groupBy({ by: ["status"], _count: { _all: true } }),
      prisma.order.aggregate({ _sum: { totalAmount: true }, where: { status: { in: PAID_ORDERS } } }),
      prisma.feedback.count({ where: { status: "OPEN" } }),
      prisma.event.findMany({
        where: { status: "APPROVED", startsAt: { gte: now } },
        orderBy: { startsAt: "asc" }, take: 5,
        select: { id: true, title: true, type: true, startsAt: true, location: true, district: { select: { name: true } }, _count: { select: { rsvps: true } } },
      }),
      prisma.member.findMany({
        where: { status: "PENDING" }, orderBy: { joinedAt: "asc" }, take: 6,
        select: { id: true, fullName: true, memberNumber: true, joinedAt: true, unit: { select: { name: true } }, district: { select: { name: true } } },
      }),
      prisma.auditLog.findMany({
        orderBy: { createdAt: "desc" }, take: 8,
        select: { id: true, action: true, entityType: true, createdAt: true, actor: { select: { fullName: true, role: true } } },
      }),
      prisma.district.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, code: true, _count: { select: { units: true } } } }),
      prisma.member.groupBy({ by: ["districtId", "status"], _count: { _all: true } }),
      prisma.districtActivityReport.findMany({ where: { month: { gte: monthStart } }, select: { districtId: true } }),
      prisma.poll.count({ where: { OR: [{ closesAt: null }, { closesAt: { gt: now } }] } }),
      prisma.newsPost.count({ where: { publishedAt: { not: null } } }),
    ]);

    const count = (rows, key, val) => rows.filter((r) => r[key] === val).reduce((n, r) => n + r._count._all, 0);
    const members = Object.fromEntries(["PENDING", "ACTIVE", "LAPSED", "SUSPENDED", "REJECTED"].map((st) => [st.toLowerCase(), count(statusRows, "status", st)]));
    members.total = Object.values(members).reduce((a, b) => a + b, 0);
    const reported = new Set(reportsThisMonth.map((r) => r.districtId));
    const orders = Object.fromEntries(orderRows.map((r) => [r.status, r._count._all]));

    res.json({
      generatedAt: now,
      members: { ...members, newThisMonth, expiringSoon },
      structure: {
        districts: districts.length,
        units: unitCount,
        admins: { state: count(roleRows, "role", "STATE_ADMIN"), district: count(roleRows, "role", "DISTRICT_ADMIN"), unit: count(roleRows, "role", "UNIT_ADMIN") },
      },
      money: {
        feesTotal: sum(feeTotal), feesThisYear: sum(feeYear), feesThisMonth: sum(feeMonth), feesPending,
        sponsorReceived: sum(sponsorPaid), sponsorRequestsOpen: sponsorOpen,
        storeRevenue: Number(orderRevenue._sum.totalAmount || 0),
      },
      attention: {
        pendingApprovals: members.pending,
        openFeedback,
        ordersToProcess: (orders.PAID || 0) + (orders.PROCESSING || 0),
        districtsWithoutReport: districts.filter((d) => !reported.has(d.id)).map((d) => d.name),
        lapsedMembers: members.lapsed,
        expiringSoon,
      },
      content: { newsPublished: newsCount, openPolls: pollsOpen, upcomingEvents: upcoming },
      pendingMembers,
      recentActivity: audit,
      districts: districts.map((d) => ({
        id: d.id, name: d.name, code: d.code, units: d._count.units,
        members: districtMemberRows.filter((r) => r.districtId === d.id).reduce((n, r) => n + r._count._all, 0),
        active: districtMemberRows.filter((r) => r.districtId === d.id && r.status === "ACTIVE").reduce((n, r) => n + r._count._all, 0),
        pending: districtMemberRows.filter((r) => r.districtId === d.id && r.status === "PENDING").reduce((n, r) => n + r._count._all, 0),
        reportSubmitted: reported.has(d.id),
      })),
    });
  })
);

// Unit committee dashboard: everything about ONE unit. A unit admin always gets their own unit; a district admin
// gets their own unit by default and can pick any unit in their district (?unitId=). Scope is enforced server-side.
router.get(
  "/unit-dashboard",
  requireAuth,
  requireRole("UNIT_ADMIN"),
  asyncHandler(async (req, res) => {
    const unitId = req.auth.role === "UNIT_ADMIN" ? req.auth.unitId : req.query.unitId || req.auth.unitId;
    const unit = await prisma.unit.findUnique({ where: { id: unitId }, include: { district: { select: { id: true, name: true, region: true } } } });
    if (!unit) throw ApiError.notFound("Unit not found");
    assertCanManage(req.auth, scopeOfUnit(unit), "You can only view your own unit or district");

    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const yearStart = new Date(now.getFullYear(), 0, 1);
    const in30 = new Date(now.getTime() + 30 * 86400000);
    const inUnit = { unitId: unit.id };
    const unitTeam = { unitId: unit.id };

    const [
      statusRows, newThisMonth, expiringSoon, admins, pendingMembers, recentMembers, roster,
      feesYear, feesMonth, teams, upcomingMatches, recentResults, trials, events, openFeedback, feedbackList, siblings,
    ] = await Promise.all([
      prisma.member.groupBy({ by: ["status"], where: inUnit, _count: { _all: true } }),
      prisma.member.count({ where: { ...inUnit, joinedAt: { gte: monthStart } } }),
      prisma.member.count({ where: { ...inUnit, status: "ACTIVE", membershipExpiresAt: { gte: now, lte: in30 } } }),
      prisma.member.findMany({ where: { ...inUnit, status: "ACTIVE", role: { not: "MEMBER" } }, orderBy: { fullName: "asc" }, select: { id: true, fullName: true, role: true, memberNumber: true } }),
      prisma.member.findMany({ where: { ...inUnit, status: "PENDING" }, orderBy: { joinedAt: "asc" }, take: 8, select: { id: true, fullName: true, memberNumber: true, joinedAt: true } }),
      prisma.member.findMany({ where: { ...inUnit, status: "ACTIVE" }, orderBy: { joinedAt: "desc" }, take: 5, select: { id: true, fullName: true, memberNumber: true, joinedAt: true } }),
      prisma.member.findMany({ where: { ...inUnit, status: { in: ["ACTIVE", "LAPSED", "SUSPENDED"] } }, orderBy: { fullName: "asc" }, take: 12, select: { id: true, fullName: true, memberNumber: true, status: true, role: true, joinedAt: true, membershipExpiresAt: true } }),
      prisma.membershipFee.aggregate({ _sum: { amount: true }, _count: { _all: true }, where: { status: "SUCCESS", paidAt: { gte: yearStart }, member: inUnit } }),
      prisma.membershipFee.aggregate({ _sum: { amount: true }, where: { status: "SUCCESS", paidAt: { gte: monthStart }, member: inUnit } }),
      prisma.team.findMany({ where: unitTeam, orderBy: { name: "asc" }, select: { id: true, name: true, season: true, captain: { select: { fullName: true } }, _count: { select: { players: true } } } }),
      prisma.match.findMany({
        where: { status: { in: ["SCHEDULED", "LIVE"] }, scheduledAt: { gte: new Date(now.getTime() - 3 * 3600000) }, OR: [{ homeTeam: unitTeam }, { awayTeam: unitTeam }] },
        orderBy: { scheduledAt: "asc" }, take: 5,
        select: { id: true, scheduledAt: true, venue: true, status: true, homeTeam: { select: { name: true } }, awayTeam: { select: { name: true } } },
      }),
      prisma.match.findMany({
        where: { status: "COMPLETED", OR: [{ homeTeam: unitTeam }, { awayTeam: unitTeam }] },
        orderBy: { scheduledAt: "desc" }, take: 3,
        select: { id: true, scheduledAt: true, resultSummary: true, homeScore: true, awayScore: true, homeTeam: { select: { name: true } }, awayTeam: { select: { name: true } } },
      }),
      prisma.trial.findMany({
        where: { team: unitTeam, scheduledAt: { gte: now } }, orderBy: { scheduledAt: "asc" }, take: 4,
        select: { id: true, scheduledAt: true, location: true, team: { select: { name: true } }, _count: { select: { applications: true } } },
      }),
      prisma.event.findMany({
        where: { status: "APPROVED", startsAt: { gte: now }, OR: [{ unitId: unit.id }, { districtId: unit.districtId, unitId: null }, { scope: "STATE" }] },
        orderBy: { startsAt: "asc" }, take: 5,
        select: { id: true, title: true, type: true, startsAt: true, location: true, scope: true, _count: { select: { rsvps: true } } },
      }),
      prisma.feedback.count({ where: { unitId: unit.id, status: "OPEN" } }),
      prisma.feedback.findMany({ where: { unitId: unit.id, status: "OPEN" }, orderBy: { createdAt: "desc" }, take: 4, select: { id: true, subject: true, createdAt: true, author: { select: { fullName: true } } } }),
      // other units in the district, for the district admin's unit picker
      req.auth.role === "UNIT_ADMIN" ? Promise.resolve([]) : prisma.unit.findMany({ where: { districtId: unit.districtId, status: "APPROVED" }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    ]);

    const n = (st) => statusRows.filter((r) => r.status === st).reduce((t, r) => t + r._count._all, 0);
    const counts = { active: n("ACTIVE"), pending: n("PENDING"), lapsed: n("LAPSED"), suspended: n("SUSPENDED"), rejected: n("REJECTED") };
    counts.total = counts.active + counts.pending + counts.lapsed + counts.suspended + counts.rejected;

    res.json({
      generatedAt: now,
      unit: { id: unit.id, name: unit.name, status: unit.status, address: unit.address, contactEmail: unit.contactEmail, contactPhone: unit.contactPhone, establishedOn: unit.establishedOn, district: unit.district },
      units: siblings,
      admins,
      members: { ...counts, newThisMonth, expiringSoon },
      money: { feesThisYear: Number(feesYear._sum.amount || 0), feesPaidCount: feesYear._count._all, feesThisMonth: Number(feesMonth._sum.amount || 0), renewalsDue: counts.lapsed + expiringSoon },
      pendingMembers, recentMembers, roster,
      cricket: { teams, upcomingMatches, recentResults, trials },
      events,
      feedback: { open: openFeedback, items: feedbackList },
    });
  })
);

module.exports = router;
