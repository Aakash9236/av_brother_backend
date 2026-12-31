import { Module, MiddlewareConsumer, NestModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { ScheduleModule } from '@nestjs/schedule';
import appConfig from './core/config/app.config';
import { RequestIdMiddleware } from './core/middleware/request-id.middleware';
import { DatabaseModule } from './core/database/database.module';
import { RedisModule } from './core/redis/redis.module';
import { RedisThrottlerStorage } from './core/redis/redis-throttler.storage';
import { HealthModule } from './core/health/health.module';
import { OutboxModule } from './modules/outbox/outbox.module';
import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { AdminModule } from './modules/admin/admin.module';
import { RolesModule } from './modules/roles/roles.module';
import { CategoriesModule } from './modules/categories/categories.module';
import { AttributesModule } from './modules/attributes/attributes.module';
import { ProductsModule } from './modules/products/products.module';
import { VariantsModule } from './modules/variants/variants.module';
import { InventoryModule } from './modules/inventory/inventory.module';
import { PricingModule } from './modules/pricing/pricing.module';
import { CollectionsModule } from './modules/collections/collections.module';
import { OffersModule } from './modules/offers/offers.module';
import { CouponsModule } from './modules/coupons/coupons.module';
import { CartModule } from './modules/cart/cart.module';
import { CheckoutModule } from './modules/checkout/checkout.module';
import { OrdersModule } from './modules/orders/orders.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { ShippingModule } from './modules/shipping/shipping.module';
import { ReturnsModule } from './modules/returns/returns.module';
import { ReviewsModule } from './modules/reviews/reviews.module';
import { WishlistModule } from './modules/wishlist/wishlist.module';
import { SearchModule } from './modules/search/search.module';
import { CmsModule } from './modules/cms/cms.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { MediaModule } from './modules/media/media.module';
import { AuditModule } from './modules/audit/audit.module';
import { QuestionsModule } from './modules/questions/questions.module';

@Module({
  imports: [
    // Configuration
    ConfigModule.forRoot({
      isGlobal: true,
      load: [appConfig],
      envFilePath: ['.env', '.env.local'],
    }),
    // Rate limiting (cluster-safe Redis storage with in-memory fallback)
    ThrottlerModule.forRootAsync({
      imports: [RedisModule],
      inject: [RedisThrottlerStorage],
      useFactory: (storage: RedisThrottlerStorage) => ({
        storage,
        throttlers: [
          { name: 'default', ttl: 60000, limit: 300 },
          { name: 'short', ttl: 1000, limit: 45 },
        ],
      }),
    }),
    // Scheduling
    ScheduleModule.forRoot(),
    // Core infrastructure
    DatabaseModule,
    RedisModule,
    HealthModule,
    // Business modules
    AuthModule,
    UsersModule,
    AdminModule,
    RolesModule,
    CategoriesModule,
    AttributesModule,
    ProductsModule,
    VariantsModule,
    InventoryModule,
    PricingModule,
    CollectionsModule,
    OffersModule,
    CouponsModule,
    CartModule,
    CheckoutModule,
    OrdersModule,
    PaymentsModule,
    ShippingModule,
    ReturnsModule,
    ReviewsModule,
    WishlistModule,
    SearchModule,
    CmsModule,
    NotificationsModule,
    AnalyticsModule,
    MediaModule,
    AuditModule,
    OutboxModule,
    QuestionsModule,
  ],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestIdMiddleware).forRoutes('*');
  }
}
