import { Body, Controller, Delete, Get, Header, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ProductStatus } from '@prisma/client';
import { ProductsService } from './products.service';
import { CreateProductDto, ProductQueryDto, UpdateProductDto } from './dto/product.dto';
import { Public } from '../../core/decorators/public.decorator';
import { JwtAuthGuard } from '../../core/guards/jwt-auth.guard';
import { RolesGuard } from '../../core/guards/roles.guard';
import { Roles } from '../../core/decorators/roles.decorator';
import { CurrentUser, JwtPayload } from '../../core/decorators/current-user.decorator';

@ApiTags('Products')
@Controller('products')
export class ProductsController {
  constructor(private products: ProductsService) {}

  @Get()
  @Public()
  @Header('Cache-Control', 'public, max-age=20, stale-while-revalidate=90')
  list(@Query() query: ProductQueryDto) {
    return this.products.listPublic(query);
  }

  @Get('featured')
  @Public()
  @Header('Cache-Control', 'public, max-age=30, stale-while-revalidate=120')
  featured(@Query('limit') limit = '8') {
    return this.products.listPublic({ featured: true, limit: Number(limit) || 8 });
  }

  @Get('new-arrivals')
  @Public()
  @Header('Cache-Control', 'public, max-age=30, stale-while-revalidate=120')
  newArrivals(@Query('limit') limit = '8') {
    return this.products.listPublic({ newArrival: true, limit: Number(limit) || 8 });
  }

  @Get('best-sellers')
  @Public()
  @Header('Cache-Control', 'public, max-age=30, stale-while-revalidate=120')
  bestSellers(@Query('limit') limit = '8') {
    return this.products.listPublic({ bestSeller: true, limit: Number(limit) || 8 });
  }

  @Get('filters')
  @Public()
  @Header('Cache-Control', 'public, max-age=120, stale-while-revalidate=300')
  filters() {
    return this.products.getPublicFilterOptions();
  }

  @Get(':slug')
  @Public()
  @Header('Cache-Control', 'public, max-age=30, stale-while-revalidate=120')
  detail(@Param('slug') slug: string) {
    return this.products.findBySlug(slug);
  }

  @Get(':slug/related')
  @Public()
  @Header('Cache-Control', 'public, max-age=60, stale-while-revalidate=180')
  related(@Param('slug') slug: string) {
    return this.products.findRelated(slug);
  }

  @Get(':slug/bundle')
  @Public()
  @Header('Cache-Control', 'public, max-age=60, stale-while-revalidate=180')
  bundle(@Param('slug') slug: string) {
    return this.products.findBundleSuggestions(slug);
  }
}

@ApiTags('Admin - Products')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('SUPER_ADMIN', 'PRODUCT_MANAGER')
@Controller('admin/products')
export class AdminProductsController {
  constructor(private products: ProductsService) {}

  @Get()
  list(
    @Query('page') page = '1',
    @Query('limit') limit = '20',
    @Query('status') status?: ProductStatus,
    @Query('q') q?: string,
  ) {
    return this.products.listAdmin(Number(page) || 1, Number(limit) || 20, status, q);
  }

  @Get(':id')
  detail(@Param('id') id: string) {
    return this.products.findByIdAdmin(id);
  }

  @Post()
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreateProductDto) {
    return this.products.create(dto, user.id);
  }

  @Put(':id')
  update(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: UpdateProductDto) {
    return this.products.update(id, dto, user.id);
  }

  @Delete(':id')
  remove(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.products.remove(id, user.id);
  }

  @Post(':id/images')
  addImage(
    @Param('id') id: string,
    @Body() body: { url: string; altText?: string; isCover?: boolean },
  ) {
    return this.products.addImage(id, body.url, body.altText, body.isCover);
  }

  @Delete(':id/images/:imageId')
  removeImage(@Param('id') id: string, @Param('imageId') imageId: string) {
    return this.products.removeImage(id, imageId);
  }
}
