import {
  IsArray, IsBoolean, IsEnum, IsInt, IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ProductStatus } from '@prisma/client';

export class CreateProductDto {
  @ApiProperty() @IsUUID() categoryId!: string;
  @ApiProperty() @IsString() @MinLength(3) @MaxLength(255) title!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(280) slug?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() description?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) shortDescription?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() coverImageUrl?: string;
  @ApiPropertyOptional({ enum: ProductStatus }) @IsOptional() @IsEnum(ProductStatus) status?: ProductStatus;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isFeatured?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isNewArrival?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isBestSeller?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsArray() @IsString({ each: true }) tags?: string[];
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(60) metaTitle?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(160) metaDescription?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(20) hsnCode?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) fabric?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) pattern?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80) sleeveLength?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80) neckType?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80) fit?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) occasion?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(255) washCare?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(50) netQuantity?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) countryOfOrigin?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() sortOrder?: number;
}

export class UpdateProductDto {
  @ApiPropertyOptional() @IsOptional() @IsUUID() categoryId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(3) @MaxLength(255) title?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(280) slug?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() description?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) shortDescription?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() coverImageUrl?: string;
  @ApiPropertyOptional({ enum: ProductStatus }) @IsOptional() @IsEnum(ProductStatus) status?: ProductStatus;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isFeatured?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isNewArrival?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isBestSeller?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsArray() @IsString({ each: true }) tags?: string[];
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(60) metaTitle?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(160) metaDescription?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(20) hsnCode?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) fabric?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) pattern?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80) sleeveLength?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80) neckType?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80) fit?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) occasion?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(255) washCare?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(50) netQuantity?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) countryOfOrigin?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() sortOrder?: number;
}

export class ProductQueryDto {
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number = 1;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(1) limit?: number = 20;
  @ApiPropertyOptional() @IsOptional() @IsString() category?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() collection?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() q?: string;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() minPrice?: number;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() maxPrice?: number;
  @ApiPropertyOptional() @IsOptional() @IsString() size?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() color?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() fabric?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() fit?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() pattern?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() sleeveLength?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() occasion?: string;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsNumber() @Min(1) @Max(5) minRating?: number;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(95) minDiscount?: number;
  @ApiPropertyOptional() @IsOptional() @IsString() sort?: 'relevance' | 'newest' | 'price_asc' | 'price_desc' | 'popular' | 'rating_desc' | 'discount_desc';
  @ApiPropertyOptional() @IsOptional() @IsBoolean() @Type(() => Boolean) featured?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() @Type(() => Boolean) newArrival?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() @Type(() => Boolean) bestSeller?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() @Type(() => Boolean) inStock?: boolean;
}
