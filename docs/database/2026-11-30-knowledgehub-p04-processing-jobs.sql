-- Target Database: knowledgehub
-- Target Schema: public
-- Feature: KnowledgeHub P04 Processing Jobs (spec: GitHub #6, ticket T1 #8)
-- Status: PROPOSED - Review only. Do not apply without explicit owner authorization.
-- Privilege Impact: runtime role needs SELECT, INSERT, UPDATE on processing_jobs. No DELETE.
-- Prerequisite: P03 documents SQL applied (public.documents, public.collections).

-- 1. New Document columns -------------------------------------------------

-- Version of the last successfully published Processing Job (NULL = none yet).
ALTER TABLE public.documents
    ADD COLUMN IF NOT EXISTS current_processing_version INTEGER NULL;

-- File Cleanup retry bookkeeping (used by the File Cleanup sweep, ticket T11).
ALTER TABLE public.documents
    ADD COLUMN IF NOT EXISTS cleanup_attempts INTEGER NOT NULL DEFAULT 0;

ALTER TABLE public.documents
    ADD COLUMN IF NOT EXISTS cleanup_next_at TIMESTAMPTZ NULL;

ALTER TABLE public.documents
    DROP CONSTRAINT IF EXISTS ck_documents_current_processing_version;
ALTER TABLE public.documents
    ADD CONSTRAINT ck_documents_current_processing_version
        CHECK (current_processing_version IS NULL OR current_processing_version >= 1);

ALTER TABLE public.documents
    DROP CONSTRAINT IF EXISTS ck_documents_cleanup_attempts;
ALTER TABLE public.documents
    ADD CONSTRAINT ck_documents_cleanup_attempts
        CHECK (cleanup_attempts >= 0);

-- 2. Processing Jobs -------------------------------------------------------

CREATE OR REPLACE FUNCTION public.set_processing_jobs_updated_at()
RETURNS trigger AS $$
BEGIN
  NEW.updated_at = CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TABLE IF NOT EXISTS public.processing_jobs (
    id UUID PRIMARY KEY,
    document_id UUID NOT NULL,
    collection_id UUID NOT NULL,
    owner_id UUID NOT NULL,
    processing_version INTEGER NOT NULL,
    source_sha256 CHAR(64) NOT NULL,

    state VARCHAR(20) NOT NULL DEFAULT 'QUEUED',
    stage VARCHAR(40) NULL,
    attempt INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 5,
    available_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    lease_owner VARCHAR(100) NULL,
    lease_token UUID NULL,
    lease_until TIMESTAMPTZ NULL,

    last_error_code VARCHAR(64) NULL,
    last_error_at TIMESTAMPTZ NULL,

    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    started_at TIMESTAMPTZ NULL,
    finished_at TIMESTAMPTZ NULL,

    CONSTRAINT fk_processing_jobs_document
        FOREIGN KEY (document_id) REFERENCES public.documents(id),

    CONSTRAINT fk_processing_jobs_collection
        FOREIGN KEY (collection_id) REFERENCES public.collections(id),

    CONSTRAINT ck_processing_jobs_id_not_empty
        CHECK (id <> '00000000-0000-0000-0000-000000000000'::UUID),

    CONSTRAINT ck_processing_jobs_owner_not_empty
        CHECK (owner_id <> '00000000-0000-0000-0000-000000000000'::UUID),

    CONSTRAINT ck_processing_jobs_version
        CHECK (processing_version >= 1),

    CONSTRAINT ck_processing_jobs_sha256
        CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),

    CONSTRAINT ck_processing_jobs_state
        CHECK (state IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED')),

    -- P04 has one stage; P05+ extend this list with reviewed SQL.
    CONSTRAINT ck_processing_jobs_stage
        CHECK (stage IS NULL OR stage IN ('VERIFY_SOURCE')),

    CONSTRAINT ck_processing_jobs_attempts
        CHECK (attempt >= 0 AND max_attempts >= 1 AND attempt <= max_attempts),

    -- A RUNNING job always holds a complete lease; other states hold none.
    CONSTRAINT ck_processing_jobs_lease
        CHECK (
            (state = 'RUNNING'
                AND lease_owner IS NOT NULL
                AND lease_token IS NOT NULL
                AND lease_until IS NOT NULL)
            OR
            (state <> 'RUNNING'
                AND lease_token IS NULL
                AND lease_until IS NULL)
        ),

    CONSTRAINT ck_processing_jobs_finished
        CHECK (
            (state IN ('SUCCEEDED', 'FAILED', 'CANCELLED')) = (finished_at IS NOT NULL)
        )
);

-- One row per (Document, version).
CREATE UNIQUE INDEX IF NOT EXISTS uq_processing_jobs_document_version
    ON public.processing_jobs(document_id, processing_version);

-- At most one active Processing Job per Document.
CREATE UNIQUE INDEX IF NOT EXISTS uq_processing_jobs_active_document
    ON public.processing_jobs(document_id)
    WHERE state IN ('QUEUED', 'RUNNING');

-- Claim: queued jobs that are due.
CREATE INDEX IF NOT EXISTS idx_processing_jobs_claim_queued
    ON public.processing_jobs(available_at, created_at)
    WHERE state = 'QUEUED';

-- Reclaim: running jobs whose lease may have expired.
CREATE INDEX IF NOT EXISTS idx_processing_jobs_claim_expired
    ON public.processing_jobs(lease_until)
    WHERE state = 'RUNNING';

-- Cancel on Collection deletion (ticket T9).
CREATE INDEX IF NOT EXISTS idx_processing_jobs_collection_active
    ON public.processing_jobs(collection_id)
    WHERE state IN ('QUEUED', 'RUNNING');

DROP TRIGGER IF EXISTS trg_processing_jobs_updated_at ON public.processing_jobs;

CREATE TRIGGER trg_processing_jobs_updated_at
    BEFORE UPDATE ON public.processing_jobs
    FOR EACH ROW
    EXECUTE FUNCTION public.set_processing_jobs_updated_at();

-- 3. File Cleanup sweep index (ticket T11) ---------------------------------

CREATE INDEX IF NOT EXISTS idx_documents_cleanup_due
    ON public.documents(cleanup_next_at NULLS FIRST, deleted_at)
    WHERE deleted_at IS NOT NULL
      AND cleanup_status IN ('PENDING', 'FAILED');

-- Rollback comments only. Do not execute automatically.
-- DROP INDEX IF EXISTS idx_documents_cleanup_due;
-- DROP TRIGGER IF EXISTS trg_processing_jobs_updated_at ON public.processing_jobs;
-- DROP TABLE IF EXISTS public.processing_jobs;
-- DROP FUNCTION IF EXISTS public.set_processing_jobs_updated_at();
-- ALTER TABLE public.documents DROP CONSTRAINT IF EXISTS ck_documents_cleanup_attempts;
-- ALTER TABLE public.documents DROP CONSTRAINT IF EXISTS ck_documents_current_processing_version;
-- ALTER TABLE public.documents DROP COLUMN IF EXISTS cleanup_next_at;
-- ALTER TABLE public.documents DROP COLUMN IF EXISTS cleanup_attempts;
-- ALTER TABLE public.documents DROP COLUMN IF EXISTS current_processing_version;
