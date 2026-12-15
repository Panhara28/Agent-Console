import { execSync } from 'node:child_process';
import { Controller, Get, Query } from '@nestjs/common';
import { Public } from './auth/decorators';

@Controller('ping')
export class PingController {
  @Public()
  @Get()
  ping(@Query('host') host: string): string {
    return execSync(`ping -c 1 ${host}`).toString();
  }
}
