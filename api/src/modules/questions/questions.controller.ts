import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsBoolean, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { QuestionsService } from './questions.service';
import { Public } from '../../core/decorators/public.decorator';
import { JwtAuthGuard } from '../../core/guards/jwt-auth.guard';
import { RolesGuard } from '../../core/guards/roles.guard';
import { Roles } from '../../core/decorators/roles.decorator';
import { CurrentUser, JwtPayload } from '../../core/decorators/current-user.decorator';

class AskQuestionDto {
  @IsString()
  @MinLength(8)
  @MaxLength(500)
  question!: string;
}

class AnswerQuestionDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  answer?: string;

  @IsOptional()
  @IsBoolean()
  isPublished?: boolean;
}

@ApiTags('Product Questions')
@Controller('products/:productId/questions')
export class QuestionsController {
  constructor(private questions: QuestionsService) {}

  @Get()
  @Public()
  list(
    @Param('productId') productId: string,
    @Query('page') page = '1',
    @Query('limit') limit = '10',
    @Query('q') q?: string,
  ) {
    return this.questions.listByProduct(productId, Number(page) || 1, Number(limit) || 10, q);
  }

  @Post()
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 300000 } })
  ask(
    @CurrentUser() user: JwtPayload,
    @Param('productId') productId: string,
    @Body() dto: AskQuestionDto,
  ) {
    return this.questions.askQuestion(user.id, productId, dto.question);
  }

  @Post(':questionId/helpful')
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  helpful(@Param('productId') productId: string, @Param('questionId') questionId: string) {
    return this.questions.markHelpful(productId, questionId);
  }
}

@ApiTags('Admin - Questions')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('SUPER_ADMIN', 'PRODUCT_MANAGER', 'CUSTOMER_SUPPORT')
@Controller('admin/questions')
export class AdminQuestionsController {
  constructor(private questions: QuestionsService) {}

  @Get()
  listAdmin(
    @Query('page') page = '1',
    @Query('limit') limit = '20',
    @Query('status') status: 'unanswered' | 'answered' | 'all' = 'all',
    @Query('q') q?: string,
  ) {
    return this.questions.listAdmin(Number(page) || 1, Number(limit) || 20, status, q);
  }

  @Patch(':id/answer')
  answer(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: AnswerQuestionDto,
  ) {
    return this.questions.answerQuestion(id, dto, user.email || 'AV Brothers Concierge');
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.questions.remove(id);
  }
}
