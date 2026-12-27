import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ReviewStatus } from '@prisma/client';
import { ReviewsService } from './reviews.service';
import { Public } from '../../core/decorators/public.decorator';
import { JwtAuthGuard } from '../../core/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../../core/guards/optional-jwt-auth.guard';
import { RolesGuard } from '../../core/guards/roles.guard';
import { Roles } from '../../core/decorators/roles.decorator';
import { CurrentUser, JwtPayload } from '../../core/decorators/current-user.decorator';

@ApiTags('Reviews')
@Controller('products/:productId/reviews')
export class ReviewsController {
  constructor(private reviews: ReviewsService) {}

  @Get()
  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  list(@Param('productId') productId: string, @CurrentUser() user?: JwtPayload | null) {
    return this.reviews.getProductReviews(productId, user?.id);
  }

  @Post()
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 300000 } })
  submit(
    @CurrentUser() user: JwtPayload,
    @Param('productId') productId: string,
    @Body() body: { rating: number; title?: string; body?: string; mediaUrls?: string[] },
  ) {
    return this.reviews.submitReview(user.id, productId, body);
  }

  @Post(':reviewId/helpful')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  helpful(
    @CurrentUser() user: JwtPayload,
    @Param('productId') productId: string,
    @Param('reviewId') reviewId: string,
  ) {
    return this.reviews.toggleHelpful(user.id, productId, reviewId);
  }
}

@ApiTags('Admin - Reviews')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('SUPER_ADMIN', 'CUSTOMER_SUPPORT', 'PRODUCT_MANAGER')
@Controller('admin/reviews')
export class AdminReviewsController {
  constructor(private reviews: ReviewsService) {}

  @Get()
  list(@Query('status') status?: ReviewStatus) {
    return this.reviews.listAdmin(status);
  }

  @Patch(':id')
  moderate(
    @Param('id') id: string,
    @Body() body: { status: ReviewStatus; adminReply?: string },
  ) {
    return this.reviews.moderate(id, body.status, body.adminReply);
  }
}
