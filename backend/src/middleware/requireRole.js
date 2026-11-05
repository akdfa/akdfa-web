const prisma = require("../config/prisma");
const ApiError = require("../utils/ApiError");

// Role hierarchy — a STATE_ADMIN can do anything a DISTRICT_ADMIN can, etc.
const RANK = { MEMBER: 0, UNIT_ADMIN: 1, DISTRICT_ADMIN: 2, STATE_ADMIN: 3 };

// requireRole("DISTRICT_ADMIN") passes for DISTRICT_ADMIN and STATE_ADMIN.
//
// The access token can be up to 15 minutes old, so a demoted or suspended admin would keep their powers
// until it expired. Whenever a route needs more than MEMBER we therefore re-read the caller's current
// role, status and scope from the database and use that instead of the token's claims.
function requireRole(minRole) {
  return async (req, res, next) => {
    try {
      if (!req.auth) throw ApiError.unauthorized();
      if (RANK[req.auth.role] < RANK[minRole]) throw ApiError.forbidden(`Requires role ${minRole} or higher`);

      if (RANK[minRole] > 0) {
        const fresh = await prisma.member.findFirst({
          where: { id: req.auth.id },
          select: { role: true, status: true, districtId: true, unitId: true },
        });
        if (!fresh) throw ApiError.unauthorized("Member no longer exists");
        if (fresh.status === "SUSPENDED" || fresh.status === "REJECTED") throw ApiError.forbidden("This account is not active");
        if (RANK[fresh.role] < RANK[minRole]) throw ApiError.forbidden(`Requires role ${minRole} or higher`);
        req.auth = { ...req.auth, role: fresh.role, districtId: fresh.districtId, unitId: fresh.unitId };
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

module.exports = { requireRole, RANK };
