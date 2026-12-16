import { migrationRunner } from '@forge/sql';

export interface MigrationStep {
  readonly name: string;
  readonly statement: string;
}

export const MIGRATIONS: readonly MigrationStep[] = [
  {
    name: 'v001_create_issue_state',
    statement: `CREATE TABLE IF NOT EXISTS issue_state (
      issue_id BIGINT NOT NULL PRIMARY KEY,
      issue_key VARCHAR(64) NOT NULL,
      project_key VARCHAR(32) NOT NULL,
      summary VARCHAR(512) NOT NULL,
      description_text MEDIUMTEXT NOT NULL,
      content_hash VARCHAR(64) NOT NULL,
      footprint_version INT NOT NULL DEFAULT 0,
      analysis_status VARCHAR(32) NOT NULL,
      is_open BOOLEAN NOT NULL DEFAULT TRUE,
      updated_at BIGINT NOT NULL
    )`,
  },
  {
    name: 'v002_create_footprint',
    statement: `CREATE TABLE IF NOT EXISTS footprint (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      issue_id BIGINT NOT NULL,
      version INT NOT NULL,
      entity_key VARCHAR(128) NOT NULL,
      entity_type VARCHAR(32) NOT NULL,
      operation VARCHAR(32) NOT NULL,
      assumption VARCHAR(512) NOT NULL,
      quote VARCHAR(512) NOT NULL
    )`,
  },
  {
    name: 'v003_idx_footprint_entity',
    statement: `CREATE INDEX idx_footprint_entity ON footprint (entity_key)`,
  },
  {
    name: 'v004_idx_footprint_issue_ver',
    statement: `CREATE INDEX idx_footprint_issue_ver ON footprint (issue_id, version)`,
  },
  {
    name: 'v005_create_collision',
    statement: `CREATE TABLE IF NOT EXISTS collision (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      issue_a BIGINT NOT NULL,
      issue_b BIGINT NOT NULL,
      entity_key VARCHAR(128) NOT NULL,
      verdict VARCHAR(32) NOT NULL,
      direction VARCHAR(32) NOT NULL,
      suggested_order VARCHAR(512) NOT NULL,
      reason VARCHAR(512) NOT NULL,
      confidence VARCHAR(16) NOT NULL,
      quote_a VARCHAR(512) NOT NULL,
      quote_b VARCHAR(512) NOT NULL,
      hash_a VARCHAR(64) NOT NULL,
      hash_b VARCHAR(64) NOT NULL,
      state VARCHAR(32) NOT NULL,
      updated_at BIGINT NOT NULL
    )`,
  },
  {
    name: 'v006_idx_collision_pair',
    statement: `CREATE UNIQUE INDEX idx_collision_pair ON collision (issue_a, issue_b)`,
  },
  {
    name: 'v007_create_feedback',
    statement: `CREATE TABLE IF NOT EXISTS feedback (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      collision_id VARCHAR(64) NOT NULL,
      choice VARCHAR(32) NOT NULL,
      reason VARCHAR(512) NOT NULL,
      created_at BIGINT NOT NULL
    )`,
  },
  {
    name: 'v008_idx_feedback_collision',
    statement: `CREATE INDEX idx_feedback_collision ON feedback (collision_id)`,
  },
  {
    name: 'v009_create_entity_alias',
    statement: `CREATE TABLE IF NOT EXISTS entity_alias (
      alias_name VARCHAR(128) NOT NULL PRIMARY KEY,
      canonical_name VARCHAR(128) NOT NULL
    )`,
  },
  {
    name: 'v010_create_settings',
    statement: `CREATE TABLE IF NOT EXISTS settings (
      setting_key VARCHAR(64) NOT NULL PRIMARY KEY,
      setting_value TEXT NOT NULL
    )`,
  },
  {
    name: 'v011_create_scan_job',
    statement: `CREATE TABLE IF NOT EXISTS scan_job (
      id VARCHAR(64) NOT NULL PRIMARY KEY,
      project_key VARCHAR(32) NOT NULL,
      status VARCHAR(32) NOT NULL,
      total_issues INT NOT NULL DEFAULT 0,
      processed_issues INT NOT NULL DEFAULT 0,
      updated_at BIGINT NOT NULL
    )`,
  },
  {
    name: 'v012_create_usage_daily',
    statement: `CREATE TABLE IF NOT EXISTS usage_daily (
      usage_date VARCHAR(10) NOT NULL PRIMARY KEY,
      input_tokens BIGINT NOT NULL DEFAULT 0,
      output_tokens BIGINT NOT NULL DEFAULT 0,
      calls_count INT NOT NULL DEFAULT 0
    )`,
  },
  {
    name: 'v013_add_collision_shared_entities',
    statement: `ALTER TABLE collision ADD COLUMN shared_entities_json MEDIUMTEXT NULL`,
  },
];

export interface MigrationRunnerLike {
  enqueue(name: string, statement: string): MigrationRunnerLike;
  run(): Promise<string[]>;
}

let migrationsApplied = false;

export function resetMigrationsCacheForTest(): void {
  migrationsApplied = false;
}

export async function runMigrations(
  runner: MigrationRunnerLike = migrationRunner,
): Promise<string[]> {
  if (migrationsApplied) {
    return [];
  }
  let current = runner;
  for (const step of MIGRATIONS) {
    current = current.enqueue(step.name, step.statement);
  }
  const applied = await current.run();
  migrationsApplied = true;
  return applied;
}
