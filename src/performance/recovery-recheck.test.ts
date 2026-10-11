import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRecoveryRecheck, installRecoveryRevision, recoveryInputVersion } from "./recovery-recheck.ts";

test("unchanged checks back off; new receipts, incomplete passes, rollback and clock reversal cannot suppress recovery", () => {
  let now = 100;
  const gate = createRecoveryRecheck(() => now);
  assert.equal(gate.needed("shot", "1"), true);
  gate.settled("shot", "1", "1"); assert.equal(gate.needed("shot", "1"), false);
  assert.equal(gate.needed("shot", "2"), true);
  gate.settled("shot", "1", "2"); assert.equal(gate.needed("shot", "2"), true);
  gate.settled("shot", "2", "2"); assert.equal(gate.needed("shot", undefined), true);
  now += 5000; assert.equal(gate.needed("shot", "2"), true);
  now = 0; assert.equal(gate.needed("shot", "2"), true);
});

test("receipts and pipeline decisions wake checks; heartbeats do not; lazy tables install hooks", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE scheduling_input_revision(id INTEGER PRIMARY KEY,version INTEGER); INSERT INTO scheduling_input_revision VALUES(1,0);"
      + "CREATE TABLE jobs(id TEXT PRIMARY KEY,status TEXT,input_json TEXT,output_json TEXT,error_json TEXT,progress REAL,updated_at TEXT);");
    installRecoveryRevision(db);
    db.exec("INSERT INTO jobs VALUES('job','running','{}',NULL,NULL,0,'one')");
    const first = recoveryInputVersion(db);
    db.exec("UPDATE jobs SET progress=0.5,updated_at='two'"); assert.equal(recoveryInputVersion(db), first);
    db.exec("BEGIN;UPDATE jobs SET status='succeeded',output_json='{}'"); assert.equal(recoveryInputVersion(db), undefined);
    db.exec("ROLLBACK"); assert.equal(recoveryInputVersion(db), first);
    db.exec("UPDATE jobs SET status='succeeded',output_json='{}'"); assert.notEqual(recoveryInputVersion(db), first);
    db.exec("CREATE TABLE episode_shot_pipelines(id TEXT PRIMARY KEY,status TEXT,state_json TEXT)");
    installRecoveryRevision(db); const before = recoveryInputVersion(db);
    db.exec("INSERT INTO episode_shot_pipelines VALUES('shot','attention','{}')"); assert.notEqual(recoveryInputVersion(db), before);
    const inserted = recoveryInputVersion(db);
    db.exec("UPDATE episode_shot_pipelines SET state_json='{\"decision\":true}'"); assert.notEqual(recoveryInputVersion(db), inserted);
  } finally { db.close(); }
});

test("another connection's receipt wakes an already settled sweep; rolled-back lazy schema can be reinstalled", () => {
  const directory = mkdtempSync(join(tmpdir(), "kernel-recovery-"));
  const db = new DatabaseSync(join(directory, "test.sqlite"));
  let writer: DatabaseSync | undefined;
  try {
    db.exec("CREATE TABLE scheduling_input_revision(id INTEGER PRIMARY KEY,version INTEGER); INSERT INTO scheduling_input_revision VALUES(1,0);"
      + "CREATE TABLE durable_text_invocations(id TEXT PRIMARY KEY,status TEXT,result_json TEXT,process_id INTEGER,adapter_settled_at TEXT);");
    installRecoveryRevision(db);
    db.exec("INSERT INTO durable_text_invocations VALUES('review','running',NULL,42,NULL)");
    const version = recoveryInputVersion(db), gate = createRecoveryRecheck();
    gate.settled("recovery", version, version);
    assert.equal(gate.needed("recovery", recoveryInputVersion(db)), false);
    writer = new DatabaseSync(join(directory, "test.sqlite"));
    writer.exec("UPDATE durable_text_invocations SET status='succeeded',result_json='{\"passed\":false}',adapter_settled_at='now'");
    assert.equal(gate.needed("recovery", recoveryInputVersion(db)), true);
    db.exec("BEGIN;CREATE TABLE prompt_remediation_cycles(id TEXT PRIMARY KEY,status TEXT,audit_json TEXT);");
    installRecoveryRevision(db); db.exec("ROLLBACK");
    db.exec("CREATE TABLE prompt_remediation_cycles(id TEXT PRIMARY KEY,status TEXT,audit_json TEXT);");
    installRecoveryRevision(db);
    const before = recoveryInputVersion(db);
    writer.exec("INSERT INTO prompt_remediation_cycles VALUES('repair','audit_failed','{}')");
    assert.notEqual(recoveryInputVersion(db), before);
  } finally { writer?.close(); db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("subtitle edits, master configuration and returned footage wake recovery; media progress cannot renew retry budgets", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE scheduling_input_revision(id INTEGER PRIMARY KEY,version INTEGER); INSERT INTO scheduling_input_revision VALUES(1,0);"
      + "CREATE TABLE assemblies(id TEXT PRIMARY KEY,fps INTEGER,upscale_json TEXT);"
      + "CREATE TABLE assembly_subtitle_tracks(id TEXT PRIMARY KEY,status TEXT,cues_json TEXT,style_json TEXT,progress REAL,updated_at TEXT);");
    installRecoveryRevision(db);
    db.exec("INSERT INTO assemblies VALUES('assembly',30,'{}'); INSERT INTO assembly_subtitle_tracks VALUES('track','failed','[]','{}',0,'one');");
    const version = recoveryInputVersion(db), gate = createRecoveryRecheck();
    gate.settled("recovery", version, version);
    db.exec("UPDATE assembly_subtitle_tracks SET progress=0.5,updated_at='two'");
    assert.equal(gate.needed("recovery", recoveryInputVersion(db)), false);
    for (const sql of ["UPDATE assembly_subtitle_tracks SET style_json='{\"fontSize\":34}'",
      "UPDATE assembly_subtitle_tracks SET cues_json='[\"修正字幕\"]'", "UPDATE assemblies SET fps=24",
      "UPDATE assemblies SET upscale_json='{\"upload\":true}'"]) {
      const before = recoveryInputVersion(db); gate.settled("recovery", before, before);
      db.exec(sql); assert.equal(gate.needed("recovery", recoveryInputVersion(db)), true, sql);
    }
  } finally { db.close(); }
});
