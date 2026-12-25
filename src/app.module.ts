import { Module } from "@nestjs/common";
import { ElectionsService } from "./elections.service.js";
import { InternalController } from "./internal.controller.js";
import { InternalGuard } from "./internal.guard.js";
import { PrismaService } from "./prisma.service.js";
import { PublicController } from "./public.controller.js";

@Module({
  controllers: [PublicController, InternalController],
  providers: [PrismaService, ElectionsService, InternalGuard],
})
export class AppModule {}
