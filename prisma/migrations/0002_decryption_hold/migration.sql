-- 개표 기준 확인 전에는 부분 복호화를 받지 않게 하는 표시. 기존 선거는 false (예전처럼 받는다).
ALTER TABLE "BoxElection" ADD COLUMN "decryptionHold" BOOLEAN NOT NULL DEFAULT false;
