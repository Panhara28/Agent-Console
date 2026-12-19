import { Module } from "@nestjs/common";
import { AccessModule } from "../access/access.module";
import { FindingsController } from "./findings.controller";
import { FindingsService } from "./findings.service";

@Module({
  imports: [AccessModule],
  controllers: [FindingsController],
  providers: [FindingsService],
})
export class FindingsModule {}
