-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "BoxPhase" AS ENUM ('ACTIVE', 'TALLIED', 'SEALED');

-- CreateTable
CREATE TABLE "BoxElection" (
    "id" TEXT NOT NULL,
    "election" JSONB NOT NULL,
    "configVersion" INTEGER NOT NULL DEFAULT 1,
    "opensAt" TIMESTAMP(3) NOT NULL,
    "closesAt" TIMESTAMP(3) NOT NULL,
    "phase" "BoxPhase" NOT NULL DEFAULT 'ACTIVE',
    "count" INTEGER NOT NULL DEFAULT 0,
    "headHash" TEXT NOT NULL,
    "tally" JSONB,

    CONSTRAINT "BoxElection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BallotEntry" (
    "electionId" TEXT NOT NULL,
    "index" INTEGER NOT NULL,
    "token" TEXT NOT NULL,
    "signature" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "ballot" TEXT NOT NULL,
    "receipt" TEXT NOT NULL,
    "prevHash" TEXT NOT NULL,
    "chainHash" TEXT NOT NULL,

    CONSTRAINT "BallotEntry_pkey" PRIMARY KEY ("electionId","index")
);

-- CreateTable
CREATE TABLE "PartialDecryption" (
    "electionId" TEXT NOT NULL,
    "trustee" INTEGER NOT NULL,
    "shares" JSONB NOT NULL,

    CONSTRAINT "PartialDecryption_pkey" PRIMARY KEY ("electionId","trustee")
);

-- CreateIndex
CREATE INDEX "BallotEntry_electionId_receipt_idx" ON "BallotEntry"("electionId", "receipt");

-- CreateIndex
CREATE UNIQUE INDEX "BallotEntry_electionId_token_revision_key" ON "BallotEntry"("electionId", "token", "revision");

-- AddForeignKey
ALTER TABLE "BallotEntry" ADD CONSTRAINT "BallotEntry_electionId_fkey" FOREIGN KEY ("electionId") REFERENCES "BoxElection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PartialDecryption" ADD CONSTRAINT "PartialDecryption_electionId_fkey" FOREIGN KEY ("electionId") REFERENCES "BoxElection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

