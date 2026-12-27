import { Controller, Get, Header, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SearchService } from './search.service';
import { ProductQueryDto } from '../products/dto/product.dto';
import { Public } from '../../core/decorators/public.decorator';

@ApiTags('Search')
@Controller('search')
export class SearchController {
  constructor(private search: SearchService) {}

  @Get()
  @Public()
  @Header('Cache-Control', 'public, max-age=20, stale-while-revalidate=60')
  find(@Query() query: ProductQueryDto) {
    return this.search.search(query);
  }

  @Get('suggestions')
  @Public()
  @Header('Cache-Control', 'public, max-age=30, stale-while-revalidate=120')
  suggestions(@Query('q') q: string) {
    return this.search.suggestions(q || '');
  }

  @Get('trending')
  @Public()
  @Header('Cache-Control', 'public, max-age=120, stale-while-revalidate=600')
  trending() {
    return this.search.trendingTerms();
  }
}
