import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { ProductQueryDto } from '../../products/dto/product.dto';

export class AiSearchQueryDto extends ProductQueryDto {
  @ApiPropertyOptional({ enum: ['text', 'voice'] })
  @IsOptional()
  @IsIn(['text', 'voice'])
  source?: 'text' | 'voice';

  @ApiPropertyOptional({ enum: ['auto', 'ai', 'traditional'] })
  @IsOptional()
  @IsIn(['auto', 'ai', 'traditional'])
  mode?: 'auto' | 'ai' | 'traditional';

  @ApiPropertyOptional({
    description: 'Comma-separated AI chip IDs or keys dismissed by the customer',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  dismissed?: string;
}

