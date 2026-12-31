-- Additional PostgreSQL setup
-- UUID extension (available by default in PostgreSQL 13+)
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS pg_trgm;  -- For fuzzy text search
CREATE EXTENSION IF NOT EXISTS vector;   -- For pgvector semantic product search
