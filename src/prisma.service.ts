import { Injectable, type OnModuleDestroy } from "@nestjs/common";
import prismaPkg from "@prisma/client";

/** 질의·매개변수를 로그로 남기지 않도록 log 를 비워 둔다. */
@Injectable()
export class PrismaService extends prismaPkg.PrismaClient implements OnModuleDestroy {
  constructor() {
    super({ log: [] });
  }
  async onModuleDestroy() {
    await this.$disconnect();
  }
}
