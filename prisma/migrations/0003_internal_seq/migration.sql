-- 내부 호출(gpyo-api)의 선거별 순번. 서명된 요청을 가로채 다시 보내는 것을 막는다. 기존 선거는 0 (아직 새 형식의 요청을 받은 적 없음).
ALTER TABLE "BoxElection" ADD COLUMN "internalSeq" BIGINT NOT NULL DEFAULT 0;
