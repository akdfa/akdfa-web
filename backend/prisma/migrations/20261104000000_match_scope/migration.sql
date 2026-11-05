-- Matches get a level: DISTRICT (only members of that district can see it) or STATE (everyone, including the public).
-- Existing matches stay visible to everyone (STATE); districtId is backfilled from the host team's unit.
CREATE TYPE "MatchScope" AS ENUM ('DISTRICT', 'STATE');

ALTER TABLE "matches" ADD COLUMN "scope" "MatchScope" NOT NULL DEFAULT 'STATE';
ALTER TABLE "matches" ADD COLUMN "districtId" TEXT;

UPDATE "matches" m
SET "districtId" = u."districtId"
FROM "teams" t
JOIN "units" u ON u."id" = t."unitId"
WHERE m."homeTeamId" = t."id";

CREATE INDEX "matches_scope_districtId_idx" ON "matches"("scope", "districtId");
